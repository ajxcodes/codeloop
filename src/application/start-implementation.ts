/**
 * codeloop - StartImplementationUseCase
 *
 * Coordinates implementation phase execution:
 * 1. Validates lifecycle stage rules (must be APPROVAL, or YOLO bypass, or resuming IMPLEMENT)
 * 2. Advances StateMachine transition: APPROVAL -> IMPLEMENT
 * 3. Resolves and reads approved plan document from artifacts/plans/<target>/
 * 4. Resolves implementer subagent configuration with write permissions
 * 5. Generates focused, token-minimized handoff prompt
 * 6. Checkpoints state to StateRepository and updates CodeLoop Summary.md
 */

import {
  StateMachine,
  STAGE_NONE,
  STAGE_APPROVAL,
  STAGE_IMPLEMENT,
  STAGE_PLAN,
  STAGE_COMPLETED,
  MODE_STANDARD,
  MODE_YOLO,
  ROLE_IMPLEMENTER,
  SUMMARY_STAGE_PLAN_REVIEW,
  SUMMARY_STAGE_PLAN_APPROVAL,
  SUMMARY_STAGE_IMPLEMENTATION,
  SUMMARY_STATUS_APPROVED,
  SUMMARY_STATUS_IN_PROGRESS,
  SUMMARY_STATUS_COMPLETED,
  DURATION_NOT_RECORDED,
  consumedHumanWaitMs,
  formatStageDuration,
  resolveStageRound,
  NOTE_DEVELOPER_APPROVED,
  NOTE_AUTO_APPROVED_YOLO,
  NOTE_IMPLICIT_APPROVAL,
  NOTE_REOPEN_IMPLEMENTATION_COMPLETED,
  VALIDATION_FIELD_PLAN_PATH,
  IssueNumber,
  InvalidTransitionError,
  ValidationError,
  WorktreeCreationError,
  SmokeProtocol,
  isPlanContentSubstantive,
  PlanBaselineSnapshot,
  resolveStageDispatch
} from '../domain';
import {
  StateRepository,
  ConfigRepository,
  PlanGeneratorPort,
  GitHubGateway,
  GitHubIssueData,
  WorktreeManagerPort,
  CommandExecutorPort,
  SourceFileReaderPort
} from '../ports';
import { ResolveSubagentUseCase, SubagentDescriptor } from './resolve-subagent';
import { InferBaseBranchUseCase } from './infer-base-branch';
import { SyncUseCase } from './sync';
import { assertGateTargetContract } from './gate-target-contract';
import { assertPlanBaselineContract } from './plan-baseline-contract';
import {
  assertApprovedPlanUnchanged,
  markPlanApproved,
  readApprovedPlanContent,
  resolvePlanDigest
} from './plan-digest-contract';
import { DetectImplementationDiffUseCase, ImplementationDiff, ImplementationProbe } from './detect-implementation-diff';
import { assertSmokeProtocolContract } from './smoke-protocol-contract';
import { assertPlanTestRegisterContract, resolveTestRegisterBaseRef } from './plan-test-register-contract';
import { assertPlanEvidenceContract } from './plan-evidence-contract';

export interface StartImplementationParams {
  readonly issue?: number | string | null;
  readonly planPath?: string | null;
  readonly planDir?: string | null;
  readonly userInstructions?: string | null;
  readonly dryRun?: boolean;
  readonly configPath?: string | null;
  readonly workspaceDir?: string;
  readonly failureDiagnostics?: string | null;
  readonly selfCorrectionPayload?: string | null;
  readonly noWorktree?: boolean;
  readonly baseBranch?: string | null;
  readonly hasMergeConflicts?: boolean;
  readonly mergeBaseBranch?: string | null;
  /**
   * Issue #514 AC3: skip the best-effort collector sync entirely, so the first
   * implementation step is never gated on a full merged-PR history walk.
   */
  readonly noSync?: boolean;
  /**
   * Issue #514 AC2: where the "Syncing … before implementation…" progress line
   * goes. Omitted falls back to `console.log`.
   */
  readonly onProgress?: (message: string) => void;
}

export interface StartImplementationResult {
  readonly stateMachine: StateMachine;
  readonly planDir: string | null;
  readonly planPath: string | null;
  readonly planContent: string;
  readonly implementerDef: SubagentDescriptor;
  readonly taskPrompt: string;
  readonly resumed: boolean;
  readonly isSelfCorrection?: boolean;
  readonly failureDiagnostics?: string | null;
  /**
   * Whether this call actually instructed an implementer dispatch (issue #525,
   * #490). `false` when the probe proved the implementation was already
   * present and no corrective payload was supplied.
   */
  readonly dispatchClaimed: boolean;
}

export class StartImplementationUseCase {
  private readonly stateRepo: StateRepository;
  private readonly configRepo: ConfigRepository;
  private readonly planGenerator: PlanGeneratorPort;
  private readonly githubGateway?: GitHubGateway;
  private readonly resolveSubagentUseCase: ResolveSubagentUseCase;
  private readonly worktreeManager?: WorktreeManagerPort;
  private readonly inferBaseBranchUseCase?: InferBaseBranchUseCase;
  private readonly commandExecutor?: CommandExecutorPort;
  /** The Test Register's pinned-test reader (issue #432); optional. */
  private readonly sourceFileReader?: SourceFileReaderPort;
  /**
   * The implementation-evidence probe (issue #525, #490). Optional: when
   * absent it defaults to the real probe if a command executor exists, and a
   * missing probe is fail-open (`present === null` ⇒ a dispatch is claimed).
   */
  private readonly implementationProbe?: ImplementationProbe;

  constructor(
    stateRepo: StateRepository,
    configRepo: ConfigRepository,
    planGenerator: PlanGeneratorPort,
    githubGateway?: GitHubGateway,
    resolveSubagentUseCase?: ResolveSubagentUseCase,
    worktreeManager?: WorktreeManagerPort,
    inferBaseBranchUseCase?: InferBaseBranchUseCase,
    commandExecutor?: CommandExecutorPort,
    sourceFileReader?: SourceFileReaderPort,
    implementationProbe?: ImplementationProbe
  ) {
    this.stateRepo = stateRepo;
    this.configRepo = configRepo;
    this.planGenerator = planGenerator;
    this.githubGateway = githubGateway;
    this.resolveSubagentUseCase =
      resolveSubagentUseCase ?? new ResolveSubagentUseCase(configRepo, githubGateway);
    this.worktreeManager = worktreeManager;
    this.inferBaseBranchUseCase = inferBaseBranchUseCase;
    this.commandExecutor = commandExecutor;
    this.sourceFileReader = sourceFileReader;
    this.implementationProbe =
      implementationProbe ??
      (commandExecutor ? new DetectImplementationDiffUseCase(commandExecutor) : undefined);
  }

  public async execute(params: StartImplementationParams = {}): Promise<StartImplementationResult> {
    const workspace = params.workspaceDir || process.cwd();

    // 1. Load active pipeline state checkpoint
    const snapshot = await this.stateRepo.load();
    if (!snapshot) {
      throw new InvalidTransitionError(
        STAGE_NONE,
        STAGE_IMPLEMENT,
        MODE_STANDARD,
        'Cannot start implementation: No pipeline state found. Run "codeloop plan" first.'
      );
    }

    const sm = StateMachine.fromSnapshot(snapshot);
    const activeIssue = params.issue || sm.issue;
    if (activeIssue) {
      sm.setIssue(activeIssue);
    }

    // Issue #367: entering IMPLEMENT ANSWERS whatever pause the checkpoint
    // carried. `TransitionStageUseCase` already calls `resumeFromGate()`
    // unconditionally before its transition (issue #362, Finding 3), which is
    // why `codeloop transition IMPLEMENT` cleared an APPROVAL pause while
    // `codeloop implement` did not. The surviving pause made `next --json`
    // report `actionable: false` with a message naming the very command the
    // operator had just run — the two documented entry points must agree.
    //
    // Nothing is persisted until the final save below, so a refusal after this
    // point (gate-target contract, missing plan, worktree failure) leaves the
    // on-disk pause intact, and `--dry-run` never saves at all.
    //
    // Issue #376 (AC15): the APPROVAL row carries the wait THIS transition
    // consumed, so the bank is read immediately before the only code that
    // banks it. `resumeFromGate()` is a no-op when there is no pause.
    const waitBefore = sm.totalHumanWaitMs;
    sm.resumeFromGate();
    const approvalWaitMs = consumedHumanWaitMs(waitBefore, sm.totalHumanWaitMs);

    // 2. Enforce lifecycle transition rules
    //
    // Issue #421: a checkpoint parked at APPROVAL WITH a recorded digest is the
    // operator's certification. Capture it BEFORE the in-memory transition
    // rewrites `currentStage`, so the guard below knows the plan about to run
    // had already been approved.
    const enteredFromApproval =
      sm.currentStage === STAGE_APPROVAL && Boolean(sm.approvedPlanDigest);
    // Issue #541: capture "already implemented" BEFORE the in-memory transition
    // below pushes its own `IMPLEMENT` history row — otherwise a legacy APPROVAL
    // checkpoint would look implemented and be refused as if its pre-state
    // evidence had been lost.
    const implementedBefore = sm.implementedSinceApproval;
    const baselineSink: { measured: PlanBaselineSnapshot | null } = { measured: null };
    // Issue #376 (AC15): the stage the operator ANSWERED with this call. A
    // re-entry at IMPLEMENT resumed a run that already recorded its approval,
    // so it must not rewrite that row with `-`.
    const originalStage = sm.currentStage;
    const approvalExited =
      originalStage === STAGE_APPROVAL ||
      (originalStage === STAGE_PLAN && sm.mode !== MODE_YOLO);
    let resumed = false;
    if (sm.currentStage === STAGE_APPROVAL) {
      sm.transition(STAGE_IMPLEMENT, { note: NOTE_DEVELOPER_APPROVED });
    } else if (sm.currentStage === STAGE_PLAN) {
      if (sm.mode === MODE_YOLO) {
        sm.transition(STAGE_IMPLEMENT, { note: NOTE_AUTO_APPROVED_YOLO });
      } else {
        sm.transition(STAGE_APPROVAL, { note: NOTE_IMPLICIT_APPROVAL });
        sm.transition(STAGE_IMPLEMENT, { note: NOTE_DEVELOPER_APPROVED });
      }
    } else if (sm.currentStage === STAGE_IMPLEMENT) {
      resumed = true;
    } else if (sm.currentStage === STAGE_COMPLETED) {
      sm.transition(STAGE_IMPLEMENT, { note: NOTE_REOPEN_IMPLEMENTATION_COMPLETED });
    } else {
      throw new InvalidTransitionError(
        sm.currentStage,
        STAGE_IMPLEMENT,
        sm.mode,
        `Cannot start implementation from stage '${sm.currentStage}'. Pipeline must be in '${STAGE_PLAN}', '${STAGE_APPROVAL}', or '${STAGE_COMPLETED}'.`
      );
    }

    // Issue #348 (AC1): refuse a plan whose Quality Gate Targets assert a
    // committed-tree invariant BEFORE this use case's worktree guardrail below,
    // so a refused approval leaves no orphan `.worktrees/<id>` paired with a
    // checkpoint that was never written. A resumed IMPLEMENT is a
    // self-correction retry on an already-approved plan: rewriting it then
    // would invalidate the digest mid-loop, so the gate-time blockers own it.
    if (!resumed) {
      // Issue #421: the digest guard runs FIRST, so an edited plan is refused
      // with the precise identity diagnostic rather than a derived
      // baseline/target one.
      if (enteredFromApproval) {
        this.assertApprovedPlanMatchesApproval(sm, params, workspace);
      }
      this.assertGateTargetContract(sm, params, workspace);
      // Issue #388: the protocol must be runnable BEFORE the implementer gets
      // it, and every declared baseline must be measured before it is normative.
      //
      // Issue #420: "no orphan" is guaranteed only for THIS use case's own
      // provisioning below. `codeloop implement` provisions in
      // `RunLifecycleUseCase.executeImplementMode` BEFORE delegating here, so a
      // refusal on that path is cleaned up by that caller (worktree directory +
      // branch + checkpoint, only when it created them). The guards stay here
      // because the baseline MUST be measured in the task worktree (#418).
      this.assertSmokeProtocolContract(sm, params, workspace);
      await this.assertPlanBaselineContract(sm, params, workspace, implementedBefore, baselineSink);
      // Issue #432: the two new APPROVAL contracts, enforced here too so the
      // two approval entry points cannot drift.
      this.assertPlanTestRegisterContract(sm, params, workspace);
      this.assertPlanEvidenceContract(sm, params, workspace);
    }

    // 2a. Best-effort remote sync of the base collector branch (issue #514).
    //     Deliberately AFTER the checkpoint load, the stage transition and every
    //     plan/approval guard: a wrong-stage refusal costs no history walk, and
    //     the command that consumes the APPROVAL gate no longer looks hung.
    //     Sync stays best-effort — it never aborts the run and never claims
    //     success (#328) — but it is now observable (`onProgress`) and skippable
    //     (`--no-sync`).
    if (
      !params.noSync &&
      this.commandExecutor &&
      this.worktreeManager &&
      this.githubGateway &&
      !params.dryRun &&
      !params.noWorktree
    ) {
      const report = params.onProgress ?? ((message: string) => console.log(message));
      const syncBase = sm.baseBranch || params.baseBranch || 'the collector branch';
      report(`Syncing ${syncBase} before implementation…`);
      try {
        const syncUseCase = new SyncUseCase(
          this.commandExecutor,
          this.githubGateway,
          this.stateRepo,
          this.worktreeManager
        );
        const syncResult = await syncUseCase.execute({
          workspaceDir: workspace,
          onProgress: report
        });
        if (!syncResult.success) {
          // Best-effort: never abort, but never claim success either (#328).
          console.warn(`Auto-sync before implementation is incomplete: ${syncResult.message}`);
        }
      } catch (e) {
        console.warn('Auto-sync before implementation failed:', e instanceof Error ? e.message : String(e));
      }
    }

    // 2b. Issue #554, AC3: the best-effort sync above may have just recorded a
    //     `merged` delivery on the checkpoint this run loaded into `sm`. Re-read
    //     and adopt it before any later save, or the final
    //     `stateRepo.save(sm.toSnapshot())` would overwrite the proof. A read
    //     failure is ignored: this is never allowed to block implementation.
    if (!params.dryRun && sm.pullRequest?.status !== 'merged') {
      try {
        const reloaded = await this.stateRepo.load();
        if (reloaded?.pullRequest?.status === 'merged') {
          sm.recordPullRequest(reloaded.pullRequest);
        }
      } catch {
        // Best effort: an unreadable checkpoint must not block implementation.
      }
    }

    // 3. Worktree Guardrail: auto-provision worktree if needed when entering IMPLEMENT.
    //    `dryRun` is part of `skipWorktree`, not just `noWorktree`: `resolveWorktree`
    //    (run-lifecycle.ts:603) already returns null under `--dry-run` and the final
    //    save below is gated on `!params.dryRun`, so provisioning here left a real
    //    `.worktrees/<id>` + branch on disk paired with NO checkpoint referencing it —
    //    an orphan the operator had to prune by hand (#226).
    const skipWorktree = params.noWorktree === true || params.dryRun === true;
    if (!skipWorktree && this.worktreeManager) {
      if (!sm.worktree) {
        const taskId = activeIssue || 'adhoc';
        let baseBranch = params.baseBranch || sm.baseBranch || undefined;
        let branchPrefix: string | undefined = undefined;

        if (this.inferBaseBranchUseCase) {
          try {
            const inference = await this.inferBaseBranchUseCase.execute({
              issueNumber: activeIssue,
              explicitBaseBranch: params.baseBranch || undefined,
              workspaceDir: workspace
            });
            baseBranch = inference.baseBranch;
            branchPrefix = inference.taskBranchPrefix;
          } catch {
            // Non-fatal fallback
          }
        }

        try {
          const descriptor = await this.worktreeManager.createWorktree({
            taskId,
            baseBranch,
            branchPrefix,
            workspaceDir: workspace
          });
          sm.setWorktree(descriptor);
          if (baseBranch) sm.setBaseBranch(baseBranch);
        } catch (err: unknown) {
          const errMsg = err instanceof Error ? err.message : String(err);
          throw new WorktreeCreationError(
            'createWorktree',
            `Failed to auto-provision worktree for IMPLEMENT stage: ${errMsg}`
          );
        }
      }

      if (!sm.worktree) {
        throw new WorktreeCreationError(
          'startImplementation',
          'Cannot start implementation without an active worktree descriptor. An isolated worktree must be provisioned (pass --no-worktree to bypass).'
        );
      }
    }

    // 3. Resolve plan directory & plan file via PlanGeneratorPort
    const resolved = this.planGenerator.resolvePlanFile({
      projectRoot: workspace,
      issue: activeIssue,
      // An explicit `--plan-path` wins; otherwise the checkpoint's recorded
      // supplied plan does (issue #267), so `next` and the implementer see the
      // SAME document the operator handed in.
      planPath: params.planPath || sm.planPath || undefined,
      planDir: params.planDir || sm.planDir
    });

    if (!resolved && !resumed) {
      throw new ValidationError(
        VALIDATION_FIELD_PLAN_PATH,
        params.planPath || null,
        `Approved plan document could not be found${activeIssue ? ` for issue #${activeIssue}` : ''}. Ensure a plan exists in artifacts/plans/.`
      );
    }

    if (params.planPath && resolved?.planPath) {
      sm.setPlanPath(resolved.planPath);
    }
    // Only adopt a plan DIRECTORY for ordinary (canonical) resolution. A
    // supplied plan file is not a directory instruction: persisting its
    // dirname made later scaffolding write next to the supplied plan (#267).
    if (!sm.planDir && resolved?.planDir && !params.planPath && !sm.planPath) {
      sm.setPlanDir(resolved.planDir);
    }

    const planContent = resolved ? this.planGenerator.readPlanDocument(resolved.planPath) : '';

    // Issue #298: freeze the approved plan's identity. A fresh approval from a
    // checkpoint with no recorded digest (legacy / YOLO / PLAN / COMPLETED)
    // records it; a resume only fills a missing one (a legacy checkpoint), so a
    // self-correction retry can never re-bless edited bytes.
    //
    // Issue #421: when the APPROVAL checkpoint already carries a digest, that
    // gate-time identity is authoritative — never overwrite it here. The guard
    // above already refused a mismatch.
    if (
      !params.dryRun &&
      resolved?.planPath &&
      !enteredFromApproval &&
      (!resumed || !sm.approvedPlanDigest)
    ) {
      // Issue #525: the status line is rewritten BEFORE hashing, so the
      // recorded digest covers the APPROVED bytes (and re-reading cannot
      // invalidate the approval it just recorded).
      markPlanApproved(this.planGenerator, resolved.planPath);
      const digest = resolvePlanDigest(this.planGenerator, resolved.planPath);
      if (digest) {
        // Issue #541: the digest and the pre-state evidence measured in this
        // step are recorded together, so neither can be bound without the other.
        // Issue #525 (#457 AC5): the approved BYTES ride the same write.
        sm.recordApprovedPlan(
          resolved.planPath,
          digest,
          baselineSink.measured,
          readApprovedPlanContent(this.planGenerator, resolved.planPath)
        );
      } else if (baselineSink.measured) {
        sm.recordPlanBaselineSnapshot(baselineSink.measured);
      }
    }

    // Issue #267: a plan the operator SUPPLIED must be non-blank before the
    // implementer is dispatched. The tool's OWN blank scaffold is a different
    // case: the YOLO path must keep parking at IMPLEMENT with its advisory, so
    // only an explicitly supplied path is rejected here.
    if (params.planPath && !isPlanContentSubstantive(planContent)) {
      throw new ValidationError(
        VALIDATION_FIELD_PLAN_PATH,
        resolved?.planPath ?? params.planPath,
        `The supplied plan is blank: ${resolved?.planPath ?? params.planPath}. Write a plan with implementation steps (or run \`codeloop plan\`) before dispatching the implementer.`
      );
    }

    // 4. Resolve GitHub issue context if available
    let issueData: GitHubIssueData | null = null;
    const issueVo = IssueNumber.tryFrom(activeIssue);
    if (issueVo && this.githubGateway) {
      try {
        issueData = await this.githubGateway.fetchIssue(issueVo.value, { cwd: workspace });
      } catch {
        // Issue fetch failure non-blocking for implementation
      }
    }

    // 5. Resolve implementer subagent definition & model
    const config = this.configRepo.loadConfig({
      customPath: params.configPath,
      cwd: workspace
    });

    const implementerDef = this.resolveSubagentUseCase.execute({
      role: ROLE_IMPLEMENTER,
      customConfig: config,
      workspaceDir: workspace
    });

    // 6. Format token-minimized handoff prompt (with automated self-correction diagnostics if applicable)
    let failureDiagnostics: string | undefined = params.failureDiagnostics || undefined;
    let selfCorrectionPayload: string | undefined = params.selfCorrectionPayload || undefined;
    let isSelfCorrection = Boolean(failureDiagnostics || selfCorrectionPayload);

    if (!isSelfCorrection && sm.history.length > 0) {
      const lastEntry = sm.history[sm.history.length - 1];
      if (lastEntry.metadata) {
        if (typeof lastEntry.metadata.selfCorrectionPayload === 'string') {
          selfCorrectionPayload = lastEntry.metadata.selfCorrectionPayload;
          isSelfCorrection = true;
        }
        if (typeof lastEntry.metadata.failureSnippet === 'string') {
          failureDiagnostics = lastEntry.metadata.failureSnippet;
          isSelfCorrection = true;
        }
      }
    }

    // 6a. Merge conflict pre-flight: fetch remote changes, attempt merge, extract conflict markers
    const effectiveMergeConflicts = params.hasMergeConflicts === true;
    const effectiveMergeBaseBranch = params.mergeBaseBranch || null;

    if (effectiveMergeConflicts && effectiveMergeBaseBranch && this.commandExecutor) {
      const mergeConflictPayload = await this._resolveMergeConflicts(
        workspace,
        effectiveMergeBaseBranch
      );
      if (mergeConflictPayload) {
        // Prepend conflict context to selfCorrectionPayload so the implementer is aware
        selfCorrectionPayload = selfCorrectionPayload
          ? `${mergeConflictPayload}\n\n${selfCorrectionPayload}`
          : mergeConflictPayload;
        isSelfCorrection = true;
      }
    }

    const taskPrompt = this.resolveSubagentUseCase.buildImplementationTaskPrompt({
      planContent,
      planPath: resolved?.planPath,
      smokeProtocol: planContent ? SmokeProtocol.fromPlan(planContent) : undefined,
      issueNumber: activeIssue,
      issueTitle: issueData && !issueData.error ? issueData.title : undefined,
      issueBody: issueData && !issueData.error ? issueData.body : undefined,
      userInstructions: params.userInstructions,
      workspaceDir: sm.worktree?.worktreePath || workspace,
      config,
      failureDiagnostics,
      selfCorrectionPayload,
      cleanRoom: sm.cleanRoom
    });

    // 6b. Issue #525 (#490): does this call really instruct a dispatch?
    //
    // A re-entry at IMPLEMENT with the diff already present and no corrective
    // payload is the #471 second-`IMPLEMENT` shape: `codeloop next` already
    // says "do not re-dispatch the implementer". The probe can only SUPPRESS
    // the dispatch claim when it can PROVE the diff is there (`present ===
    // true`); an unmeasurable tree (`present === null`) is fail-open, which
    // preserves the honest "the command did instruct a dispatch" reading.
    let dispatchClaimed = sm.mode !== MODE_YOLO;
    if (dispatchClaimed && this.implementationProbe) {
      let probeResult: ImplementationDiff | null;
      try {
        probeResult = await this.implementationProbe.execute({
          workspaceDir: sm.worktree?.worktreePath || workspace,
          baseRef: sm.worktree?.baseBranch || sm.baseBranch
        });
      } catch {
        probeResult = null;
      }
      const readable = probeResult !== null && probeResult.probeError === null;
      const present = readable && probeResult !== null ? probeResult.hasChanges : null;
      dispatchClaimed = sm.mode !== MODE_YOLO && (isSelfCorrection || present !== true);
    }

    // The stamp rides the snapshot saved below, so the checkpoint and the
    // summary name the same round (issue #525, #490).
    if (dispatchClaimed) {
      sm.recordStageDispatch(STAGE_IMPLEMENT, {
        role: implementerDef.name,
        model: implementerDef.model
      });
    }

    // 7. Checkpoint state and update summary log
    if (!params.dryRun) {
      await this.stateRepo.save(sm.toSnapshot());

      if (resolved?.summaryPath) {
        // Issue #376 (AC15): the APPROVAL human gate gets its OWN row, written
        // FIRST, and its Duration is the wait that gate CONSUMED — never the
        // cumulative `totalHumanWaitMs`, which is a running bank across the
        // whole run. A re-entry at IMPLEMENT (or a yolo run that never paused)
        // writes no approval row at all, so a recorded one is never rewritten
        // with `-`.
        const approvalRound = resolveStageRound(sm.history, STAGE_APPROVAL);
        if (approvalExited && approvalRound > 0) {
          this.planGenerator.updateSummaryLog(resolved.summaryPath, {
            stage: SUMMARY_STAGE_PLAN_APPROVAL,
            status: SUMMARY_STATUS_COMPLETED,
            duration:
              approvalWaitMs > 0 ? formatStageDuration(approvalWaitMs) : DURATION_NOT_RECORDED,
            round: approvalRound
          });
        }
        // Issue #525 (#490): a round-2 approval may only clone a `Plan Review`
        // row when that round actually dispatched a planner. The plain row
        // always exists for round <= 1.
        const planRound = resolveStageRound(sm.history, STAGE_PLAN);
        const planDispatch = resolveStageDispatch(sm.history, STAGE_PLAN, planRound);
        this.planGenerator.updateSummaryLog(resolved.summaryPath, {
          stage: SUMMARY_STAGE_PLAN_REVIEW,
          status: SUMMARY_STATUS_APPROVED,
          round: planRound,
          ...(planDispatch ? { subagent: planDispatch.role, model: planDispatch.model } : {}),
          createIfMissing: Boolean(planDispatch) || planRound <= 1
        });
        if (dispatchClaimed) {
          this.planGenerator.updateSummaryLog(resolved.summaryPath, {
            stage: SUMMARY_STAGE_IMPLEMENTATION,
            subagent: implementerDef.name,
            model: implementerDef.model,
            status: SUMMARY_STATUS_IN_PROGRESS,
            round: resolveStageRound(sm.history, STAGE_IMPLEMENT)
          });
        }
      }
    }

    return {
      stateMachine: sm,
      planDir: resolved?.planDir ?? null,
      planPath: resolved?.planPath ?? null,
      planContent,
      implementerDef,
      taskPrompt,
      resumed,
      isSelfCorrection,
      failureDiagnostics: failureDiagnostics ?? null,
      dispatchClaimed
    };
  }

  /**
   * Refuses a plan whose Quality Gate Targets cannot be executed as written
   * (issues #348, #369).
   *
   * Runs in `codeloop implement`, the second approval entry point, using the
   * SAME plan resolution the later block uses. The double resolve is
   * intentional: it keeps the guard before worktree provisioning without
   * restructuring the plan-resolution flow below.
   *
   * Enforcement is the ONE shared `assertGateTargetContract` (issue #369), so
   * this entry point and `transition APPROVAL` cannot drift.
   */
  private assertGateTargetContract(
    sm: StateMachine,
    params: StartImplementationParams,
    workspace: string
  ): void {
    const resolved = this.planGenerator.resolvePlanFile({
      projectRoot: workspace,
      issue: params.issue || sm.issue,
      planPath: params.planPath || sm.planPath || undefined,
      planDir: params.planDir || sm.planDir
    });
    if (!resolved) return;

    assertGateTargetContract({
      planGenerator: this.planGenerator,
      planPath: resolved.planPath,
      dryRun: params.dryRun
    });
  }

  /** Resolves the plan the SAME way the later block does (issue #388). */
  private resolvePlanForContract(
    sm: StateMachine,
    params: StartImplementationParams,
    workspace: string
  ): { readonly planPath: string } | null {
    const resolved = this.planGenerator.resolvePlanFile({
      projectRoot: workspace,
      issue: params.issue || sm.issue,
      planPath: params.planPath || sm.planPath || undefined,
      planDir: params.planDir || sm.planDir
    });
    return resolved ? { planPath: resolved.planPath } : null;
  }

  /**
   * Refuses a plan edited between the approval gate and `codeloop implement`
   * (issue #421). Runs before every other contract and before worktree
   * provisioning, so a refused plan writes no checkpoint and provisions
   * nothing. The checkpoint's recorded path is the fallback resolution: it is
   * the identity the operator certified.
   */
  private assertApprovedPlanMatchesApproval(
    sm: StateMachine,
    params: StartImplementationParams,
    workspace: string
  ): void {
    const resolved = this.resolvePlanForContract(sm, params, workspace);
    assertApprovedPlanUnchanged({
      planGenerator: this.planGenerator,
      planPath: resolved?.planPath ?? sm.approvedPlanPath ?? null,
      expectedDigest: sm.approvedPlanDigest,
      boundary: 'approval',
      dryRun: params.dryRun,
      snapshot: sm.approvedPlanSnapshot
    });
  }

  /**
   * Refuses a plan whose frozen smoke protocol cannot run as written
   * (issue #388, Defect 2), before any worktree is provisioned.
   */
  private assertSmokeProtocolContract(
    sm: StateMachine,
    params: StartImplementationParams,
    workspace: string
  ): void {
    const resolved = this.resolvePlanForContract(sm, params, workspace);
    if (!resolved) return;
    assertSmokeProtocolContract({
      planGenerator: this.planGenerator,
      planPath: resolved.planPath,
      dryRun: params.dryRun
    });
  }

  /**
   * Measures the plan's declared baselines (issue #388, Defect 1), before the
   * implementer is dispatched a number nobody checked.
   */
  private async assertPlanBaselineContract(
    sm: StateMachine,
    params: StartImplementationParams,
    workspace: string,
    implementedBefore: boolean,
    sink?: { measured: PlanBaselineSnapshot | null }
  ): Promise<void> {
    const resolved = this.resolvePlanForContract(sm, params, workspace);
    if (!resolved) return;
    await assertPlanBaselineContract({
      planGenerator: this.planGenerator,
      planPath: resolved.planPath,
      workspaceDir: workspace,
      commandExecutor: this.commandExecutor,
      dryRun: params.dryRun,
      // Issue #541: the SAME contract and the SAME recorded snapshot as
      // `transition APPROVAL`, so the two entry points cannot disagree on a
      // re-approval. `implementedBefore` was captured before the in-memory
      // `IMPLEMENT` row was pushed.
      snapshot: sm.planBaselineSnapshot,
      priorApprovalWithoutSnapshot: sm.approvedPlanDigest !== null && implementedBefore,
      onMeasured: (snapshot) => {
        if (sink) sink.measured = snapshot;
      }
    });
  }

  private assertPlanTestRegisterContract(
    sm: StateMachine,
    params: StartImplementationParams,
    workspace: string
  ): void {
    const resolved = this.resolvePlanForContract(sm, params, workspace);
    if (!resolved) return;
    assertPlanTestRegisterContract({
      planGenerator: this.planGenerator,
      sourceFileReader: this.sourceFileReader,
      planPath: resolved.planPath,
      workspaceDir: workspace,
      // Issue #489: a re-approval runs over the implementation's own dirty
      // worktree, so the base revision — not that tree — decides whether a
      // `New test:` title already exists.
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
    params: StartImplementationParams,
    workspace: string
  ): void {
    const resolved = this.resolvePlanForContract(sm, params, workspace);
    if (!resolved) return;
    assertPlanEvidenceContract({
      planGenerator: this.planGenerator,
      planPath: resolved.planPath,
      workspaceDir: workspace,
      dryRun: params.dryRun
    });
  }

  /**
   * Attempts to fetch and merge the remote base branch into the current worktree.
   * On conflict, collects conflict marker snippets from all conflicting files
   * and returns a structured payload string for the implementer's self-correction context.
   *
   * Returns null when no conflicts are detected or when the executor is unavailable.
   */
  private async _resolveMergeConflicts(
    workspaceDir: string,
    mergeBaseBranch: string
  ): Promise<string | null> {
    if (!this.commandExecutor) {
      return null;
    }

    // Step 1: Fetch remote branch
    const fetchResult = await this.commandExecutor.execute(
      `git fetch origin ${mergeBaseBranch}`,
      { cwd: workspaceDir }
    );

    if (fetchResult.exitCode !== 0) {
      // Fetch failure is non-fatal; surface as a diagnostic note
      return [
        '### Merge Conflict Pre-Flight (Fetch Failed):',
        `Unable to fetch \`origin/${mergeBaseBranch}\`. Verify network access and remote configuration.`,
        '```',
        (fetchResult.stderr || fetchResult.stdout).trim(),
        '```'
      ].join('\n');
    }

    // Step 2: Attempt merge
    const mergeResult = await this.commandExecutor.execute(
      `git merge origin/${mergeBaseBranch}`,
      { cwd: workspaceDir }
    );

    if (mergeResult.exitCode === 0) {
      // Clean merge — no conflict payload needed
      return null;
    }

    // Step 3: Collect conflicting file paths
    const conflictListResult = await this.commandExecutor.execute(
      'git diff --name-only --diff-filter=U',
      { cwd: workspaceDir }
    );

    const conflictingFiles = (conflictListResult.stdout || '')
      .split('\n')
      .map((f) => f.trim())
      .filter(Boolean);

    const conflictBlocks: string[] = [];

    // Step 4: Extract conflict marker blocks from each conflicting file
    for (const filePath of conflictingFiles) {
      const readResult = await this.commandExecutor.execute(
        `cat ${filePath}`,
        { cwd: workspaceDir }
      );

      if (readResult.exitCode !== 0 || !readResult.stdout) {
        continue;
      }

      const fileContent = readResult.stdout;
      const snippets = StartImplementationUseCase._extractConflictSnippets(fileContent);

      if (snippets.length > 0) {
        conflictBlocks.push(`#### \`${filePath}\`\n\`\`\`\n${snippets.join('\n...\n')}\n\`\`\``);
      }
    }

    const fileList = conflictingFiles.map((f) => `- \`${f}\``).join('\n');
    const lines: string[] = [
      '### Merge Conflict Pre-Flight:',
      `The PR branch has merge conflicts with \`origin/${mergeBaseBranch}\`. The following files require manual conflict resolution before implementation can proceed:`,
      '',
      fileList
    ];

    if (conflictBlocks.length > 0) {
      lines.push('', '#### Conflict Marker Snippets:', '', ...conflictBlocks);
    }

    lines.push(
      '',
      '**Resolution Instructions**: Resolve all conflict markers (`<<<<<<<`, `=======`, `>>>>>>>`) in the listed files, then stage the resolved files with `git add <file>` and run `git commit` to complete the merge before continuing implementation.'
    );

    return lines.join('\n');
  }

  /**
   * Extracts conflict marker blocks (<<<<<<< ... >>>>>>>) from file content.
   * Returns an array of raw conflict block strings.
   */
  private static _extractConflictSnippets(content: string): string[] {
    const snippets: string[] = [];
    const lines = content.split('\n');
    let inConflict = false;
    let currentBlock: string[] = [];

    for (const line of lines) {
      if (line.startsWith('<<<<<<<')) {
        if (inConflict && currentBlock.length > 0) {
          snippets.push(currentBlock.join('\n'));
        }
        inConflict = true;
        currentBlock = [line];
      } else if (inConflict) {
        currentBlock.push(line);
        if (line.startsWith('>>>>>>>')) {
          snippets.push(currentBlock.join('\n'));
          inConflict = false;
          currentBlock = [];
        }
      }
    }

    if (inConflict && currentBlock.length > 0) {
      snippets.push(currentBlock.join('\n'));
    }

    return snippets;
  }
}
