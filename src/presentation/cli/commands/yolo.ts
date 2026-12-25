import { resolveCommandContext } from '../scope';
import { ensureCiPollerAfterCommand } from '../ci-poller-bootstrap';
import { persistedHaltExitCode, lifecycleHaltExitCode } from '../runtime-guards';
import { printSuppliedPlanSummary, printPlanScaffoldSummary, printImplementerDirective, renderEtherPreflight } from '../renderers';
import { formatStageBadge } from '../formatting';
import { RESUME_COMMAND } from '../parsing';
import { MODE_YOLO, EXIT_CODE_SUCCESS, NOTE_IMPLEMENTATION_EVIDENCE_MISSING, NOTE_IMPLEMENTATION_UNMEASURABLE, NOTE_IMPLEMENTATION_PARK_UNCHANGED, NOTE_IMPLEMENTATION_STALE_WORKTREE, NOTE_IMPLEMENTATION_PARK_DISPATCH, PLAN_EMPTY_PARK_REPEAT_THRESHOLD, NOTE_IMPLEMENTATION_PLAN_EMPTY_REPEAT, NOTE_IMPLEMENTATION_PLAN_EMPTY, NOTE_IMPLEMENTATION_PLAN_EMPTY_NEXT, NOTE_IMPLEMENTATION_PARK_NEXT, EXIT_CODE_FAILURE, NOTE_GATES_VACUOUS_YOLO, VERDICT_SKIPPED, STAGE_COMMIT, STAGE_AWAIT_CI, MilestoneSealedError, InvalidTransitionError } from '../../../domain';
import { DetectImplementationDiffUseCase } from '../../../application';
import { paint } from '../../color-policy';
import type { CliCommandContext } from '../context';

export async function runYoloCommand(cliContext: CliCommandContext): Promise<number> {
  const { stateRepo, issueValue, makeLifecycleUseCase, lifecycleWorkspaceDir, options, promptsAllowed, cleanRoomPolicy, configRepo, planGenerator, githubGateway, worktreeManager, buildDetector, makeInferBaseBranchUseCase, commandExecutor, critique } = cliContext;

  console.log(`\n⚡ Starting CodeLoop [YOLO] Fast-Path Mode`);
  try {
    const ctx = await resolveCommandContext(stateRepo, issueValue);
    const result = await makeLifecycleUseCase(ctx.repo).execute({
      mode: MODE_YOLO,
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
      staged: options.staged,
      message: options.message,
      dryRun: options.dryRun,
      configPath: options.configPath,
      skipDiscovery: options.skipDiscovery,
      skipInterview: options.skipInterview,
      planPath: options.planPath,
      planDir: options.planDir,
      worktree: options.noWorktree ? false : true,
      noSync: options.noSync,
      noIngest: options.noIngest,
      baseBranch: options.baseBranch || undefined,
      cleanRoom: cleanRoomPolicy,
      interactive: promptsAllowed
    });
    renderEtherPreflight(result.sandboxPreflight);
    if (!options.dryRun && result.currentStage === STAGE_AWAIT_CI) {
      await ensureCiPollerAfterCommand(cliContext, ctx.repo, issueValue ?? ctx.issue, {
        dryRun: options.dryRun,
        configPath: options.configPath
      });
    }

    const yoloBreakerHalt = persistedHaltExitCode(result);
    if (yoloBreakerHalt !== null) {
      return yoloBreakerHalt;
    }

    if (options.dryRun) {
      console.log(`\n[DRY RUN] ${result.message || 'Simulated execution completed.'}\n`);
      return EXIT_CODE_SUCCESS;
    }

    // #234: yolo can halt before gates (bug issues parked at DISCOVERY, or the
    // wrong-stage guard checkpoint). Surface `result.message` + standard guidance
    // instead of falling through to the "gates and review passed" copy below.
    if (!result.qualityGateResult && !result.reviewResult && !result.executeCommitResult) {
      const suppliedPlanPath = result.planResult?.suppliedPlanPath ?? null;
      if (suppliedPlanPath) {
        printSuppliedPlanSummary(suppliedPlanPath, result.currentStage);
      } else if (result.planResult?.scaffoldInfo) {
        printPlanScaffoldSummary(result.planResult.scaffoldInfo);
      }

      // Issue #259: the implementation park. A non-green block on stderr
      // (the halt is NOT a success signal; stdout stays parseable), followed
      // by the implementer dispatch directive — produced by the SAME
      // `GetNextActionUseCase` that `codeloop next` uses, so the payload
      // shape cannot drift.
      if (result.implementationHalted) {
        const baseRef = result.implementationDiff?.baseRef ?? 'main';
        const measurementError = result.implementationDiff?.measurementError ?? null;
        const baseAheadCommits = result.implementationDiff?.baseAheadCommits ?? 0;
        const mergeBase = result.implementationDiff?.mergeBase ?? null;

        console.error(`⚠ ${NOTE_IMPLEMENTATION_EVIDENCE_MISSING}.`);
        if (measurementError !== null) {
          // Issue #263: the branch's own changes could not be measured, so
          // "the working tree is unchanged" would be a claim the probe
          // cannot support. Say what actually happened instead.
          console.error(
            `   ${NOTE_IMPLEMENTATION_UNMEASURABLE.replace('{baseRef}', baseRef).replace(
              '{error}',
              measurementError
            )}`
          );
        } else {
          console.error(`   ${NOTE_IMPLEMENTATION_PARK_UNCHANGED.replace('{baseRef}', baseRef)}`);
          if (baseAheadCommits > 0 && mergeBase !== null) {
            // Issue #263: staleness is advisory — the corrected measurement
            // is the enforcement — but the operator should know that the
            // build about to be gated is behind the base branch.
            console.error(
              `   ⚠ ${NOTE_IMPLEMENTATION_STALE_WORKTREE.replace(
                '{ahead}',
                String(baseAheadCommits)
              )
                .replace('{baseRef}', baseRef)
                .replace('{mergeBase}', mergeBase.slice(0, 7))}`
            );
          }
        }
        console.error(`   ${NOTE_IMPLEMENTATION_PARK_DISPATCH}`);

        // Issue #259 (S10): the fast-path never dispatches the PLANNER
        // either, so its plan is the tool's own blank scaffold. A directive
        // that points at an EMPTY plan is a false instruction — the
        // implementer would have nothing to execute. The advisory replaces
        // the ordinary continuation line (printing both would tell the
        // operator to dispatch an implementer with nothing to do) and the
        // payload is suppressed entirely.
        //
        // Issue #263: the plan-empty advisory is tied to the MEASURED case
        // only — when the tree could not be measured, the first problem is
        // that the tree cannot be certified.
        if (measurementError === null && result.implementationPlanEmpty === true) {
          const planPath = result.implementationResult?.planPath ?? '(the scaffolded plan)';
          const parkCount = result.implementationPlanParkCount ?? 1;
          if (parkCount >= PLAN_EMPTY_PARK_REPEAT_THRESHOLD) {
            console.error(
              `   ${NOTE_IMPLEMENTATION_PLAN_EMPTY_REPEAT.replace('{planPath}', planPath).replace('{count}', String(parkCount))}`
            );
          } else {
            console.error(`   ${NOTE_IMPLEMENTATION_PLAN_EMPTY.replace('{planPath}', planPath)}`);
          }
          console.error(`   ${NOTE_IMPLEMENTATION_PLAN_EMPTY_NEXT}`);
        } else {
          console.error(`   ${NOTE_IMPLEMENTATION_PARK_NEXT}`);
          await printImplementerDirective(ctx.repo, configRepo, planGenerator, githubGateway, worktreeManager, buildDetector, makeInferBaseBranchUseCase(ctx.repo), new DetectImplementationDiffUseCase(commandExecutor), options.configPath, issueValue, critique, lifecycleWorkspaceDir);
        }
        return EXIT_CODE_SUCCESS;
      }

      console.log(`\n${result.success ? '⏸' : '🛑'} ${result.message ?? `YOLO fast-path halted at ${result.currentStage}.`}\n`);
      return result.success ? EXIT_CODE_SUCCESS : EXIT_CODE_FAILURE;
    }

    {
      const suppliedPlanPath = result.planResult?.suppliedPlanPath ?? null;
      if (suppliedPlanPath) {
        printSuppliedPlanSummary(suppliedPlanPath, result.currentStage);
        console.log(`⚡ Auto-approved plan gate -> streaming into implementation.`);
      } else if (result.planResult?.scaffoldInfo) {
        printPlanScaffoldSummary(result.planResult.scaffoldInfo);
        console.log(`⚡ Auto-approved plan gate -> streaming into implementation.`);
      }
    }

    if (result.worktree) {
      console.log(`🌲 Isolated Worktree: ${result.worktree.worktreePath} (branch: ${result.worktree.branch})`);
    }

    if (result.qualityGateResult?.summaryReport) {
      console.log('\n' + result.qualityGateResult.summaryReport + '\n');
    }

    if (result.qualityGateResult && !result.qualityGateResult.passed) {
      // Issue #259 (defence in depth): a VACUOUS verdict is a REFUSAL, not
      // a failure — no gate command ran, nothing was reverted, and no gate
      // retry was consumed. The "gates failed / reverted" copy would be a
      // false claim.
      if (result.qualityGateResult.vacuous === true) {
        console.error(`⚠ ${result.message ?? NOTE_GATES_VACUOUS_YOLO}`);
        return EXIT_CODE_SUCCESS;
      }
      console.error(`✗ Quality gates failed in YOLO mode. Pipeline reverted to ${formatStageBadge(result.currentStage)}.`);
      return EXIT_CODE_FAILURE;
    }

    if (result.reviewResult) {
      if (result.reviewResult.verdict.status === VERDICT_SKIPPED) {
        // Loud, distinct advisory (issue #236): absence of a reviewer must never
        // masquerade as a rejection. console.error keeps it on stderr and
        // capture-able by the existing runCli test harnesses.
        console.error(`⚠ AI PR Review: SKIPPED — no reviewer output and no critique report. Proceeding WITHOUT AI review.`);
        console.error(`  Enable it: \`codeloop critique install\` or dispatch the Reviewer via \`codeloop next\`.`);
      } else {
        console.log(`✓ AI PR Review: ${result.reviewResult.verdict.status}`);
      }
      if (!result.reviewResult.passed) {
        console.error(`✗ AI Review requested changes in YOLO mode. Pipeline reverted to ${formatStageBadge(result.currentStage)}.`);
        return EXIT_CODE_FAILURE;
      }
    }

    if (result.executeCommitResult && result.executeCommitResult.success) {
      console.log(`\n✓ 100% Unattended Loop Finished: ${paint('1', String(result.executeCommitResult.commitHash))}`);
      console.log(`✓ Pipeline Stage: ${formatStageBadge(result.currentStage)}.`);
      if (result.executeCommitResult.fallbackUsed) {
        console.log(`✓ Remote push succeeded via HTTPS token fallback.`);
      }
      if (result.executeCommitResult.pushError) {
        console.log(`\n⚠️  Remote push failed. Worktree preserved for manual recovery.\n   Error: ${result.executeCommitResult.pushError}`);
      }
      console.log('');
    } else if (result.reviewResult?.verdict.status === VERDICT_SKIPPED) {
      console.log(`\n✓ Quality gates passed in YOLO mode. AI review SKIPPED (advisory — no reviewer output or critique report).`);
      console.log(`🛑 Paused at ${formatStageBadge(STAGE_COMMIT)} gate. Run 'codeloop commit' or re-run with '--commit-after'.\n`);
    } else {
      console.log(`\n✓ Quality gates and AI review passed in YOLO mode.`);
      console.log(`🛑 Paused at ${formatStageBadge(STAGE_COMMIT)} gate. Run 'codeloop commit' or re-run with '--commit-after'.\n`);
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
    // #234: a wrong-stage transition that still escapes a use case gets the
    // standard checkpoint guidance instead of a bare `✗`.
    if (err instanceof InvalidTransitionError) {
      console.error(`\n🛑 ${err.message}`);
      console.error(`State is checkpointed — run \`codeloop next\` for the next directive or \`${RESUME_COMMAND}\` to clear a pause.\n`);
      return EXIT_CODE_FAILURE;
    }
    console.error(`✗ ${err instanceof Error ? err.message : String(err)}`);
    return EXIT_CODE_FAILURE;
  }
}
