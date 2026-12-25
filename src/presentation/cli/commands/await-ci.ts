/**
 * codeloop - `await-ci [status|tick|poll]` command (issue #601).
 *
 * Observation-only surface for the durable AWAIT_CI polling job. `status`
 * inspects the persisted watch/lock, `tick` performs one observation and saves
 * the checkpoint, and `poll` is the detached worker loop. None of these
 * transition stages or mutate the pull request.
 */

import * as fs from 'fs';
import {
  DEFAULT_CI_POLL_LEASE_SECONDS,
  EXIT_CODE_FAILURE,
  EXIT_CODE_SUCCESS,
  StateMachine,
  formatCiCritiqueStateLine,
  formatCiPollStatusLine
} from '../../../domain';
import { pollCiTick, resolveCiSettings, runCiPollLoop } from '../../../application';
import { resolveCommandContext } from '../scope';
import type { CliCommandContext } from '../context';

const AWAIT_CI_SUBCOMMANDS = Object.freeze(['status', 'tick', 'poll'] as const);

function inactiveLock(): {
  active: boolean;
  ownerJobId: string | null;
  pid: number | null;
  heartbeatAt: string | null;
  stale: boolean;
} {
  return {
    active: false,
    ownerJobId: null,
    pid: null,
    heartbeatAt: null,
    stale: false
  };
}

export async function runAwaitCiCommand(cliContext: CliCommandContext): Promise<number> {
  const { options, stateRepo, issueValue, lifecycleWorkspaceDir } = cliContext;
  const subcommand = options.awaitCiSubcommand ?? 'status';
  if (!(AWAIT_CI_SUBCOMMANDS as readonly string[]).includes(subcommand)) {
    console.error(
      `✗ Unknown await-ci subcommand '${subcommand}'. Valid subcommands: ${AWAIT_CI_SUBCOMMANDS.join(', ')}.`
    );
    return EXIT_CODE_FAILURE;
  }

  try {
    const ctx = await resolveCommandContext(stateRepo, issueValue);
    const issue = ctx.issue ?? issueValue ?? null;

    if (subcommand === 'status') {
      let sm: StateMachine | null = null;
      if (ctx.snapshot) {
        try {
          sm = StateMachine.fromSnapshot(ctx.snapshot);
        } catch {
          sm = null;
        }
      }
      const watch = sm?.ciWatch ?? null;
      const poll = watch?.poll ?? null;
      const critique = watch?.critique ?? null;
      const leaseTtlMs = Math.max(
        resolveCiSettings(cliContext.config).intervalMs * 3,
        DEFAULT_CI_POLL_LEASE_SECONDS * 1000
      );
      let lock = inactiveLock();
      if (issue !== null) {
        try {
          lock = await Promise.resolve(
            cliContext.ciPoller.inspectPoller({
              workspaceDir: lifecycleWorkspaceDir,
              issue,
              nowIso: new Date().toISOString(),
              leaseTtlMs
            })
          );
        } catch {
          lock = inactiveLock();
        }
      }
      const payload = {
        dryRun: false,
        subcommand: 'status',
        issue,
        currentStage: sm?.currentStage ?? null,
        pollStatus: poll?.status ?? null,
        pollOutcome: poll?.outcome ?? null,
        pollJobId: poll?.jobId ?? null,
        pollAttempts: poll?.attempts ?? 0,
        critiqueStatus: critique?.status ?? null,
        critiqueOutcome: critique?.outcome ?? null,
        failedChecks: poll?.failedChecks ? [...poll.failedChecks] : [],
        actionableCritiqueCount: critique?.actionableCount ?? 0,
        skippedCritiqueCount: critique?.skippedCount ?? 0,
        lock: {
          active: lock.active,
          ownerJobId: lock.ownerJobId,
          pid: lock.pid,
          stale: lock.stale
        },
        ciWatch: watch ? watch.toJSON() : null
      };
      if (options.json) {
        console.log(JSON.stringify(payload, null, 2));
        return EXIT_CODE_SUCCESS;
      }
      console.log('\n=== CodeLoop: AWAIT_CI Poll Status ===');
      console.log(`Issue         : ${issue !== null ? `#${issue}` : '(none)'}`);
      console.log(`Current Stage : ${sm?.currentStage ?? '(none)'}`);
      if (poll) {
        console.log(formatCiPollStatusLine(poll));
      } else {
        console.log('CI Poll       : not started');
      }
      if (critique) {
        console.log(formatCiCritiqueStateLine(critique));
      }
      console.log(
        `Poll Lock     : ${lock.active ? `active (owner=${lock.ownerJobId ?? 'unknown'}, pid=${lock.pid ?? '?'})` : lock.stale ? 'stale' : 'inactive'}`
      );
      console.log('');
      return EXIT_CODE_SUCCESS;
    }

    if (!ctx.snapshot || issue === null) {
      console.error('✗ await-ci requires an existing task checkpoint. Nothing was written.');
      return EXIT_CODE_FAILURE;
    }

    if (subcommand === 'tick') {
      // A tick is observation-driven: when an operator/external harness has
      // updated the AWAIT_CI cache checkpoint, observe that snapshot so the
      // ledger save appends the new CI proof instead of re-deriving an older
      // closed stage. In normal runs the cache and ledger snapshots agree.
      let tickRepo = ctx.repo;
      try {
        const rawPath = ctx.repo.getStateFilePath();
        const rawSnapshot = JSON.parse(fs.readFileSync(rawPath, 'utf8'));
        if (
          rawSnapshot &&
          rawSnapshot.currentStage === 'AWAIT_CI' &&
          JSON.stringify(rawSnapshot) !== JSON.stringify(ctx.snapshot)
        ) {
          tickRepo = {
            load: () => rawSnapshot,
            save: (snapshot) => ctx.repo.save(snapshot),
            reset: () => ctx.repo.reset(),
            getStateFilePath: () => rawPath
          };
        }
      } catch {
        // Keep the ledger-scoped repository when no readable cache exists.
      }
      const result = await pollCiTick(
        {
          stateRepo: tickRepo,
          configRepo: cliContext.configRepo,
          githubGateway: cliContext.githubGateway,
          planGenerator: cliContext.planGenerator
        },
        {
          workspaceDir: lifecycleWorkspaceDir,
          configPath: options.configPath,
          issue,
          config: cliContext.config
        }
      );
      const payload = {
        dryRun: false,
        subcommand: 'tick',
        issue,
        changed: result.changed,
        terminal: result.terminal,
        outcome: result.outcome,
        pollStatus: result.pollStatus,
        pollOutcome: result.pollOutcome,
        critiqueStatus: result.critiqueStatus,
        critiqueOutcome: result.critiqueOutcome,
        stopReason: result.stopReason,
        failedChecks: [...result.failedChecks],
        actionableCount: result.actionableCount,
        skippedCount: result.skippedCount,
        ...(result.retryAfterSeconds !== undefined
          ? { retryAfterSeconds: result.retryAfterSeconds }
          : {}),
        ...(result.warning ? { warning: result.warning } : {}),
        jobId: result.jobId,
        attempts: result.attempts
      };
      if (result.stopReason === 'not_applicable') {
        if (options.json) {
          console.log(JSON.stringify(payload, null, 2));
        }
        console.error(
          `✗ await-ci tick: issue #${issue} is not at AWAIT_CI. Nothing was written.`
        );
        return EXIT_CODE_FAILURE;
      }
      if (options.json) {
        console.log(JSON.stringify(payload, null, 2));
        return EXIT_CODE_SUCCESS;
      }
      console.log('\n=== CodeLoop: AWAIT_CI Poll Tick ===');
      console.log(`Outcome       : ${result.outcome ?? '(none)'}`);
      console.log(
        `Poll          : status=${result.pollStatus ?? 'none'}, outcome=${result.pollOutcome ?? 'none'}, attempts=${result.attempts}`
      );
      if (result.critiqueStatus) {
        console.log(
          `Critique      : status=${result.critiqueStatus}, outcome=${result.critiqueOutcome ?? 'none'}, actionable=${result.actionableCount}, skipped=${result.skippedCount}`
        );
      }
      if (result.failedChecks.length > 0) {
        console.log(`Failed Checks : ${result.failedChecks.join(', ')}`);
      }
      if (result.warning) {
        console.log(`Warning       : ${result.warning}`);
      }
      console.log('');
      return EXIT_CODE_SUCCESS;
    }

    // `poll`: detached/manual worker loop — silent on normal/duplicate exit.
    const loop = await runCiPollLoop(
      {
        stateRepo: ctx.repo,
        configRepo: cliContext.configRepo,
        githubGateway: cliContext.githubGateway,
        planGenerator: cliContext.planGenerator,
        ciPoller: cliContext.ciPoller
      },
      {
        workspaceDir: lifecycleWorkspaceDir,
        configPath: options.configPath,
        issue
      }
    );
    if (loop.reason === 'error') {
      console.error('✗ await-ci poll failed while observing CI.');
      return EXIT_CODE_FAILURE;
    }
    return EXIT_CODE_SUCCESS;
  } catch (err: unknown) {
    console.error(
      `✗ await-ci ${subcommand} failed: ${err instanceof Error ? err.message : String(err)}`
    );
    return EXIT_CODE_FAILURE;
  }
}
