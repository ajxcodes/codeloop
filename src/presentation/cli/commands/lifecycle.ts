import { resolveCommandContext } from '../scope';
import { readPersistedGatePause, synthesiseHumanGatePause, lastHistoryTimestamp } from '../gate-pause';
import { describeWorktreeTruth, formatStaleWorktreeNote, redactStaleWorktreeArtifacts, buildResumeJsonPayload, renderAbortDryRun, renderAbortQuarantine, printSuppliedPlanSummary, printPlanScaffoldSummary, renderEtherPreflight } from '../renderers';
import { RESUME_COMMAND } from '../parsing';
import { formatStageBadge } from '../formatting';
import { persistedHaltExitCode, lifecycleHaltExitCode } from '../runtime-guards';
import { InitProjectUseCase, ResetPipelineUseCase, ResumePipelineUseCase, HaltPipelineUseCase, AbortPipelineUseCase, TransitionStageUseCase } from '../../../application';
import { FileProjectScaffolder, FileGateReportRepository, FileSourceReader, FileBuildDetector } from '../../../infrastructure';
import { buildGetNextActionUseCase } from '../next-action-factory';
import { ensureCiPollerAfterCommand } from '../ci-poller-bootstrap';
import { EXIT_CODE_SUCCESS, GATE_CIRCUIT_BREAKER, EXIT_CODE_FAILURE, EXIT_CODE_QUOTA_EXHAUSTED, QUOTA_RESUME_COMMAND, STAGES, STAGE_AWAIT_CI, StageName, MODE_STANDARD, GATE_APPROVAL, STAGE_APPROVAL, STAGE_INGEST, STAGE_INTERVIEW, withRecordedPauseHint, NOTE_DISCOVERY_PARK_AWAITING_RCA, NOTE_INGEST_PENDING, NOTE_INTERVIEW_PENDING, NOTE_GATES_VACUOUS_STANDARD, VERDICT_SKIPPED, GATE_COMMIT, STAGE_COMMIT, STAGE_COMPLETED, MilestoneSealedError, CiWatch, TriageProposal, buildSimpleView } from '../../../domain';
import { renderSimpleViewLines, simpleViewJson } from '../simple-view';
import { paint } from '../../color-policy';
import type { CliCommandContext } from '../context';

export async function runInitCommand(cliContext: CliCommandContext): Promise<number> {
  const { options, commandExecutor, confirmationPrompt, configRepo, promptsAllowed } = cliContext;

  const workspaceDir = options.workspaceDir || process.cwd();
  const initUseCase = new InitProjectUseCase({
    commandExecutor,
    buildDetector: new FileBuildDetector(),
    scaffolder: new FileProjectScaffolder(),
    confirmationPrompt,
    configRepo
  });
  const res = await initUseCase.execute({
    workspaceDir,
    yes: options.yes,
    interactive: promptsAllowed,
    force: options.force,
    dryRun: options.dryRun
  });

  if (options.json) {
    console.log(JSON.stringify(res, null, 2));
    return EXIT_CODE_SUCCESS;
  }

  console.log('\n=== CodeLoop: Project Init ===');
  if (res.skipped) {
    console.log(`Config already exists at ${res.configPath}. Use --force to overwrite.`);
    return EXIT_CODE_SUCCESS;
  }
  console.log(`${res.dryRun ? '[dry-run] Would write' : '✓ Wrote'} config: ${res.configPath}`);
  if (res.migratedFrom) {
    console.log(`  Migrated legacy settings from: ${res.migratedFrom}`);
  }
  if (res.config?.git) {
    console.log(`  Git: remote=${res.config.git.remote} base=${res.config.git.baseBranch} forge=${res.config.git.forge}`);
  }
  if (res.config?.verification) {
    console.log(`  Ecosystem: ${res.config.verification.ecosystem}`);
    console.log(`  Fast checks: ${res.config.verification.fastCheck?.length ?? 0}, smoke steps: ${res.config.verification.smoke?.steps.length ?? 0}, gates: ${res.config.verification.gates?.length ?? 0}`);
  }
  const verb = res.dryRun ? 'would add' : 'added';
  if (res.gitignoreReplaced.length > 0) {
    console.log(`  .gitignore: ${res.dryRun ? 'would replace' : 'replaced'} blanket ignore(s): ${res.gitignoreReplaced.join(', ')}`);
  }
  if (res.gitignoreAdded.length > 0) {
    console.log(`  .gitignore: ${verb} ${res.gitignoreAdded.length} rule(s): ${res.gitignoreAdded.join(', ')}`);
  } else if (res.gitignoreReplaced.length === 0) {
    console.log('  .gitignore: already up to date');
  }
  console.log('');
  return EXIT_CODE_SUCCESS;
}

export async function runNextCommand(cliContext: CliCommandContext): Promise<number> {
  const { stateRepo, issueValue, options, lifecycleWorkspaceDir } = cliContext;

  // Issue #251 AC-251.4: a corrupt NAMED checkpoint is a rendered failure,
  // not a raw stack out of `runCli`.
  try {
  // The command context is resolved from the CLI's own repository, and the
  // use case reads AND writes through `ctx.repo` — so `next` can no longer
  // contradict `status` about which checkpoint is live, and the context
  // write lands in the resolved checkpoint instead of the root (#250).
  const ctx = await resolveCommandContext(stateRepo, issueValue);
  const getNextActionUseCase = buildGetNextActionUseCase(cliContext, ctx.repo, issueValue);
  const res = await getNextActionUseCase.execute({
    configPath: options.configPath,
    issue: issueValue,
    restart: options.restart,
    dryRun: options.dryRun,
    workspaceDir: lifecycleWorkspaceDir
  });

  // A persisted gate pause (quota exhaustion, exhausted retries) must never be
  // mistaken for a runnable directive. It is read BEFORE the `--json` branch
  // because that command is what the agent harness runs (skills/codeloop/SKILL.md),
  // and a pause it cannot see is a pause it will happily execute through.
  //
  // The pause is RE-READ from `ctx.repo` AFTER the use case ran (no
  // snapshot override): a TRIAGE pause that `next` itself just wrote must
  // still be reported (#250, R7). The snapshot is read once and shared with
  // the synthesised gate pause below, so `next` cannot describe two
  // different checkpoints.
  const snapshotAfter = await Promise.resolve(ctx.repo.load()).catch(() => null);
  const persistedPause = await readPersistedGatePause(ctx.repo, snapshotAfter);
  const pausedAtBreakerGate = persistedPause?.gate === GATE_CIRCUIT_BREAKER;

  // Issue #282: a checkpoint can carry a worktree descriptor whose
  // directory is gone. The directive's top-level `worktreePath` must be
  // truthful about that — suppressed when stale, reported alongside — and
  // the checkpoint is NOT repaired here (see `describeWorktreeTruth`).
  const worktreeTruth = describeWorktreeTruth(res.worktreePath);
  const staleRemediation = worktreeTruth.stalePath
    ? formatStaleWorktreeNote(worktreeTruth.stalePath, issueValue)
    : '';
  // A dead path must not travel inside `humanSummary` or a subagent prompt
  // as if it were a usable Cwd: redact it and name the repair (#282 review).
  const truthful = redactStaleWorktreeArtifacts(
    res,
    worktreeTruth.stalePath,
    staleRemediation
  );

  // Issue #315 (Defect E / AC-7): a HUMAN GATE is not actionable work. The
  // old rule (`actionable === pause === null`) made every unpaused
  // `human_gate` — COMMIT, the DISCOVERY plan-directory park, the missing
  // worktree gate — report `actionable: true` with `pause: null`, so a
  // harness that gates on `actionable` treated a human gate as automated
  // work. A gate that is not a PERSISTED pause still carries a pause OBJECT
  // (synthesised here), so `actionable:false` and a non-null `pause` can
  // never disagree.
  const gatePause =
    res.actionType === 'human_gate'
      ? synthesiseHumanGatePause(res, lastHistoryTimestamp(snapshotAfter))
      : null;
  const pause = persistedPause ?? gatePause;
  // Issue #337: `actionable` means "a subagent may be dispatched NOW". A
  // directive whose stage is COMPLETE (`actionType: 'advance'`), an idle
  // report ('completed') and pre-flight ('preflight') carry NO payload, so
  // they are not actionable even though none of them is a human gate.
  const actionable = persistedPause === null && res.actionType === 'subagent';

  // Issue #576: the plain-language four-step view. Built from the directive's
  // authoritative actionType plus the checkpoint facts. The use case has
  // already run, so all existing side effects and --dry-run behaviour stand.
  let simpleView: ReturnType<typeof buildSimpleView> | null = null;
  if (options.simple) {
    const ciWatch = CiWatch.fromJSON(snapshotAfter?.ciWatch);
    const pendingProposalVo = TriageProposal.fromJSON(snapshotAfter?.triageProposal);
    const pending =
      pendingProposalVo && pendingProposalVo.approvedBy === null ? pendingProposalVo : null;
    simpleView = buildSimpleView({
      stage: truthful.currentStage,
      mode: snapshotAfter?.mode ?? null,
      pausedAtGate: snapshotAfter?.pausedAtGate ?? null,
      ciWatchStatus: ciWatch?.status ?? null,
      hasPendingTriageProposal: pending !== null,
      actionType: res.actionType
    });
  }

  if (options.json) {
    // Machine-readable output stays a single JSON document: the pause travels as
    // data, never as prose on stdout. `actionable` is the single boolean a harness
    // needs to decide whether to invoke the subagent.
    console.log(
      JSON.stringify(
        {
          ...truthful,
          // #275.6: every machine-readable payload states whether it was a
          // simulation. `next` is not read-only — it records context
          // fields — but `--dry-run` is honoured (issue #301) and declares
          // the suppressed writes in `wouldWrite`.
          dryRun: options.dryRun === true,
          worktreePath: worktreeTruth.livePath,
          worktreeStale: worktreeTruth.stalePath !== null,
          staleWorktreePath: worktreeTruth.stalePath,
          actionable,
          pause,
          ...(simpleView ? { simple: simpleViewJson(simpleView) } : {})
        },
        null,
        2
      )
    );
    // The 🛑 banner is for a PERSISTED pause only: a human gate is the
    // pipeline's normal shape, and warning about it every time would be
    // noise the operator learns to ignore.
    //
    // Issue #315 (AC-7): a persisted COMMIT pause is the human gate's own
    // accounting record (recorded by `run-review` so the wait is
    // measurable), not a blocker — a 🛑 "run codeloop resume" banner there
    // contradicted the directive's "run codeloop commit --create-pr".
    //
    // Issue #362 (Finding 3): the predicate is now the pause's own
    // `resumeCommand` rather than a hard-coded gate exception list, which
    // is the actual rule — warn only when there is something to resume.
    // APPROVAL, CIRCUIT_BREAKER and TRIAGE keep their existing behaviour
    // without growing the list.
    if (persistedPause && persistedPause.resumeCommand !== null) {
      // Warnings go to stderr so stdout stays parseable.
      console.error(`🛑 ${persistedPause.message}`);
    }
    if (worktreeTruth.stalePath) {
      console.error(`⚠ ${worktreeTruth.stalePath}: ${staleRemediation}`);
    }
    return EXIT_CODE_SUCCESS;
  }

  if (simpleView) {
    if (worktreeTruth.stalePath) {
      console.error(`⚠ ${worktreeTruth.stalePath}: ${staleRemediation}`);
    }
    console.log('\n=== CodeLoop: Next ===');
    for (const line of renderSimpleViewLines(simpleView)) {
      console.log(line);
    }
    console.log('');
    return EXIT_CODE_SUCCESS;
  }

  console.log('\n=== CodeLoop: Next Subagent Directive ===');
  if (pausedAtBreakerGate) {
    console.log(`Status       : 🛑 ${GATE_CIRCUIT_BREAKER} — ${truthful.humanSummary}`);
    console.log('Resolve the blocking condition (e.g. wait for the provider quota window),');
    console.log(`then re-run \`${RESUME_COMMAND}\`. State is checkpointed; nothing is lost.\n`);
  }
  console.log(`Current Stage : ${formatStageBadge(truthful.currentStage)}`);
  console.log(`Next Action   : ${truthful.title}`);
  if (truthful.baseBranch) {
    console.log(`Base Branch   : ${truthful.baseBranch}`);
  }
  if (truthful.taskBranch) {
    console.log(`Task Branch   : ${truthful.taskBranch}`);
  }
  if (worktreeTruth.livePath) {
    console.log(`Target Cwd    : ${worktreeTruth.livePath}`);
  }
  if (worktreeTruth.stalePath) {
    // One warning, on stderr: stdout stays parseable, and the operator is
    // told how to repair the descriptor instead of being handed a dead path.
    console.error(`⚠ ${worktreeTruth.stalePath}: ${staleRemediation}`);
  }
  console.log(`Description   : ${truthful.description}`);
  console.log(`Summary       : ${truthful.humanSummary}`);
  if (truthful.actionType === 'wait' && typeof truthful.retryAfterSeconds === 'number') {
    console.log(`Retry After   : ${truthful.retryAfterSeconds}s`);
  }
  if (truthful.warning) {
    console.log(`Warning       : ${truthful.warning}`);
  }
  // Issue #389: a measured write outside the stage's scope must be visible
  // in the human-readable directive, not only in `--json`.
  if (truthful.stageFindings && truthful.stageFindings.length > 0) {
    console.log(`Findings      : ${truthful.stageFindings.length}`);
    truthful.stageFindings.forEach((finding) => {
      console.log(`  ⚠ [${finding.rule}] ${finding.path} — ${finding.detail}`);
    });
  }
  console.log('');

  // Issue #301: a dry run reads and declares, never writes.
  if (options.dryRun) {
    if (res.wouldWrite.length > 0) {
      console.log('[dry-run] No checkpoint was written.');
      res.wouldWrite.forEach((entry) => console.log(`  would write: ${entry}`));
    } else {
      console.log('[dry-run] Nothing would be written.');
    }
    console.log('');
  }

  if (truthful.invocationPayload) {
    console.log('--- invoke_subagent JSON Payload ---');
    console.log(JSON.stringify(truthful.invocationPayload, null, 2));
    console.log('\nPass this payload directly to invoke_subagent or copy into chat.\n');
  }
  return EXIT_CODE_SUCCESS;
  } catch (err: unknown) {
    console.error(`✗ Next failed: ${err instanceof Error ? err.message : String(err)}`);
    return EXIT_CODE_FAILURE;
  }
}

export async function runResetCommand(cliContext: CliCommandContext): Promise<number> {
  const { stateRepo, issueValue, options } = cliContext;

  // The repository the CLI constructed: `resetTask` derives the task path
  // from the workspace root, so the repository's own binding does not
  // matter for `reset --issue <n>` (#250). For a ROOT reset the binding
  // DOES matter — it names the file that is deleted — which is why the
  // report prints `result.path` (the truth) instead of a literal.
  const resetUseCase = new ResetPipelineUseCase(stateRepo);
  const result = await resetUseCase.execute({
    issue: issueValue,
    all: options.all,
    dryRun: options.dryRun
  });

  if (result.dryRun) {
    // A simulation states what it WOULD do and predicts the real exit code
    // (#248): task-scope with nothing to clear exits 1, exactly like the
    // real command; root and `--all` exit 0 either way.
    if (result.scope === 'all') {
      console.log('[dry-run] Would purge .agyloop/state.json and all task checkpoints.');
      return EXIT_CODE_SUCCESS;
    }
    if (result.scope === 'task') {
      if (result.wouldClear) {
        console.log(`[dry-run] Would clear the checkpoint for issue #${result.issue} (${result.path}).`);
        return EXIT_CODE_SUCCESS;
      }
      console.error(`[dry-run] Nothing to clear for issue #${result.issue} (${result.path}).`);
      return EXIT_CODE_FAILURE;
    }
    if (result.wouldClear) {
      console.log(`[dry-run] Would clear ${result.path}.`);
    } else {
      console.log(`[dry-run] Nothing to clear at ${result.path}.`);
    }
    return EXIT_CODE_SUCCESS;
  }

  if (result.scope === 'all') {
    console.log('✓ CodeLoop pipeline state reset. .agyloop/state.json and all task checkpoints purged.');
    return EXIT_CODE_SUCCESS;
  }

  if (result.scope === 'task') {
    if (result.removed) {
      console.log(`✓ CodeLoop task state reset. Checkpoint for issue #${result.issue} cleared (${result.path}).`);
      return EXIT_CODE_SUCCESS;
    }
    // AC B4 (issue #250): the unconditional success line is GONE. A reset
    // that addressed a checkpoint which did not exist must not claim it
    // cleared one.
    console.error(`✗ No checkpoint found for issue #${result.issue} (${result.path}). Nothing was cleared.`);
    return EXIT_CODE_FAILURE;
  }

  // The TRUTH, not a literal: `resetRoot()` deletes `stateRepo.reset()`,
  // which is `stateRepo.getStateFilePath()`. Inside a task worktree the
  // CLI's repository is bound to `tasks/<n>.json`, so the old hardcoded
  // ".agyloop/state.json" named a file that was never touched (issue #250,
  // review N2).
  console.log(`✓ CodeLoop pipeline state reset. ${result.path} cleared.`);
  return EXIT_CODE_SUCCESS;
}

export async function runResumeCommand(cliContext: CliCommandContext): Promise<number> {
  const { stateRepo, options, issueValue } = cliContext;

  // Guarded by STATE_MUTATING_COMMANDS ('resume' clears the persisted pause, so it
  // mutates the checkpoint exactly like `reset` does): a subagent is refused above.
  try {
    const resumeUseCase = new ResumePipelineUseCase(stateRepo);
    const resumeResult = await resumeUseCase.execute({
      dryRun: options.dryRun,
      issue: issueValue,              // (#226 — was never forwarded)
    });

    if (options.json) {
      // Single JSON document on stdout; anything diagnostic goes to stderr.
      console.log(JSON.stringify(buildResumeJsonPayload(resumeResult, options.dryRun === true), null, 2));
      if (!resumeResult.success) {
        console.error(`✗ ${resumeResult.message}`);
      }
      return resumeResult.success ? EXIT_CODE_SUCCESS : EXIT_CODE_FAILURE;
    }

    if (!resumeResult.success) {
      console.error(`✗ ${resumeResult.message}`);
      return EXIT_CODE_FAILURE;
    }

    console.log('\n=== CodeLoop: Pipeline Resume ===');
    console.log(`${options.dryRun ? '[dry-run] ' : '✓ '}${resumeResult.message}`);
    if (resumeResult.resolvedFromIssue != null) {
      // A bare `resume` gives no hint that a task checkpoint was involved; without
      // this the operator cannot tell WHICH task was inspected (#226 D6).
      console.log(`  Task         : #${resumeResult.resolvedFromIssue} (${resumeResult.resolvedFromPath})`);
    }
    console.log(`  Cleared Gate : ${resumeResult.pausedAtGate ?? '(none)'}`);
    console.log(`  Cleared At   : ${resumeResult.pausedAtTimestamp ?? '(unknown)'}`);
    console.log(`  Stage        : ${resumeResult.currentStage ?? '(no checkpoint)'}`);
    if (resumeResult.resumed) {
      console.log(`  Next Step    : run \`codeloop next\` to obtain the next directive.`);
    }
    console.log('');
    return EXIT_CODE_SUCCESS;
  } catch (err: unknown) {
    console.error(`✗ Resume failed: ${err instanceof Error ? err.message : String(err)}`);
    return EXIT_CODE_FAILURE;
  }
}

export async function runHaltCommand(cliContext: CliCommandContext): Promise<number> {
  const { options, stateRepo, issueValue } = cliContext;

  // Inbound quota-halt channel (issue #220): the runner-side caller invokes
  // this as a separate process when it observes a 429. Guarded by
  // STATE_MUTATING_COMMANDS but carved out for subagents above, like `triage`.
  try {
    if (options.reason !== 'quota') {
      console.error(`Error: 'halt' requires --reason quota. Example: codeloop halt --reason quota [--retry-after <seconds>].`);
      return EXIT_CODE_FAILURE;
    }

    let retryAfterSeconds: number | undefined;
    if (options.retryAfter !== null && options.retryAfter !== undefined) {
      const raw = options.retryAfter;
      if (!/^\d{1,6}$/.test(raw)) {
        console.error(`Error: Invalid --retry-after '${raw}'. Expected a non-negative integer number of seconds (0-999999).`);
        return EXIT_CODE_FAILURE;
      }
      retryAfterSeconds = Number(raw);
    }

    // The context decides the FILE. `halt` used to write `.agyloop/state.json`
    // while its sibling `status` read `tasks/999.json` (#250, AC B2).
    const ctx = await resolveCommandContext(stateRepo, issueValue);
    const haltUseCase = new HaltPipelineUseCase(ctx.repo);
    const haltResult = await haltUseCase.execute({
      reason: 'quota',
      retryAfterSeconds,
      dryRun: options.dryRun,
      issue: issueValue
    });

    if (!haltResult.success) {
      console.error(`✗ ${haltResult.message}`);
      return EXIT_CODE_FAILURE;
    }

    if (options.json) {
      // Single JSON document on stdout; anything diagnostic goes to stderr.
      console.log(
        JSON.stringify(
          {
            success: haltResult.success,
            dryRun: options.dryRun === true,
            halted: haltResult.halted,
            persisted: haltResult.persisted,
            pausedAtGate: haltResult.pausedAtGate,
            pausedAtTimestamp: haltResult.pausedAtTimestamp,
            quotaResetAt: haltResult.quotaResetAt,
            quotaResetEstimated: haltResult.quotaResetEstimated,
            retryAfterSeconds: haltResult.retryAfterSeconds,
            issue: haltResult.issue,
            message: haltResult.message
          },
          null,
          2
        )
      );
      return EXIT_CODE_QUOTA_EXHAUSTED;
    }

    console.log('\n=== CodeLoop: Provider Quota Halt ===');
    if (options.dryRun) {
      // Never `✓ Quota halt recorded` — nothing was recorded (#248).
      console.log(`[dry-run] Would record a quota halt at the ${haltResult.pausedAtGate} gate — nothing was written.`);
      console.log(`  Quota Resets : ${haltResult.quotaResetAt}${haltResult.quotaResetEstimated ? ' (estimated)' : ''}`);
      console.log(`  Next Step    : run \`${QUOTA_RESUME_COMMAND}\` once the quota window resets.`);
      console.log('');
      return EXIT_CODE_QUOTA_EXHAUSTED;
    }
    console.log(`✓ Quota halt recorded at the ${haltResult.pausedAtGate} gate — nothing is lost.`);
    console.log(`  Paused At    : ${haltResult.pausedAtTimestamp ?? '(unknown)'}`);
    console.log(`  Quota Resets : ${haltResult.quotaResetAt}${haltResult.quotaResetEstimated ? ' (estimated)' : ''}`);
    console.log(`  Next Step    : run \`${QUOTA_RESUME_COMMAND}\` once the quota window resets.`);
    console.log('');
    return EXIT_CODE_QUOTA_EXHAUSTED;
  } catch (err: unknown) {
    console.error(`✗ Halt failed: ${err instanceof Error ? err.message : String(err)}`);
    return EXIT_CODE_FAILURE;
  }
}

export async function runAbortCommand(cliContext: CliCommandContext): Promise<number> {
  const { stateRepo, issueValue, commandExecutor, worktreeManager, planGenerator, options, etherSandboxService, config, lifecycleWorkspaceDir } = cliContext;

  console.log('\n🛑 CodeLoop: Initiating Emergency Abort Protocol...');
  // The teardown must run even when the checkpoint is UNREADABLE: a corrupt
  // `tasks/<n>.json` is precisely the state an operator aborts FROM (issue
  // #250, review B1). Before #250 the checkpoint was read only in the
  // use case's LAST step — inside a try/catch, AFTER the teardown — so a
  // corrupt file could never stop the teardown. Resolving the scope before
  // the use case must not reintroduce that failure mode.
  const ctx = await resolveCommandContext(stateRepo, issueValue, { tolerant: true });
  if (ctx.error !== null) {
    // `⚠`, not `✗`: the abort itself SUCCEEDS — only the optional audit
    // checkpoint was unreadable.
    console.error(
      `⚠ Could not read the checkpoint (${ctx.repo.getStateFilePath()}): ` +
      `${ctx.error instanceof Error ? ctx.error.message : String(ctx.error)}. ` +
      'Continuing the teardown.'
    );
  }
  const abortUseCase = new AbortPipelineUseCase({
    stateRepo: ctx.repo,
    commandExecutor,
    worktreeManager,
    planGenerator
  });

  const abortResult = await abortUseCase.execute({
    workspaceDir: lifecycleWorkspaceDir,
    issue: issueValue,
    force: options.force,
    quarantine: options.quarantine,
    noQuarantine: options.noQuarantine,
    dryRun: options.dryRun,
    etherSandboxService,
    config
  });

  if (abortResult.dryRun) {
    renderAbortDryRun(abortResult);
    return EXIT_CODE_SUCCESS;
  }

  console.log(`✓ Emergency Abort completed in ${abortResult.durationMs}ms:`);
  console.log(`  - Processes terminated     : ${abortResult.processesTerminated}`);
  console.log(`  - Stale git locks cleared  : ${abortResult.indexLockRemoved ? 'YES' : 'NONE'}`);
  renderAbortQuarantine(abortResult);
  console.log(`  - Containers terminated    : ${abortResult.containersTerminated.length}`);
  for (const c of abortResult.containersTerminated) {
    console.log(`    * ${c}`);
  }
  console.log(`  - Summary audit checkpoint : ${abortResult.auditLogged ? 'LOGGED' : 'SKIPPED'}`);
  console.log('');
  return EXIT_CODE_SUCCESS;
}

export async function runTransitionCommand(cliContext: CliCommandContext): Promise<number> {
  const { options, stateRepo, issueValue, worktreeManager, makeInferBaseBranchUseCase, planGenerator, commandExecutor, stateRoot, lifecycleWorkspaceDir } = cliContext;

  if (!options.stageArg) {
    console.error('Error: Please specify target stage. Example: codeloop transition PLAN');
    console.error('Valid stages:', Object.keys(STAGES).join(', '));
    return EXIT_CODE_FAILURE;
  }
  try {
    // The context decides the FILE and the MODE: `transition` used to act on
    // the ROOT checkpoint's stage/mode while `status` reported the task
    // checkpoint's (#250, AC A3).
    const ctx = await resolveCommandContext(stateRepo, issueValue);
    const transitionUseCase = new TransitionStageUseCase(
      ctx.repo,
      worktreeManager,
      makeInferBaseBranchUseCase(ctx.repo),
      planGenerator,
      new FileGateReportRepository({
        workspaceDir: stateRoot,
        issue: issueValue ?? null
      }),
      commandExecutor,
      new FileSourceReader()
    );
    await transitionUseCase.execute({
      targetStage: options.stageArg as StageName,
      metadata: { note: 'Manual CLI transition' },
      dryRun: options.dryRun,          // (#226 — was silently dropped)
      noWorktree: options.noWorktree,
      baseBranch: options.baseBranch,
      issue: issueValue,
      title: options.title,
      workspaceDir: lifecycleWorkspaceDir,
      skipInterview: options.skipInterview
    });
    await ensureCiPollerAfterCommand(cliContext, ctx.repo, issueValue ?? ctx.issue, {
      dryRun: options.dryRun,
      configPath: options.configPath
    });
    console.log(
      `${options.dryRun ? '[dry-run] ' : '✓ '}Transitioned to ${formatStageBadge(options.stageArg)}`
    );
    return EXIT_CODE_SUCCESS;
  } catch (err: unknown) {
    console.error(`✗ ${err instanceof Error ? err.message : String(err)}`);
    return EXIT_CODE_FAILURE;
  }
}

export async function runDefaultCommand(cliContext: CliCommandContext): Promise<number> {
  const { command, stateRepo, issueValue, makeLifecycleUseCase, lifecycleWorkspaceDir, options, promptsAllowed, cleanRoomPolicy } = cliContext;

  if (command !== null) {
    console.error(`Error: Unknown command "${command}". Run "codeloop --help" for available commands.\n`);
    return EXIT_CODE_FAILURE;
  }

  // Default execution: Continuous Lifecycle Orchestration
  console.log(`\n🔄 CodeLoop Continuous Development Lifecycle`);
  try {
    const ctx = await resolveCommandContext(stateRepo, issueValue);
    const result = await makeLifecycleUseCase(ctx.repo).execute({
      mode: MODE_STANDARD,
      workspaceDir: lifecycleWorkspaceDir,
      issue: issueValue,
      title: options.title,
      type: options.type,
      commitAfter: options.commitAfter,
      // Issue #315 (AC-22/AC-25 / #332): a hands-off `--commit-after` run
      // opens the delivery PR itself. Without this, every unattended path
      // stopped one step short of delivery — pushed branch, no PR, and a
      // checkpoint claiming COMPLETED. An interactive/forwarded run keeps
      // the opt-in default and gets the printed `gh pr create …` line.
      createPr: options.createPr || options.commitAfter === true,
      yes: options.yes,
      staged: options.staged,
      message: options.message,
      interactive: promptsAllowed,
      interactiveCommit: promptsAllowed && !options.yes,
      dryRun: options.dryRun,
      configPath: options.configPath,
      skipDiscovery: options.skipDiscovery,
      skipInterview: options.skipInterview,
      worktree: options.noWorktree ? false : true,
      noSync: options.noSync,
      noIngest: options.noIngest,
      baseBranch: options.baseBranch || undefined,
      planPath: options.planPath,
      planDir: options.planDir,
      cleanRoom: cleanRoomPolicy
    });
    renderEtherPreflight(result.sandboxPreflight);
    if (!options.dryRun && result.currentStage === STAGE_AWAIT_CI) {
      await ensureCiPollerAfterCommand(cliContext, ctx.repo, issueValue ?? ctx.issue, {
        dryRun: options.dryRun,
        configPath: options.configPath
      });
    }

    if (result.currentStage === STAGE_INGEST) {
      console.log(`\n${NOTE_INGEST_PENDING}\n`);
      return EXIT_CODE_SUCCESS;
    }

    if (result.currentStage === STAGE_INTERVIEW) {
      console.log(`\n${NOTE_INTERVIEW_PENDING}\n`);
      return EXIT_CODE_SUCCESS;
    }

    if (result.pausedAtGate === GATE_APPROVAL) {
      const suppliedPlanPath = result.planResult?.suppliedPlanPath ?? null;
      if (suppliedPlanPath) {
        printSuppliedPlanSummary(suppliedPlanPath, result.currentStage);
      } else if (result.planResult?.scaffoldInfo) {
        printPlanScaffoldSummary(result.planResult.scaffoldInfo);
      }
      console.log(`🛑 Paused at ${formatStageBadge(STAGE_APPROVAL)} gate.`);
      console.log(`Review artifacts and run 'codeloop implement' (or 'codeloop') to continue.\n`);
      return EXIT_CODE_SUCCESS;
    }

    // Issue #237, finding 3: same park, same silence as the `plan` case. A
    // re-entry that parks at DISCOVERY leaves `currentStage === DISCOVERY`,
    // so the "Pipeline at stage: DISCOVERY" line below reads like progress
    // and never names the outstanding work. `RunLifecycleUseCase.
    // executeStandardMode` builds the message; print it.
    if (result.planResult?.discoveryParked === true) {
      console.log(`\n🛑 ${result.message ?? withRecordedPauseHint(NOTE_DISCOVERY_PARK_AWAITING_RCA, result.pausedAtGate)}\n`);
      return EXIT_CODE_SUCCESS;
    }

    if (result.worktree) {
      console.log(`🌲 Isolated Worktree: ${result.worktree.worktreePath} (branch: ${result.worktree.branch})`);
    }

    if (result.qualityGateResult?.summaryReport) {
      console.log('\n' + result.qualityGateResult.summaryReport + '\n');
    }

    if (result.qualityGateResult && !result.qualityGateResult.passed) {
      // Issue #259: a VACUOUS verdict is a REFUSAL, not a failure. No gate
      // command ran and nothing was reverted, so the "gates failed /
      // reverted to IMPLEMENT" copy would be a false claim. The
      // lifecycle's message is the truth.
      if (result.qualityGateResult.vacuous === true) {
        // The fallback is the domain constant with `{baseRef}` substituted
        // from the verdict — the same source the lifecycle uses — so the
        // message can never drift from the lifecycle's own wording.
        const baseRef = result.implementationDiff?.baseRef ?? 'main';
        console.error(`⚠ ${result.message ?? NOTE_GATES_VACUOUS_STANDARD.replace('{baseRef}', baseRef)}`);
        return EXIT_CODE_SUCCESS;
      }
      console.error(`✗ Quality gates failed. Pipeline reverted to ${formatStageBadge(result.currentStage)}.`);
      return EXIT_CODE_FAILURE;
    }

    if (result.reviewResult) {
      if (result.reviewResult.verdict.status === VERDICT_SKIPPED) {
        // Loud, distinct advisory (issue #236) — same treatment as the yolo handler.
        console.error(`⚠ AI PR Review: SKIPPED — no reviewer output and no critique report. Proceeding WITHOUT AI review.`);
        console.error(`  Enable it: \`codeloop critique install\` or dispatch the Reviewer via \`codeloop next\`.`);
      } else {
        console.log(`AI PR Review: ${result.reviewResult.verdict.status}`);
      }
      if (!result.reviewResult.passed) {
        console.error(`✗ AI Review requested changes. Pipeline reverted to ${formatStageBadge(result.currentStage)}.`);
        return EXIT_CODE_FAILURE;
      }
    }

    if (result.executeCommitResult && result.executeCommitResult.success) {
      console.log(`\n✓ Successfully committed: ${paint('1', String(result.executeCommitResult.commitHash))}`);
      console.log(`✓ Pipeline advanced to ${formatStageBadge(result.currentStage)}.`);
      if (result.executeCommitResult.fallbackUsed) {
        console.log(`✓ Remote push succeeded via HTTPS token fallback.`);
      }
      if (result.executeCommitResult.pushError) {
        console.log(`\n⚠️  Remote push failed. Worktree preserved for manual recovery.\n   Error: ${result.executeCommitResult.pushError}`);
      }
      console.log('');
      return EXIT_CODE_SUCCESS;
    }

    const breakerHaltCode = persistedHaltExitCode(result);
    if (breakerHaltCode !== null) {
      return breakerHaltCode;
    }

    if (result.pausedAtGate === GATE_COMMIT) {
      console.log(`🛑 Paused at ${formatStageBadge(STAGE_COMMIT)} gate. Run 'codeloop commit' to execute.\n`);
      return EXIT_CODE_SUCCESS;
    }

    if (result.currentStage === STAGE_COMPLETED) {
      console.log(`✓ Pipeline is in ${formatStageBadge(STAGE_COMPLETED)} stage.\n`);
    } else {
      console.log(`Pipeline at stage: ${formatStageBadge(result.currentStage)}\n`);
    }

    if (result.reviewResult?.updateNotification) {
      console.log('\n' + result.reviewResult.updateNotification);
    }

    return EXIT_CODE_SUCCESS;
  } catch (err: unknown) {
    const haltCode = lifecycleHaltExitCode(err);
    if (haltCode !== null) {
      return haltCode;
    }
    if (err instanceof MilestoneSealedError) {
      console.error(`\n🛑 ${err.message}\n`);
      return EXIT_CODE_FAILURE;
    }
    console.error(`✗ ${err instanceof Error ? err.message : String(err)}`);
    return EXIT_CODE_FAILURE;
  }
}
