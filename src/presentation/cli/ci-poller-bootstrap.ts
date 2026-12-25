/**
 * codeloop - CLI post-command AWAIT_CI poller bootstrap (issue #601).
 *
 * After a command leaves the checkpoint at AWAIT_CI (commit/default/yolo/
 * transition), ensure the durable background polling job exists. This is
 * best-effort and never turns a successful command into a failure.
 */

import { StateMachine, STAGE_AWAIT_CI } from '../../domain';
import { ensureAwaitCiPoller, resolveCiSettings } from '../../application';
import type { StateRepository } from '../../ports';
import type { CliCommandContext } from './context';

export interface EnsureCiPollerAfterCommandOptions {
  readonly dryRun?: boolean;
  readonly configPath?: string | null;
  readonly intervalMs?: number;
}

export async function ensureCiPollerAfterCommand(
  cliContext: CliCommandContext,
  repo: StateRepository,
  issue: number | string | null | undefined,
  options: EnsureCiPollerAfterCommandOptions = {}
): Promise<boolean> {
  if (options.dryRun === true) {
    return false;
  }
  try {
    const snapshot = await Promise.resolve(repo.load());
    if (!snapshot) {
      return false;
    }
    const sm = StateMachine.fromSnapshot(snapshot);
    if (sm.currentStage !== STAGE_AWAIT_CI) {
      return false;
    }
    const parsedIssue =
      typeof issue === 'number'
        ? issue
        : typeof issue === 'string' && /^\d+$/.test(issue)
          ? Number(issue)
          : sm.issue;
    const resolvedIssue = sm.issue ?? parsedIssue ?? null;
    if (!resolvedIssue || !Number.isInteger(resolvedIssue) || resolvedIssue <= 0) {
      return false;
    }
    let intervalMs = options.intervalMs;
    if (intervalMs === undefined) {
      try {
        intervalMs = resolveCiSettings(cliContext.config).intervalMs;
      } catch {
        intervalMs = undefined;
      }
    }
    const result = await ensureAwaitCiPoller(cliContext.ciPoller, {
      sm,
      issue: resolvedIssue,
      workspaceDir: cliContext.lifecycleWorkspaceDir,
      configPath: options.configPath ?? null,
      nowMs: Date.now(),
      intervalMs
    });
    if (!result.changed) {
      return false;
    }
    await Promise.resolve(repo.save(sm.toSnapshot()));
    return true;
  } catch {
    return false;
  }
}
