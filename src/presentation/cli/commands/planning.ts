import { resolveCommandContext } from '../scope';
import { persistedHaltExitCode, lifecycleHaltExitCode } from '../runtime-guards';
import { printSuppliedPlanSummary, printPlanScaffoldSummary, renderEtherPreflight } from '../renderers';
import { formatStageBadge } from '../formatting';
import { MODE_PLAN, STAGE_INITIALIZED, STAGE_INGEST, STAGE_INTERVIEW, STAGE_DISCOVERY, STAGE_PLAN, GATE_APPROVAL, STAGE_APPROVAL, withRecordedPauseHint, NOTE_DISCOVERY_PARK_AWAITING_RCA, NOTE_INGEST_PENDING, NOTE_INTERVIEW_PENDING, EXIT_CODE_SUCCESS, MilestoneSealedError, EXIT_CODE_FAILURE, MODE_IMPLEMENT, STAGE_IMPLEMENT } from '../../../domain';
import type { CliCommandContext } from '../context';

export async function runPlanCommand(cliContext: CliCommandContext): Promise<number> {
  const { stateRepo, issueValue, makeLifecycleUseCase, lifecycleWorkspaceDir, options, promptsAllowed, cleanRoomPolicy } = cliContext;

  console.log(`\n🚀 Starting CodeLoop [PLAN-ONLY] Mode`);
  try {
    const ctx = await resolveCommandContext(stateRepo, issueValue);
    const result = await makeLifecycleUseCase(ctx.repo).execute({
      mode: MODE_PLAN,
      workspaceDir: lifecycleWorkspaceDir,
      issue: issueValue,
      title: options.title,
      type: options.type,
      dryRun: options.dryRun,
      configPath: options.configPath,
      skipDiscovery: options.skipDiscovery,
      skipInterview: options.skipInterview,
      planPath: options.planPath,
      planDir: options.planDir,
      // Issue #533 AC2/AC3: the same `--no-sync` contract as `implement`.
      // The progress channel is stderr because plan's stdout is the
      // operator report and `--json` consumers may parse it.
      noSync: options.noSync,
      noIngest: options.noIngest,
      cleanRoom: cleanRoomPolicy,
      onProgress: (message) => console.error(message),
      interactive: promptsAllowed
    });
    renderEtherPreflight(result.sandboxPreflight);

    const planBreakerHalt = persistedHaltExitCode(result);
    if (planBreakerHalt !== null) {
      return planBreakerHalt;
    }

    if (options.dryRun) {
      // #339 (item 2 + audit extra E1): the preview mirrors the REAL run's
      // branch — reuse when the real run adopts an existing directory,
      // scaffold only when it would create one, the supplied plan when
      // `--plan-path` is given, and NOTHING when the run would park (a park
      // scaffolds nothing). The title is the resolved one the real run
      // would scaffold with, never a placeholder guess.
      const preview = result.planResult?.dryRunPreview;
      if (preview?.action === 'supplied') {
        console.log(`\n[DRY RUN] Would use supplied plan: ${preview.dir}`);
      } else if (preview?.action === 'reuse') {
        console.log(`\n[DRY RUN] Would reuse existing plan directory: ${preview.dir}`);
      } else if (preview?.action === 'scaffold') {
        // Issue #364 (AC-7): name the SAME bounded folder and file the real
        // run would create, so the pre-flight check cannot report success
        // for a scaffold the real run refuses.
        const scaffoldTarget =
          preview.dir ??
          `artifacts/plans/${preview.folderName ? `${preview.folderName}/` : ''}`;
        const createdFile = preview.fileName ? ` and create ${preview.fileName}` : '';
        console.log(
          `\n[DRY RUN] Would scaffold ${scaffoldTarget}${createdFile} for: "${preview.title}" (type: ${preview.type})`
        );
      }
    } else {
      const suppliedPlanPath = result.planResult?.suppliedPlanPath ?? null;
      if (suppliedPlanPath) {
        console.log('');
        printSuppliedPlanSummary(suppliedPlanPath, result.currentStage);
      } else if (result.planResult?.scaffoldInfo) {
        console.log('');
        printPlanScaffoldSummary(result.planResult.scaffoldInfo);
      }
    }

    // Issue #315 (Defect B, AC-3/AC-4): the subagent block ADVERTISES the
    // NEXT dispatch, so it may only be printed when the stage it names is
    // still the next actionable stage once this command returns. A dry run
    // writes nothing, so for it the stage on disk is the only truth. And it
    // must never fire on an invocation whose work was Discovery: no planner
    // ran there, and printing `planner`/`pro` after a run that only read the
    // RCA report is the defect itself (it fired on the park path too). Those
    // paths name the subagent that actually ran instead.
    const previousStage = ctx.snapshot?.currentStage ?? null;
    const stageAfterThisRun = options.dryRun ? previousStage : result.currentStage;
    const enteredAtDiscoveryWork =
      previousStage === null ||
      previousStage === STAGE_INITIALIZED ||
      previousStage === STAGE_INGEST ||
      previousStage === STAGE_DISCOVERY;
    const plannerIsNextActionable =
      stageAfterThisRun === STAGE_PLAN &&
      !enteredAtDiscoveryWork &&
      result.pausedAtGate !== GATE_APPROVAL &&
      result.planResult?.discoveryParked !== true;

    if (plannerIsNextActionable && result.planResult?.plannerDef) {
      const p = result.planResult.plannerDef;
      console.log(`\nSubagent     : ${p.name} (${p.role})`);
      console.log(`Model Tier   : ${p.model}`);
      console.log(`Whitelisted  : ${p.tools.join(', ')}`);
      console.log(
        `Safety Guard : Scoped plan modification (write_tools=${p.capabilities.enable_write_tools}, mcp_tools=${p.capabilities.enable_mcp_tools})\n`
      );
    } else if (
      result.planResult?.discoveryDef &&
      // #339 (item 1): `--skip-discovery` exists to SKIP Discovery — the
      // block must never name the Discovery subagent for a run that
      // deliberately performed none. It cannot suppress a park attribution:
      // the skip flag forces `ADVANCE_TO_PLAN`, so a park never coexists
      // with it.
      options.skipDiscovery !== true &&
      // Issue #400 (D1): only `discoveryParked` means DISCOVERY is still the
      // stage after this run — that is the one case where the next dispatch
      // really is the Discovery subagent. `previousStage === STAGE_DISCOVERY`
      // is true for a park AND for an advance, so it advertised a dispatch
      // that had already happened. Printing nothing on the advance is the
      // only statement true in both plan states (blank plan ⇒ `next`
      // dispatches the planner; substantive plan ⇒ `next` advances to
      // APPROVAL).
      result.planResult.discoveryParked === true
    ) {
      // The subagent this invocation still has to dispatch: the Discovery
      // attribution, never the planner's. `inherit` here is the model the
      // discovery role resolved to, not a `pro` attribution for work that
      // did not run.
      const d = result.planResult.discoveryDef;
      console.log(`\nSubagent     : ${d.name} (${d.role})`);
      console.log(`Model Tier   : ${d.model}\n`);
    }

    // #339 (item 2): the dry-run leg FIRST. It used to sit behind the park
    // leg, so a dry-run park printed the real park note ("State is
    // checkpointed") while writing nothing and never reached the
    // disclaimer. On a dry run the disclaimer ALWAYS prints; park/approval
    // outcomes follow as `Would …` statements only, and `result.message`
    // (the real park note) is never printed.
    if (options.dryRun) {
      // Issue #315 (Defect F, AC-5): a dry run writes no checkpoint, so it
      // must never claim an advance. The stage on disk is the stage it
      // reports; a fresh install with no checkpoint has none.
      const unchanged = previousStage
        ? `still ${formatStageBadge(previousStage)}`
        : 'no checkpoint exists yet';
      console.log(`\n[DRY RUN] Stage unchanged: ${unchanged}. No checkpoint was written.`);
      if (result.planResult?.discoveryParked === true) {
        console.log(
          '[DRY RUN] Would park at DISCOVERY for RCA: populate the discovery report, then run `codeloop plan --issue <n>` (or pass --skip-discovery).'
        );
      } else if (result.pausedAtGate === GATE_APPROVAL) {
        console.log(`[DRY RUN] Would pause at ${formatStageBadge(STAGE_APPROVAL)} gate.`);
      }
    } else if (result.pausedAtGate === GATE_APPROVAL) {
      console.log(`🛑 Paused at ${formatStageBadge(STAGE_APPROVAL)} gate.`);
      console.log(`Review artifacts in artifacts/plans/ and run 'codeloop implement' to continue.\n`);
    } else if (result.currentStage === STAGE_INGEST) {
      console.log(`\n${NOTE_INGEST_PENDING}\n`);
    } else if (result.currentStage === STAGE_INTERVIEW) {
      console.log(`\n${NOTE_INTERVIEW_PENDING}\n`);
    } else if (result.planResult?.discoveryParked === true) {
      // Issue #237, finding 3: a parked re-entry looks exactly like a
      // successful advance (`currentStage` is still DISCOVERY), so without
      // this leg `codeloop plan` printed "✓ Pipeline advanced to
      // DISCOVERY." — the precise string the plan wanted gone, and the
      // operator was never told the outstanding work is the RCA report.
      // `RunLifecycleUseCase.executePlanMode` already builds the message;
      // the CLI was simply dropping it on every mode but YOLO.
      console.log(`\n🛑 ${result.message ?? withRecordedPauseHint(NOTE_DISCOVERY_PARK_AWAITING_RCA, result.pausedAtGate)}\n`);
    } else if (previousStage !== null && previousStage === result.currentStage) {
      // Issue #315 (AC-5): the same success line fired at a stage the run
      // did not leave (e.g. `plan` at QUALITY_GATE named QUALITY_GATE as an
      // "advance"). Say what is true: nothing moved.
      console.log(`\nAlready at ${formatStageBadge(result.currentStage)}; nothing to advance.`);
    } else {
      console.log(`\n✓ Pipeline advanced to ${formatStageBadge(result.currentStage)}.`);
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

export async function runImplementCommand(cliContext: CliCommandContext): Promise<number> {
  const { stateRepo, issueValue, makeLifecycleUseCase, lifecycleWorkspaceDir, options, promptsAllowed, cleanRoomPolicy } = cliContext;

  console.log(`\n🚀 Resuming CodeLoop Implementation`);
  try {
    const ctx = await resolveCommandContext(stateRepo, issueValue);
    const result = await makeLifecycleUseCase(ctx.repo).execute({
      mode: MODE_IMPLEMENT,
      workspaceDir: lifecycleWorkspaceDir,
      // #426: the refusal teardown's only channel is `onProgress`; without
      // this the "cannot delete a branch" warning reached nobody.
      onProgress: (message) => console.error(message),
      issue: issueValue,
      configPath: options.configPath,
      dryRun: options.dryRun,
      worktree: options.noWorktree ? false : true,
      noSync: options.noSync,
      noIngest: options.noIngest,
      baseBranch: options.baseBranch || undefined,
      planPath: options.planPath,
      planDir: options.planDir,
      cleanRoom: cleanRoomPolicy,
      interactive: promptsAllowed
    });
    renderEtherPreflight(result.sandboxPreflight);

    const implementBreakerHalt = persistedHaltExitCode(result);
    if (implementBreakerHalt !== null) {
      return implementBreakerHalt;
    }

    const impl = result.implementationResult;
    if (impl?.resumed) {
      console.log(
        `${options.dryRun ? '[dry-run] ' : ''}Already at ${formatStageBadge(STAGE_IMPLEMENT)}. Resuming code modifications.\n`
      );
    } else {
      console.log(
        `${options.dryRun ? '[dry-run] ' : '✓ '}Advanced to ${formatStageBadge(STAGE_IMPLEMENT)}. Ready for code modifications.\n`
      );
    }
    if (options.dryRun) {
      // The mutation is correctly suppressed (`start-implementation.ts`
      // gates it on `dryRun`); only the output used to claim otherwise (#248).
      console.log('[dry-run] Nothing was written.\n');
    }

    if (result.worktree) {
      console.log(`🌲 Isolated Worktree: ${result.worktree.worktreePath} (branch: ${result.worktree.branch})`);
    }

    if (impl?.planPath) {
      console.log(`📁 Loaded Approved Plan: ${impl.planPath}`);
    }
    if (impl?.implementerDef) {
      console.log(`Subagent     : ${impl.implementerDef.name} (${impl.implementerDef.role})`);
      console.log(`Model Tier   : ${impl.implementerDef.model}`);
      console.log(`Write Tools  : ENABLED (${impl.implementerDef.writeCapabilitySummary})`);
      console.log(`Whitelisted  : ${impl.implementerDef.tools.join(', ')}\n`);
    }
    console.log(`Next Step    : Execute checklist items and run 'codeloop next' when complete.\n`);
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
