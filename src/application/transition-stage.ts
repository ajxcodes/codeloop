/**
 * codeloop - TransitionStageUseCase
 *
 * Rehydrates StateMachine, executes pure transition, and persists checkpoint.
 */

import {
  StateMachine,
  TriageEntry,
  StageName,
  ExecutionMode,
  MODE_STANDARD,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  STAGE_INITIALIZED,
  STAGE_DISCOVERY,
  STAGE_INTERVIEW,
  STAGE_PLAN,
  STAGE_APPROVAL,
  STAGE_IMPLEMENT,
  STAGE_QUALITY_GATE,
  STAGE_REVIEW,
  STAGE_COMMIT,
  STAGE_AWAIT_CI,
  STAGE_COMPLETED,
  STAGE_TRIAGE,
  SUMMARY_STAGE_DISCOVERY,
  SUMMARY_STAGE_PLAN_REVIEW,
  SUMMARY_STAGE_PLAN_APPROVAL,
  SUMMARY_STAGE_IMPLEMENTATION,
  SUMMARY_STAGE_QUALITY_GATES,
  SUMMARY_STAGE_AI_REVIEW,
  SUMMARY_STAGE_COMMIT_PR,
  SUMMARY_STAGE_AWAIT_CI,
  SUMMARY_STATUS_PENDING,
  SUMMARY_STATUS_IN_PROGRESS,
  SUMMARY_STATUS_COMPLETED,
  SUMMARY_STATUS_FAILED,
  SUMMARY_STATUS_NOT_RECORDED,
  DURATION_NOT_RECORDED,
  EVIDENCE_NOT_RECORDED,
  GATE_VERDICT_NOT_RECORDED,
  STATUS_PASSED,
  STATUS_FAILED,
  GateResultReport,
  GateReportNotRun,
  resolveGateRound,
  normaliseGateTests,
  splitSmokeChecks,
  consumedHumanWaitMs,
  deriveStageDuration,
  formatGateReportedDuration,
  formatStageDuration,
  measureStageWindowMs,
  resolveStageRound,
  resolveStageDispatch,
  collectPlanRevisions,
  SMOKE_PROTOCOL_NOT_REPORTED,
  parseQualityGateTargets,
  formatActNotRunReason,
  isHumanWaitStage,
  WorktreeCreationError,
  PreFlightHaltError,
  HALT_TYPE_MISSING_PLAN_DIR,
  formatGateReportSaveFaultNote,
  formatTransitionRecoveryCommands,
  PlanBaselineSnapshot,
  isInterviewSpecAnswered,
  ValidationError
} from '../domain';
import {
  StateRepository,
  WorktreeManagerPort,
  PlanGeneratorPort,
  GateReportRepositoryPort,
  CommandExecutorPort,
  SourceFileReaderPort,
  SummaryNotRunEntry,
  SummarySmokeCheck
} from '../ports';
import { InferBaseBranchUseCase } from './infer-base-branch';
import { certifyReviewExit } from './certify-review-exit';
import { assertGateTargetContract as enforceGateTargetContract } from './gate-target-contract';
import { assertPlanBaselineContract as enforcePlanBaselineContract } from './plan-baseline-contract';
import {
  assertApprovedPlanUnchanged as enforceApprovedPlanUnchanged,
  markPlanApproved,
  readApprovedPlanContent,
  resolvePlanDigest
} from './plan-digest-contract';
import { assertSmokeProtocolContract as enforceSmokeProtocolContract } from './smoke-protocol-contract';
import {
  assertPlanTestRegisterContract as enforcePlanTestRegisterContract,
  resolveTestRegisterBaseRef
} from './plan-test-register-contract';
import { assertPlanEvidenceContract as enforcePlanEvidenceContract } from './plan-evidence-contract';
import { summaryTokenFields } from './summary-token-fields';

/** A mutable holder for the pre-state evidence measured in this transition. */
interface BaselineSink {
  measured: PlanBaselineSnapshot | null;
}

function createBaselineSink(): BaselineSink {
  return { measured: null };
}

export interface TransitionParams {
  readonly targetStage: string | StageName;
  readonly metadata?: Record<string, unknown>;
  readonly mode?: ExecutionMode;
  readonly issue?: number | string | null;
  readonly dryRun?: boolean;
  readonly noWorktree?: boolean;
  readonly baseBranch?: string | null;
  readonly workspaceDir?: string;
  readonly title?: string | null;
  /** Explicit opt-out of the INTERVIEW gate when leaving INTERVIEW (issue #610). */
  readonly skipInterview?: boolean;
}

export class TransitionStageUseCase {
  private readonly stateRepo: StateRepository;
  private readonly worktreeManager?: WorktreeManagerPort;
  private readonly inferBaseBranchUseCase?: InferBaseBranchUseCase;
  private readonly planGenerator?: PlanGeneratorPort;
  /**
   * The gate evidence channel (issue #284). Optional so every existing call
   * site and test keeps working: without it, the gate row is honestly reported
   * as `NOT RECORDED` instead of inheriting a value nobody filed.
   */
  private readonly gateReportRepo?: GateReportRepositoryPort;
  /**
   * The command executor used to MEASURE a plan's declared baselines at
   * approval (issue #388). Optional so every 1–5 argument construction keeps
   * compiling; the CLI always wires it, so a real approval cannot skip
   * measurement.
   */
  private readonly commandExecutor?: CommandExecutorPort;
  /**
   * The Test Register's pinned-test reader (issue #432). Optional so every
   * existing 1–6 argument construction keeps compiling; the CLI wires it, so a
   * real approval resolves a pinned reference.
   */
  private readonly sourceFileReader?: SourceFileReaderPort;

  constructor(
    stateRepo: StateRepository,
    worktreeManager?: WorktreeManagerPort,
    inferBaseBranchUseCase?: InferBaseBranchUseCase,
    planGenerator?: PlanGeneratorPort,
    gateReportRepo?: GateReportRepositoryPort,
    commandExecutor?: CommandExecutorPort,
    sourceFileReader?: SourceFileReaderPort
  ) {
    this.stateRepo = stateRepo;
    this.worktreeManager = worktreeManager;
    this.inferBaseBranchUseCase = inferBaseBranchUseCase;
    this.planGenerator = planGenerator;
    this.gateReportRepo = gateReportRepo;
    this.commandExecutor = commandExecutor;
    this.sourceFileReader = sourceFileReader;
  }

  public async execute(params: TransitionParams): Promise<StateMachine> {
    const snapshot = await this.stateRepo.load();
    let sm: StateMachine;

    if (snapshot) {
      sm = StateMachine.fromSnapshot(snapshot);
      if (params.mode) sm.setMode(params.mode);
      if (params.issue !== undefined && params.issue !== null && params.issue !== '') {
        sm.setIssue(params.issue);
      }
      if (params.baseBranch !== undefined && params.baseBranch !== null && params.baseBranch.trim() !== '') {
        sm.setBaseBranch(params.baseBranch);
      }
    } else {
      sm = StateMachine.createInitial({
        mode: params.mode || MODE_STANDARD,
        issue: params.issue,
        baseBranch: params.baseBranch
      });
    }

    const targetStageStr =
      typeof params.targetStage === 'string'
        ? params.targetStage.toUpperCase()
        : params.targetStage;

    if (targetStageStr === STAGE_PLAN && !sm.planDir) {
      throw new PreFlightHaltError(
        'Cannot transition to PLAN stage without an active plan directory. Use `codeloop plan` or `codeloop <issue>` to initialize the planning phase.',
        HALT_TYPE_MISSING_PLAN_DIR
      );
    }

    const prevStage = sm.currentStage;
    // Issue #541: capture "already implemented" BEFORE `sm.transition` below
    // pushes THIS transition's own history row. Read after the transition, an
    // `APPROVAL -> IMPLEMENT` hop would make a legacy digest-only checkpoint
    // look implemented (a false migration refusal, disagreeing with
    // `codeloop implement`), and an `IMPLEMENT -> PLAN -> APPROVAL` hop would
    // look unimplemented (the migration refusal would be unreachable and the
    // post-state tree would be re-measured). Mirrors
    // `start-implementation.ts`'s own before-the-transition capture.
    const implementedBefore = sm.implementedSinceApproval;
    // Issue #284 (AC5): ONE wait measurement, taken by the ONLY code that banks
    // wait. `resumeFromGate()` is already a no-op when there is no pause, so it
    // is called unconditionally — the two pause shapes (gate name + timestamp,
    // timestamp alone) converge here instead of diverging between call sites.
    // What this transition consumed is `after - before`, never the cumulative
    // total: subtracting the whole run's bank from one stage's window is what
    // printed a minutes-long implementation as `0s`.
    const waitBefore = sm.totalHumanWaitMs;
    sm.resumeFromGate();
    const humanWaitMs = consumedHumanWaitMs(waitBefore, sm.totalHumanWaitMs);

    // Issue #284 (D1): ingest the gate's filed evidence BEFORE the transition,
    // so the entry this transition writes carries the verdict, the test count
    // and the measured duration. One source: the checkpoint metadata and the
    // summary cannot disagree, and a gate with nothing filed says `not
    // recorded` rather than inheriting `PENDING` or a previous PASSED.
    const activeIssue = sm.issue || params.issue || null;
    let gateEvidence: GateResultReport | null = null;
    /** AC-16: the normalised `PASSED (<n> passed)` cell, when a report was ingested. */
    let gateTestsStatus: string | null = null;
    /**
     * Issue #410: the round this transition CERTIFIES, when it is the certifying
     * exit. Only set for `QUALITY_GATE -> REVIEW` — a non-certifying exit must not
     * get a save-fault note that advises `transition REVIEW`.
     */
    let certifiedGateRound: number | null = null;
    /** AC-17: commands only — smoke-check labels are partitioned out at ingest. */
    let gateCommands: readonly string[] = [];
    let gateSmokeChecks: readonly SummarySmokeCheck[] = [];
    let gateNotRun: readonly SummaryNotRunEntry[] = [];
    let transitionMetadata: Record<string, unknown> = { ...(params.metadata || {}) };
    if (prevStage === STAGE_QUALITY_GATE && targetStageStr !== STAGE_QUALITY_GATE) {
      const gateRound = resolveGateRound(sm.history);
      if (targetStageStr === STAGE_REVIEW) {
        // Issue #455 (AC3): the WHOLE certifying contract lives in ONE shared
        // chokepoint, so `codeloop review` — which performs the same hop
        // internally — cannot bypass a guard that was added here. The call runs
        // BEFORE `sm.transition`, the worktree provisioning, the save and the
        // summary writer: a refusal leaves nothing written.
        certifiedGateRound = gateRound;
        const certified = certifyReviewExit({
          stateMachine: sm,
          gateReportRepo: this.gateReportRepo,
          planGenerator: this.planGenerator,
          planPath: this.resolveCurrentPlan(sm, params)?.planPath ?? sm.approvedPlanPath ?? null,
          planDir: sm.planDir ?? null,
          issue: activeIssue,
          workspaceDir: params.workspaceDir || process.cwd(),
          dryRun: params.dryRun
        });
        if (certified) {
          gateEvidence = certified.report;
          gateTestsStatus = certified.testsStatus;
          gateCommands = certified.commands;
          gateSmokeChecks = certified.smokeChecks;
          gateNotRun = this.resolveNotRunReasons(certified.report.notRun, sm, params);
          transitionMetadata = {
            ...transitionMetadata,
            ...certified.metadata,
            ...(gateNotRun.length > 0 ? { gateNotRun } : {})
          };
        } else {
          // dry-run refusal: the honest shape, already warned by the chokepoint.
          transitionMetadata = {
            ...transitionMetadata,
            gateVerdict: GATE_VERDICT_NOT_RECORDED
          };
        }
      } else {
        // Non-certifying exits (-> IMPLEMENT / -> PLAN / -> TRIAGE) keep the
        // honest `NOT RECORDED` record: refusing them would block a legitimate
        // "the gates failed, go fix it" transition.
        const filed = this.gateReportRepo ? this.gateReportRepo.load(activeIssue) : null;
        const usable = filed !== null && filed.gateRound === gateRound;

        if (usable) {
          gateEvidence = filed;

          // Issue #325 (AC-16, absorbed): `testsPassed` is UNIQUE tests. The #311
          // gate ran an 86-test targeted subset and then `npm test` (1867, which
          // already included those 86) and filed the sum: 1953. Normalise once,
          // here, and warn when the report's own arithmetic was rewritten.
          const normalisedTests = normaliseGateTests(filed);
          if (normalisedTests.rewritten) {
            console.warn(
              `[codeloop] Warning: the gate's test total was normalised from "${filed.testsStatus}" to "${normalisedTests.testsStatus}" — \`testsPassed\` counts UNIQUE tests, and a targeted subset is already inside the full suite.`
            );
          } else if (normalisedTests.suspectDoubleCount) {
            // No per-command counts: the total cannot be checked, only challenged.
            console.warn(
              '[codeloop] Warning: `executedCommands` names a command that contains another. `testsPassed` counts UNIQUE tests, so a targeted subset must not be added to the full suite that already ran it.'
            );
          }
          gateTestsStatus = normalisedTests.testsStatus;

          // Issue #325 (AC-17, absorbed): `executedCommands` holds COMMANDS only.
          // A legacy block that mixed smoke-check labels into it is partitioned
          // here so the command count matches the plan's target count.
          const partitioned = splitSmokeChecks(filed.executedCommands);
          gateCommands = partitioned.commands;
          gateSmokeChecks =
            filed.smokeChecks.length > 0 ? filed.smokeChecks : partitioned.smokeChecks;
          gateNotRun = this.resolveNotRunReasons(filed.notRun, sm, params);

          transitionMetadata = {
            ...transitionMetadata,
            gateVerdict: filed.verdict,
            gateTests: gateTestsStatus,
            // Issue #315 (AC-15): the gate's self-timer travels under its own
            // name. `stageDurationMs` means "this stage measured itself", and the
            // gate is a DIFFERENT stage from the one being entered.
            ...(filed.durationMs !== null ? { gateReportedDurationMs: filed.durationMs } : {}),
            gateExecutedCommands: gateCommands,
            ...(gateSmokeChecks.length > 0 ? { gateSmokeChecks } : {}),
            // Issue #444: a non-certifying exit with usable evidence is equally
            // honest about the protocol the report declared.
            ...(filed.smokeProtocol !== null ? { smokeProtocol: filed.smokeProtocol } : {}),
            ...(gateNotRun.length > 0 ? { gateNotRun } : {})
          };
        } else {
          transitionMetadata = {
            ...transitionMetadata,
            gateVerdict: GATE_VERDICT_NOT_RECORDED
          };
          // Issue #327 (AC-7): advice must be executable from the state that
          // prints it. After this non-certifying exit the checkpoint sits at the
          // TARGET, and `gate-report` refuses anywhere but QUALITY_GATE — so the
          // hint names the legal walk BACK to the gate instead.
          //
          // Issue #315 (AC-10, Defect N1): `-> PLAN` is the "fix the plan and
          // re-approve it" recovery. Warning it to walk back into the gate it
          // just abandoned contradicts the action the operator took, so that exit
          // names the re-plan sequence and nothing else. `-> IMPLEMENT` /
          // `-> TRIAGE` keep the walk-back (they genuinely are "go fix it" exits
          // that will need evidence next round).
          if (targetStageStr === STAGE_PLAN) {
            const rePlan = formatTransitionRecoveryCommands(
              STAGE_PLAN,
              STAGE_IMPLEMENT,
              activeIssue,
              sm.mode
            );
            console.warn(
              '[codeloop] Note: this exit records no gate evidence — the plan is being re-worked.' +
                (rePlan === null || rePlan === '' ? '' : ` Continue with: ${rePlan}.`)
            );
          } else {
            const walkBack = formatTransitionRecoveryCommands(
              targetStageStr,
              STAGE_QUALITY_GATE,
              activeIssue,
              sm.mode
            );
            console.warn(
              '[codeloop] Warning: no gate evidence was filed for this round; the summary will say "not recorded".' +
                (walkBack === null
                  ? ''
                  : ` To file it, return to the gate: ${walkBack}, then run \`codeloop gate-report --issue <n> --report-file <path>\`.`)
            );
          }
        }
      }
    }

    // #226: legality FIRST. `transition()` is the single thrower of
    // `InvalidTransitionError` (`state-machine.ts:332`), and it now runs before
    // every guardrail below, so a rejected target can no longer have created a
    // worktree and a branch on disk. Nothing is persisted until the save below, so
    // the on-disk checkpoint is byte-identical on the failure path either way.
    // Issue #610: INTERVIEW -> PLAN requires an answered spec.md or an explicit
    // --skip-interview. A raw transition must never bypass the human gate.
    if (prevStage === STAGE_INTERVIEW && targetStageStr === STAGE_PLAN) {
      if (params.skipInterview === true) {
        transitionMetadata = { ...transitionMetadata, interview: 'skipped' };
      } else {
        const workspaceDir = params.workspaceDir || process.cwd();
        const resolvedSpec =
          this.planGenerator && typeof this.planGenerator.resolveSpecPath === 'function'
            ? this.planGenerator.resolveSpecPath({
                projectRoot: workspaceDir,
                issue: sm.issue || params.issue,
                planPath: sm.planPath,
                planDir: sm.planDir
              })
            : null;
        let specContent: string | null = null;
        if (resolvedSpec && this.planGenerator) {
          try {
            specContent = this.planGenerator.readPlanDocument(resolvedSpec.path);
          } catch {
            specContent = null;
          }
        }
        if (!isInterviewSpecAnswered(specContent)) {
          const interviewIssue = sm.issue || params.issue || null;
          const issuePart = interviewIssue ? ` --issue ${String(interviewIssue)}` : '';
          throw new ValidationError(
            'interview',
            resolvedSpec?.path ?? null,
            `Cannot advance from INTERVIEW to PLAN before spec.md is answered. Run \`codeloop interview${issuePart} --answers-file <path>\` (or pass \`--skip-interview\`).`
          );
        }
      }
    }

    sm.transition(params.targetStage, transitionMetadata);

    // Issue #575: record the AWAIT_CI entry decision on the exit transition.
    if (
      targetStageStr === STAGE_TRIAGE &&
      (prevStage === STAGE_AWAIT_CI || (prevStage === STAGE_COMPLETED && sm.ciWatch !== null))
    ) {
      const keys = [...new Set(sm.triageEvidence.map((evidence) => evidence.key))];
      sm.setTriageEntry(
        new TriageEntry({
          decision: 'accepted',
          evidenceKeys: keys,
          recordedAt: new Date().toISOString()
        })
      );
    }
    if (targetStageStr === STAGE_COMPLETED && prevStage === STAGE_AWAIT_CI) {
      const keys = [...new Set(sm.triageEvidence.map((evidence) => evidence.key))];
      sm.setTriageEntry(
        new TriageEntry({
          decision: 'declined',
          evidenceKeys: keys,
          recordedAt: new Date().toISOString()
        })
      );
    }

    // Issue #348 (guard order fixed by #369): the target contract runs AFTER
    // `sm.transition`, so an ILLEGAL hop still raises `InvalidTransitionError`
    // — the class an operator uses to tell "wrong stage" from "wrong plan".
    // Nothing is persisted and nothing is provisioned on either refusal.
    if (targetStageStr === STAGE_APPROVAL) {
      const baselineSink = createBaselineSink();
      this.assertGateTargetContract(sm, params, { freshApproval: true });
      // Issues #388: a protocol that dies at seed can never be approved, and a
      // declared baseline must be measured before it becomes normative.
      this.assertSmokeProtocolContract(sm, params, { freshApproval: true });
      await this.assertPlanBaselineContract(
        sm,
        params,
        { freshApproval: true },
        implementedBefore,
        baselineSink
      );
      // Issue #432: a Test Register literal the pinned test contradicts and an
      // AC/checklist target on a path the commit can never contain are both
      // refused HERE, before the digest records the plan as normative.
      this.assertPlanTestRegisterContract(sm, params, { freshApproval: true });
      this.assertPlanEvidenceContract(sm, params, { freshApproval: true });
      // Issue #421: the approval gate is where a plan becomes normative. Freeze
      // its identity in the SAME step that measured it, so a plan edited before
      // `codeloop implement` is compared against the bytes the operator saw.
      // A refused contract throws before this line, so a refused approval binds
      // no bytes. `--dry-run` records nothing.
      //
      // Issue #541: the pre-state baseline evidence rides the same call, so a
      // later re-approval compares against what THIS gate measured.
      if (!params.dryRun) {
        this.recordApprovedPlanDigest(sm, params, { freshApproval: true }, baselineSink.measured);
      }
    }

    // Issue #408 (D1): the consume-on-ingest clear is NOT here. It used to run
    // at this point — before the digest guard and before worktree provisioning —
    // so a REFUSED certification deleted the very report the operator still
    // needed. It now runs on the committed path only, immediately AFTER a
    // successful checkpoint save (issue #410; see the `!params.dryRun` block
    // below).

    // Issue #298: the approved plan is frozen for the whole IMPLEMENT ->
    // QUALITY_GATE -> REVIEW loop. Entering IMPLEMENT from a fresh approval
    // records the digest; entering from a retry/self-correction preserves it.
    if (targetStageStr === STAGE_IMPLEMENT) {
      const baselineSink = createBaselineSink();
      const fromFreshApproval =
        prevStage === STAGE_PLAN || prevStage === STAGE_APPROVAL || prevStage === STAGE_COMPLETED;
      // Issue #421: a checkpoint parked at APPROVAL with a recorded digest is
      // the operator's certification. The plan about to run must still BE those
      // bytes; the guard runs before the contracts (so the digest diagnostic
      // wins) and before the record below (so the edited bytes are never
      // re-blessed).
      const approvedAtGate = prevStage === STAGE_APPROVAL && Boolean(sm.approvedPlanDigest);
      // Issue #348 (AC1): a fresh approval may carry a plan approved by an
      // older build. Refuse before the digest is recorded — a retry/self-
      // correction (`QUALITY_GATE -> IMPLEMENT`) is deliberately exempt (R5).
      //
      // Issue #369: the guard runs under `--dry-run` too (it WARNS instead of
      // throwing), so a preview can never report a transition the real run
      // refuses. Digest recording stays under `!params.dryRun`.
      if (fromFreshApproval) {
        if (approvedAtGate) {
          this.assertApprovedPlanMatchesApproval(sm, params);
        }
        this.assertGateTargetContract(sm, params, { freshApproval: true });
        this.assertSmokeProtocolContract(sm, params, { freshApproval: true });
        await this.assertPlanBaselineContract(
          sm,
          params,
          { freshApproval: true },
          implementedBefore,
          baselineSink
        );
        this.assertPlanTestRegisterContract(sm, params, { freshApproval: true });
        this.assertPlanEvidenceContract(sm, params, { freshApproval: true });
      }
      if (
        !params.dryRun &&
        !approvedAtGate &&
        (fromFreshApproval || !sm.approvedPlanDigest)
      ) {
        this.recordApprovedPlanDigest(
          sm,
          params,
          { freshApproval: fromFreshApproval },
          baselineSink.measured
        );
      }
    }

    // Issue #455 (AC3): the certifying guards (evidence, digest, coverage,
    // tests, deviations) now run in ONE shared chokepoint — `certifyReviewExit`
    // — called before `sm.transition` above. There is deliberately no second
    // copy here: a guard added to the review entry point cannot be forgotten on
    // this one, or vice versa.

    // Issue #283: DISCOVERY is where the RCA report is written, so the stage
    // that opens it must ALSO create the canonical plan directory.
    //
    // Issue #301 (P10): the scaffold runs AFTER the checkpoint save below. A
    // REFUSED save therefore scaffolds nothing — the tree stays byte-identical
    // and the command exits non-zero, instead of writing artifacts for a
    // transition that never happened.

    if (targetStageStr === STAGE_APPROVAL || targetStageStr === STAGE_COMMIT) {
      sm.pauseAtGate(targetStageStr);
    }

    // Guardrail: auto-provision worktree on entering IMPLEMENT stage.
    // Only reachable once the transition is known to be legal.
    if (targetStageStr === STAGE_IMPLEMENT) {
      // `dryRun` is part of `skipWorktree`, not just `noWorktree`: the save below
      // is gated on `!params.dryRun`, so provisioning here would leave a real
      // `.worktrees/<id>` + branch on disk paired with NO checkpoint referencing it —
      // an orphan the operator had to prune by hand (#226).
      const skipWorktree =
        params.noWorktree === true || params.metadata?.noWorktree === true || params.dryRun === true;

      if (!skipWorktree) {
        // Auto-provision worktree if not yet registered in state
        if (!sm.worktree && this.worktreeManager) {
          const workspace = params.workspaceDir || process.cwd();
          const activeIssue = params.issue || sm.issue;
          const taskId = activeIssue || 'adhoc';

          let baseBranch = params.baseBranch || sm.baseBranch || undefined;
          let branchPrefix: string | undefined = undefined;

          if (this.inferBaseBranchUseCase) {
            try {
              const inference = await this.inferBaseBranchUseCase.execute({
                issueNumber: activeIssue,
                title: params.title,
                explicitBaseBranch: baseBranch,
                workspaceDir: workspace
              });
              baseBranch = inference.baseBranch;
              branchPrefix = inference.taskBranchPrefix;
            } catch {
              // Non-fatal inference fallback
            }
          }

          try {
            const descriptor = await this.worktreeManager.createWorktree({
              taskId,
              baseBranch,
              branchPrefix,
              title: params.title,
              workspaceDir: workspace
            });
            sm.setWorktree(descriptor);
            if (baseBranch) {
              sm.setBaseBranch(baseBranch);
            }
          } catch (err: unknown) {
            const errMsg = err instanceof Error ? err.message : String(err);
            throw new WorktreeCreationError(
              'createWorktree',
              `Failed to auto-provision worktree for IMPLEMENT transition: ${errMsg}`
            );
          }
        }

        // Hard invariant: cannot enter IMPLEMENT without active worktree descriptor
        if (!sm.worktree) {
          throw new WorktreeCreationError(
            'transitionStage',
            'Cannot transition to IMPLEMENT stage without an active worktree descriptor. An isolated worktree must be provisioned (pass --no-worktree to bypass).'
          );
        }
      }
    }

    if (!params.dryRun) {
      // Issue #284: entering the gate invalidates any stale report BEFORE the
      // save, so a re-run that files nothing cannot inherit the previous PASSED.
      // UNCHANGED by #410: this site discards STALE evidence (a round that can no
      // longer match), never live evidence, so it may stay ahead of the save.
      if (targetStageStr === STAGE_QUALITY_GATE && prevStage !== STAGE_QUALITY_GATE) {
        this.gateReportRepo?.clear(activeIssue);
      }

      // Issue #410 (D1-save): the commit comes FIRST. #408 moved the
      // consume-on-ingest clear onto the committed path but left it before this
      // save, so a save that threw deleted the very block the operator still needed
      // — the checkpoint stayed at QUALITY_GATE and the evidence was gone. A report
      // left behind by a SUCCESSFUL save is inert: filing is legal only at
      // QUALITY_GATE, ingest only runs on a QUALITY_GATE exit, and re-entering the
      // gate clears stale evidence before its own save.
      //
      // Reachability audit (do not "simplify" this order): on the transition
      // table, `ALLOWED_TRANSITIONS[QUALITY_GATE]` is
      // `[REVIEW, IMPLEMENT, PLAN, TRIAGE]`; `assertGateTargetContract`,
      // `assertSmokeProtocolContract` and `assertPlanBaselineContract` run only
      // for the APPROVAL target and for IMPLEMENT from a fresh approval, so a
      // QUALITY_GATE exit cannot reach them. The two reachable post-ingest
      // refusals are the digest guard and worktree provisioning; keeping the
      // clear AFTER every guard and after the save makes preservation structural
      // rather than special-cased.
      try {
        await this.stateRepo.save(sm.toSnapshot());
      } catch (err: unknown) {
        if (certifiedGateRound !== null) {
          console.warn(
            `[codeloop] Note: ${formatGateReportSaveFaultNote(activeIssue, certifiedGateRound)}`
          );
        }
        // Rethrown UNCHANGED: the error type, the message and the CLI's rendering
        // are part of the contract other tests assert.
        throw err;
      }

      // Issue #408 (D1) / #410: leaving the gate CONSUMES the round's report, now
      // AFTER the checkpoint commit. One filed report still certifies exactly one
      // gate round (#284/#311); a failed commit certifies nothing and consumes
      // nothing.
      if (prevStage === STAGE_QUALITY_GATE && targetStageStr !== STAGE_QUALITY_GATE) {
        this.gateReportRepo?.clear(activeIssue);
      }

      // Issue #283: DISCOVERY is where the RCA report is written, so the stage
      // that opens it must ALSO create the canonical plan directory. Otherwise
      // the discovery subagent invents its own slug and a later `codeloop plan`
      // scaffolds a second directory for the same issue.
      //
      // Only when an issue is known (an ad-hoc run has no artifact to attribute).
      // The type is forced to `discovery`: this stage's deliverable is the RCA,
      // and a bare `--issue` invocation has no GitHub gateway to read the issue
      // labels from.
      //
      // Issue #301 (P10): this runs AFTER the save above — a refused save means
      // nothing is scaffolded, so the tree stays byte-identical.
      if (targetStageStr === STAGE_DISCOVERY && this.planGenerator) {
        const scaffoldWorkspace = params.workspaceDir || process.cwd();
        const scaffoldIssue = params.issue || sm.issue;
        if (scaffoldIssue) {
          try {
            const scaffold = this.planGenerator.scaffoldPlanDirectory({
              projectRoot: scaffoldWorkspace,
              issue: scaffoldIssue,
              type: 'discovery',
              title: params.title || 'Task Plan',
              planDir: sm.planDir
            });
            if (scaffold?.planDir && sm.planDir !== scaffold.planDir) {
              sm.setPlanDir(scaffold.planDir);
              // Second save records the adopted directory. Best effort: the
              // artifact already exists and the next run adopts it via
              // findPlanDirectory.
              await this.stateRepo.save(sm.toSnapshot());
            }
          } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            console.warn(`[codeloop] Warning: the plan directory could not be scaffolded: ${msg}`);
          }
        }
      }

      if (this.planGenerator) {
        const workspace = params.workspaceDir || process.cwd();
        const activeIssue = sm.issue || params.issue;
        const resolvedPlan = this.planGenerator.resolvePlanFile({
          projectRoot: workspace,
          issue: activeIssue,
          planDir: sm.planDir
        });
        if (resolvedPlan && resolvedPlan.summaryPath) {
          const tokenFields = summaryTokenFields(sm);
          const stageMap: Record<string, string> = {
            [STAGE_DISCOVERY]: SUMMARY_STAGE_DISCOVERY,
            [STAGE_PLAN]: SUMMARY_STAGE_PLAN_REVIEW,
            // Issue #376 (AC15): APPROVAL has its OWN row. Mapping it onto
            // `Plan Review` meant the gate that actually paused the run had no
            // row, so its consumed wait vanished from the table.
            [STAGE_APPROVAL]: SUMMARY_STAGE_PLAN_APPROVAL,
            [STAGE_IMPLEMENT]: SUMMARY_STAGE_IMPLEMENTATION,
            [STAGE_QUALITY_GATE]: SUMMARY_STAGE_QUALITY_GATES,
            [STAGE_REVIEW]: SUMMARY_STAGE_AI_REVIEW,
            [STAGE_COMMIT]: SUMMARY_STAGE_COMMIT_PR,
            [STAGE_AWAIT_CI]: SUMMARY_STAGE_AWAIT_CI,
            [STAGE_COMPLETED]: SUMMARY_STAGE_COMMIT_PR
          };

          // Issue #284 (AC5): the duration of the stage that ENDED.
          //
          // A stage that measured itself records the measurement on the entry
          // this transition just wrote (`stageDurationMs` always describes the
          // stage that ended). The history window is only the fallback, and it
          // is subtracted by the wait THIS transition consumed — never by the
          // cumulative `totalHumanWaitMs`.
          //
          // Issue #315 (AC-15): the GATE's own timer is NOT a stage
          // self-measurement — it is `gateReportedDurationMs`, because the gate
          // ran out of process and the stage the transition enters is a
          // different one. It is rendered by name (AC-18), never as a plain
          // `stageDurationMs`.
          //
          // A human-wait gate row has no work of its own. Without a
          // self-measurement it writes NO duration (`undefined`), which leaves
          // the work stage's cell in place instead of printing the human idle
          // time as stage work.
          const exitedStage = prevStage;
          const writtenMetadata = sm.history[sm.history.length - 1]?.metadata ?? {};
          const selfMeasuredMs =
            typeof writtenMetadata.stageDurationMs === 'number'
              ? writtenMetadata.stageDurationMs
              : undefined;
          const gateReportedMs =
            typeof writtenMetadata.gateReportedDurationMs === 'number'
              ? writtenMetadata.gateReportedDurationMs
              : undefined;
          const prevDurationStr: string | undefined =
            isHumanWaitStage(exitedStage) && selfMeasuredMs === undefined
              ? undefined
              : deriveStageDuration(sm.history, exitedStage, {
                  stageDurationMs: selfMeasuredMs,
                  humanWaitMs
                });

          const prevMappedStage = stageMap[prevStage];
          const mappedStage = stageMap[targetStageStr];
          // Issue #376 (AC14): the round each row belongs to. `0` means the
          // stage was never entered, which the writer treats as the unlabelled
          // row — no fabricated `(round 0)` can appear.
          const prevRound = resolveStageRound(sm.history, exitedStage);
          const targetRound = resolveStageRound(sm.history, targetStageStr);

          // Issue #525 (#490): a PLAN/IMPLEMENT row exists only for a round
          // that actually DISPATCHED. `transition PLAN` and `implement` can
          // re-enter a stage without instructing a subagent, and the entry
          // itself is not evidence of work.
          const exitRequiresDispatch =
            exitedStage === STAGE_PLAN || exitedStage === STAGE_IMPLEMENT;
          const exitDispatch = exitRequiresDispatch
            ? resolveStageDispatch(sm.history, exitedStage, prevRound)
            : null;
          const exitRowAllowed = !exitRequiresDispatch || exitDispatch !== null;

          // 1. Mark preceding stage as COMPLETED if transitioning forward
          if (prevMappedStage && exitRowAllowed && prevMappedStage !== mappedStage) {
            if (exitedStage === STAGE_QUALITY_GATE) {
              // Issue #284 (AC1/AC2): the gate row reports the gate that
              // actually ran — verdict, build system, test count and measured
              // duration — from the metadata this transition just wrote, so the
              // checkpoint and the summary cannot disagree. With no filed
              // evidence the row says `NOT RECORDED`, never `PENDING`.
              const writtenVerdict =
                typeof writtenMetadata.gateVerdict === 'string'
                  ? writtenMetadata.gateVerdict
                  : GATE_VERDICT_NOT_RECORDED;
              const gateRowStatus =
                writtenVerdict === STATUS_PASSED
                  ? SUMMARY_STATUS_COMPLETED
                  : writtenVerdict === STATUS_FAILED
                    ? SUMMARY_STATUS_FAILED
                    : SUMMARY_STATUS_NOT_RECORDED;

              // Issue #376 (AC16): the Duration column is the WALL clock (it
              // must be summable); the gate's own timer renders as a named note
              // carrying both clocks. Issuing #315's transparency through one
              // cell is what made the column impossible to reconcile.
              const gateWallMs = measureStageWindowMs(sm.history, STAGE_QUALITY_GATE);
              // A gate that filed a report ran, even when the checkpoint has no
              // QUALITY_GATE entry yet: the gate ROUND is clamped to 1 exactly
              // like `resolveGateRound`, so no `(round 0)` can appear.
              const gateRowRound = Math.max(1, prevRound);

              this.planGenerator.updateSummaryLog(resolvedPlan.summaryPath, {
                stage: prevMappedStage,
                status: gateRowStatus,
                duration:
                  gateWallMs !== null ? formatStageDuration(gateWallMs) : DURATION_NOT_RECORDED,
                round: gateRowRound,
                gateSelfReport:
                  gateReportedMs !== undefined
                    ? {
                        round: gateRowRound,
                        text: formatGateReportedDuration(gateReportedMs, gateWallMs)
                      }
                    : undefined,
                buildStatus: gateEvidence ? gateEvidence.buildStatus : EVIDENCE_NOT_RECORDED,
                testsStatus: gateTestsStatus ?? EVIDENCE_NOT_RECORDED,
                // #338: a NOT RECORDED round names no ecosystem, no command and
                // no reason from an earlier round. Absent evidence is passed as
                // the CLEARING value, not omitted — omission left the previous
                // round's lines in place under an honest "not recorded" pair.
                buildSystem: gateEvidence ? gateEvidence.buildSystem : null,
                executedCommands: gateCommands,
                smokeChecks: gateSmokeChecks,
                smokeProtocol: gateEvidence
                  ? (gateEvidence.smokeProtocol ?? SMOKE_PROTOCOL_NOT_REPORTED)
                  : null,
                notRun: gateNotRun,
                ...tokenFields
              });
            } else {
              // Issue #376 (AC15): the APPROVAL row carries only the wait THIS
              // transition consumed — never the cumulative `totalHumanWaitMs`,
              // which is a running bank across the whole run.
              const approvalDuration: string | undefined =
                exitedStage === STAGE_APPROVAL
                  ? humanWaitMs > 0
                    ? formatStageDuration(humanWaitMs)
                    : DURATION_NOT_RECORDED
                  : prevDurationStr;
              this.planGenerator.updateSummaryLog(resolvedPlan.summaryPath, {
                stage: prevMappedStage,
                status: SUMMARY_STATUS_COMPLETED,
                round: prevRound,
                ...(exitDispatch
                  ? { subagent: exitDispatch.role, model: exitDispatch.model }
                  : {}),
                ...(approvalDuration !== undefined ? { duration: approvalDuration } : {}),
                ...tokenFields
              });
            }
          } else if (prevMappedStage && exitRowAllowed && prevDurationStr !== undefined) {
            this.planGenerator.updateSummaryLog(resolvedPlan.summaryPath, {
              stage: prevMappedStage,
              duration: prevDurationStr,
              round: prevRound,
              ...(exitDispatch
                ? { subagent: exitDispatch.role, model: exitDispatch.model }
                : {}),
              ...tokenFields
            });
          }

          // 2. Update current target stage. A PLAN/IMPLEMENT ENTRY never writes
          // a row (issue #525, #490): entry precedes dispatch, so any row here
          // would name a subagent that has not run and measure a transition.
          if (
            mappedStage &&
            targetStageStr !== STAGE_PLAN &&
            targetStageStr !== STAGE_IMPLEMENT
          ) {
            const statusMap: Record<string, string> = {
              [STAGE_APPROVAL]: SUMMARY_STATUS_PENDING,
              [STAGE_IMPLEMENT]: SUMMARY_STATUS_IN_PROGRESS,
              [STAGE_COMPLETED]: SUMMARY_STATUS_COMPLETED
            };
            this.planGenerator.updateSummaryLog(resolvedPlan.summaryPath, {
              stage: mappedStage,
              status: statusMap[targetStageStr] || SUMMARY_STATUS_IN_PROGRESS,
              round: targetRound,
              notes: (params.metadata?.note as string) || undefined,
              ...tokenFields
            });
          }

          // Issue #575: exit the AWAIT_CI row with the CI outcome, finalizing
          // when the transition lands at COMPLETED. A COMPLETED -> TRIAGE
          // re-entry with a watch also refreshes the row.
          if (
            (prevStage === STAGE_AWAIT_CI &&
              (targetStageStr === STAGE_COMPLETED || targetStageStr === STAGE_TRIAGE)) ||
            (prevStage === STAGE_COMPLETED &&
              targetStageStr === STAGE_TRIAGE &&
              sm.ciWatch !== null)
          ) {
            const watch = sm.ciWatch;
            const ciStatus =
              watch && (watch.status === 'failed' || watch.status === 'timed_out')
                ? SUMMARY_STATUS_FAILED
                : SUMMARY_STATUS_COMPLETED;
            this.planGenerator.updateSummaryLog(resolvedPlan.summaryPath, {
              stage: SUMMARY_STAGE_AWAIT_CI,
              status: ciStatus,
              ciStatus: watch ? watch.status : null,
              ...(targetStageStr === STAGE_COMPLETED ? { finalize: true } : {}),
              ...tokenFields
            });
          }

          // Issue #525 (#456): every revision entry reaches the summary, so an
          // `IMPLEMENT -> PLAN` revision can no longer record `0` and drop the
          // section entirely.
          if (sm.planRevisionCount > 0) {
            this.planGenerator.updateSummaryLog(resolvedPlan.summaryPath, {
              planRevisionCount: sm.planRevisionCount,
              planRevisions: collectPlanRevisions(sm.history),
              ...tokenFields
            });
          }

          // Issue #432 (AC1/AC7): the deviation record reaches the summary with
          // its acknowledgement state. Tri-state: absent records leave the
          // section untouched; an empty list removes it.
          this.planGenerator.updateSummaryLog(resolvedPlan.summaryPath, {
            planDeviations: sm.planDeviations,
            ...tokenFields
          });
        }
      }
    }

    return sm;
  }

  /**
   * Rewrites the `Not Run` reasons the TOOL can evidence (issue #325.4, AC-19).
   *
   * An agent's own explanation for omitting `act` is not evidence: the #311
   * gate claimed "no CI-workflow simulation in scope" while
   * `.github/workflows/` existed, and the real cause was precedence — approved
   * plan targets outrank `resolveActCommand`, and `act` was not installed. So
   * when the plan DOES declare verification targets, the `act` reason is the
   * tool's ("plan targets took precedence"). Every other entry, and every case
   * the tool cannot evidence, passes through untouched.
   */
  private resolveNotRunReasons(
    notRun: readonly GateReportNotRun[],
    sm: StateMachine,
    params: TransitionParams
  ): readonly SummaryNotRunEntry[] {
    if (!Array.isArray(notRun) || notRun.length === 0) {
      return [];
    }
    const mentionsAct = notRun.some((entry) => TransitionStageUseCase.isActEntry(entry));
    const planTargetCount = mentionsAct ? this.countPlanTargets(sm, params) : 0;
    return notRun.map((entry) =>
      planTargetCount > 0 && TransitionStageUseCase.isActEntry(entry)
        ? {
            id: entry.id,
            label: entry.label,
            reason: formatActNotRunReason({ planTargetCount, actSkip: 'plan-precedence' })
          }
        : { id: entry.id, label: entry.label, reason: entry.reason }
    );
  }

  /** The plan's declared verification target count, or 0 when unreadable. */
  private countPlanTargets(sm: StateMachine, params: TransitionParams): number {
    if (!this.planGenerator) {
      return 0;
    }
    const resolved = this.resolveCurrentPlan(sm, params);
    if (!resolved) {
      return 0;
    }
    try {
      return parseQualityGateTargets(this.planGenerator.readPlanDocument(resolved.planPath)).commands
        .length;
    } catch {
      // An unreadable plan is not a target list; keep the reporter's own text.
      return 0;
    }
  }

  /** True when a not-run entry names the `act` CI simulation. */
  private static isActEntry(entry: GateReportNotRun): boolean {
    return /^act\b/i.test(entry.id) || /^act\b/i.test(entry.label);
  }

  /**
   * Resolves the current plan document, or null when nothing is resolvable.
   *
   * Issue #421: a `freshApproval` resolution prefers `sm.planPath` / `sm.planDir`
   * and deliberately does NOT seed the resolver with `sm.approvedPlanPath`, so a
   * plan moved inside its directory cannot deadlock re-approval through a stale
   * recorded path. The default resolution keeps the pre-#421 behaviour.
   */
  private resolveCurrentPlan(
    sm: StateMachine,
    params: TransitionParams,
    resolvedOptions: { freshApproval?: boolean } = {}
  ): { planPath: string } | null {
    if (!this.planGenerator) return null;
    const workspace = params.workspaceDir || process.cwd();
    if (resolvedOptions.freshApproval) {
      const fresh = this.planGenerator.resolvePlanFile({
        projectRoot: workspace,
        issue: sm.issue || params.issue,
        planPath: sm.planPath ?? undefined,
        planDir: sm.planDir
      });
      if (fresh?.planPath) {
        return { planPath: fresh.planPath };
      }
      return sm.planPath ? { planPath: sm.planPath } : null;
    }
    const resolved = this.planGenerator.resolvePlanFile({
      projectRoot: workspace,
      issue: sm.issue || params.issue,
      planPath: sm.planPath ?? sm.approvedPlanPath ?? undefined,
      planDir: sm.planDir
    });
    if (resolved?.planPath) {
      return { planPath: resolved.planPath };
    }
    return sm.approvedPlanPath ? { planPath: sm.approvedPlanPath } : null;
  }

  private hashPlan(planPath: string): string | null {
    return resolvePlanDigest(this.planGenerator, planPath);
  }

  /**
   * Refuses an approved plan whose Quality Gate Targets cannot be executed as
   * written (issues #348, #369).
   *
   * Resolution stays here (this use case resolves plans from the checkpoint);
   * enforcement is the ONE shared `assertGateTargetContract`, so `codeloop
   * implement` and `transition APPROVAL` cannot drift.
   */
  private assertGateTargetContract(
    sm: StateMachine,
    params: TransitionParams,
    resolvedOptions: { freshApproval?: boolean } = {}
  ): void {
    const resolved = this.resolveCurrentPlan(sm, params, resolvedOptions);
    if (!resolved) return;
    enforceGateTargetContract({
      planGenerator: this.planGenerator,
      planPath: resolved.planPath,
      dryRun: params.dryRun
    });
  }

  /**
   * Refuses a plan whose frozen smoke protocol cannot be executed as written
   * (issue #388, Defect 2). Order matters: the protocol is validated BEFORE the
   * baseline commands run, so a protocol that dies at seed never hands the
   * implementer a script that cannot start.
   */
  private assertSmokeProtocolContract(
    sm: StateMachine,
    params: TransitionParams,
    resolvedOptions: { freshApproval?: boolean } = {}
  ): void {
    const resolved = this.resolveCurrentPlan(sm, params, resolvedOptions);
    if (!resolved) return;
    enforceSmokeProtocolContract({
      planGenerator: this.planGenerator,
      planPath: resolved.planPath,
      dryRun: params.dryRun
    });
  }

  /** Measures each declared baseline against the plan's own command (issue #388, Defect 1). */
  private async assertPlanBaselineContract(
    sm: StateMachine,
    params: TransitionParams,
    resolvedOptions: { freshApproval?: boolean } = {},
    implementedBefore: boolean,
    sink?: BaselineSink
  ): Promise<void> {
    const resolved = this.resolveCurrentPlan(sm, params, resolvedOptions);
    if (!resolved) return;
    await enforcePlanBaselineContract({
      planGenerator: this.planGenerator,
      planPath: resolved.planPath,
      workspaceDir: params.workspaceDir || process.cwd(),
      commandExecutor: this.commandExecutor,
      dryRun: params.dryRun,
      // Issue #541: a recorded snapshot decides re-approval; a legacy checkpoint
      // that already implemented is refused instead of re-measured.
      // `implementedBefore` is captured BEFORE `sm.transition`, so this
      // transition's own history row cannot invert the verdict.
      snapshot: sm.planBaselineSnapshot,
      priorApprovalWithoutSnapshot: sm.approvedPlanDigest !== null && implementedBefore,
      onMeasured: (snapshot) => {
        if (sink) sink.measured = snapshot;
      }
    });
  }

  /** The two APPROVAL contracts' shared plan resolution (issue #432). */
  private assertPlanTestRegisterContract(
    sm: StateMachine,
    params: TransitionParams,
    resolvedOptions: { freshApproval?: boolean } = {}
  ): void {
    const resolved = this.resolveCurrentPlan(sm, params, resolvedOptions);
    if (!resolved) return;
    enforcePlanTestRegisterContract({
      planGenerator: this.planGenerator,
      sourceFileReader: this.sourceFileReader,
      planPath: resolved.planPath,
      workspaceDir: params.workspaceDir || process.cwd(),
      // Issue #489: identical candidate order to `codeloop implement`, so the
      // two entry points cannot drift into different verdicts.
      baseRef: resolveTestRegisterBaseRef([
        params.baseBranch,
        sm.baseBranch,
        sm.worktree ? sm.worktree.baseBranch : null
      ]),
      dryRun: params.dryRun
    });
  }

  private assertPlanEvidenceContract(
    sm: StateMachine,
    params: TransitionParams,
    resolvedOptions: { freshApproval?: boolean } = {}
  ): void {
    const resolved = this.resolveCurrentPlan(sm, params, resolvedOptions);
    if (!resolved) return;
    enforcePlanEvidenceContract({
      planGenerator: this.planGenerator,
      planPath: resolved.planPath,
      workspaceDir: params.workspaceDir || process.cwd(),
      dryRun: params.dryRun
    });
  }

  /**
   * Issue #421: `APPROVAL -> IMPLEMENT` must run under the certification the
   * operator gave. A plan edited after the gate is refused with both digests and
   * the plan path, before any checkpoint or worktree is written.
   */
  private assertApprovedPlanMatchesApproval(sm: StateMachine, params: TransitionParams): void {
    const resolved = this.resolveCurrentPlan(sm, params, { freshApproval: true });
    enforceApprovedPlanUnchanged({
      planGenerator: this.planGenerator,
      planPath: resolved?.planPath ?? sm.approvedPlanPath,
      expectedDigest: sm.approvedPlanDigest,
      boundary: 'approval',
      dryRun: params.dryRun,
      snapshot: sm.approvedPlanSnapshot
    });
  }

  private recordApprovedPlanDigest(
    sm: StateMachine,
    params: TransitionParams,
    resolvedOptions: { freshApproval?: boolean } = {},
    baselineSnapshot?: PlanBaselineSnapshot | null
  ): void {
    const resolved = this.resolveCurrentPlan(sm, params, resolvedOptions);
    if (!resolved) return;
    // Issue #525: the digest must cover the APPROVED status line. Rewrite it
    // first, then hash — hashing first would invalidate the approval it just
    // recorded.
    markPlanApproved(this.planGenerator, resolved.planPath);
    const digest = this.hashPlan(resolved.planPath);
    if (digest) {
      // Issue #541: the digest and the measured pre-state evidence are one
      // in-memory step, so the checkpoint can never carry one without the other.
      // Issue #525 (#457 AC5): the approved BYTES ride the same write, so a
      // later edit is detectable and the approval stays recoverable.
      sm.recordApprovedPlan(
        resolved.planPath,
        digest,
        baselineSnapshot,
        readApprovedPlanContent(this.planGenerator, resolved.planPath)
      );
      return;
    }
    if (baselineSnapshot) sm.recordPlanBaselineSnapshot(baselineSnapshot);
  }
}
