import { RunLifecycleDependencies, RunLifecycleParams, RunLifecycleResult } from './types';
import { StateRepository, ConfigRepository, PlanGeneratorPort, GitHubGateway, CommandExecutorPort, BuildDetectorPort, StandardsRepository, CritiquePort, ConfirmationPromptPort, WorktreeManagerPort } from '../../ports';
import type { CodeLoopConfig } from '../../ports';
import { StartPlanningUseCase } from '../start-planning';
import { StartImplementationUseCase, StartImplementationResult } from '../start-implementation';
import { RunQualityGateUseCase, QualityGateRunResult } from '../run-quality-gate';
import { RunReviewUseCase, RunReviewResult } from '../run-review';
import { DraftCommitUseCase } from '../draft-commit';
import { ExecuteCommitUseCase } from '../execute-commit';
import { RunPreFlightCheckUseCase } from '../run-preflight-check';
import { InferBaseBranchUseCase } from '../infer-base-branch';
import { DetectImplementationDiffUseCase, ImplementationDiff } from '../detect-implementation-diff';
import { ResolveSubagentUseCase } from '../resolve-subagent';
import type { PreFlightCheckResult } from '../../domain';
import { IssueNumber, ExecutionMode, MODE_STANDARD, STAGE_COMPLETED, STAGE_INITIALIZED, StateMachine, NOTE_ALREADY_COMPLETED, MODE_PLAN, MODE_YOLO, STAGE_TRIAGE, NOTE_PAUSED_TRIAGE_GATE, GATE_TRIAGE, MODE_IMPLEMENT, MODE_COMMIT, QuotaExhaustedError, GATE_CIRCUIT_BREAKER, NOTE_PAUSED_CIRCUIT_BREAKER_GATE, WorktreeDescriptor, StateMachineSnapshot, ValidationError, InvalidTransitionError, STAGE_IMPLEMENT, DEFAULT_CB_MAX_GATE_RETRIES, CB_ACTION_PAUSE_FOR_HUMAN, CB_ACTION_ABORT, CircuitBreakerTrippedError, CB_ACTION_WARN } from '../../domain';
import { actionableReviewFeedback } from '../triage-feedback';
import { shouldRouteToTriage } from '../lifecycle-reentry-policy';
import { runPlanMode } from './modes/plan-mode';
import { buildPersistedPauseAdvisory } from './park-advisory';
import { shouldProvisionWorktree } from './worktree-policy';
import { willProvisionWorktreeInThisRun } from './worktree-policy';
import { captureWorktreeProvisioningProvenance } from './worktree-policy';
import { discardProvisionedWorktree } from './worktree-policy';
import { teardownWorktree } from './worktree-policy';
import { resolveWorktree } from './worktree-policy';
import { runCommitMode } from './modes/commit-mode';
import { runYoloMode } from './modes/yolo-mode';
import { runStandardMode } from './modes/standard-mode';
import { rollbackRefusedNewCheckpoint, persistCheckpoint, applyCleanRoomPolicy } from './checkpoint-writes';
import { assessTokenBudget, CB_BREAKER_TOKEN_BUDGET } from '../token-budget-breaker';
import type { EtherSandboxService } from '../ether-sandbox-service';

export class RunLifecycleUseCase {
  readonly stateRepo: StateRepository;
  readonly configRepo: ConfigRepository;
  readonly planGenerator: PlanGeneratorPort;
  readonly githubGateway: GitHubGateway;
  readonly commandExecutor: CommandExecutorPort;
  readonly buildDetector?: BuildDetectorPort;
  readonly standardsRepo?: StandardsRepository;
  readonly critique?: CritiquePort;
  readonly confirmationPrompt?: ConfirmationPromptPort;
  readonly worktreeManager?: WorktreeManagerPort;
  readonly etherSandboxService?: EtherSandboxService;

  readonly startPlanningUseCase: StartPlanningUseCase;
  readonly startImplementationUseCase: StartImplementationUseCase;
  readonly runQualityGateUseCase: RunQualityGateUseCase;
  readonly runReviewUseCase: RunReviewUseCase;
  readonly draftCommitUseCase: DraftCommitUseCase;
  readonly executeCommitUseCase: ExecuteCommitUseCase;
  readonly runPreFlightCheckUseCase: RunPreFlightCheckUseCase;
  readonly inferBaseBranchUseCase?: InferBaseBranchUseCase;
  readonly detectImplementationDiffUseCase: DetectImplementationDiffUseCase;

  constructor(deps: RunLifecycleDependencies) {
    this.stateRepo = deps.stateRepo;
    this.configRepo = deps.configRepo;
    this.planGenerator = deps.planGenerator;
    this.githubGateway = deps.githubGateway;
    this.commandExecutor = deps.commandExecutor;
    this.buildDetector = deps.buildDetector;
    this.standardsRepo = deps.standardsRepo;
    this.critique = deps.critique ?? deps.aiReviewer;
    this.confirmationPrompt = deps.confirmationPrompt;
    this.worktreeManager = deps.worktreeManager;
    this.etherSandboxService = deps.etherSandboxService;

    const resolveSubagentUseCase = new ResolveSubagentUseCase(
      this.configRepo,
      this.githubGateway
    );

    this.startPlanningUseCase =
      deps.startPlanningUseCase ??
      new StartPlanningUseCase(
        this.stateRepo,
        this.githubGateway,
        this.configRepo,
        this.planGenerator
      );

    this.inferBaseBranchUseCase =
      deps.inferBaseBranchUseCase ??
      (this.worktreeManager ? new InferBaseBranchUseCase(this.worktreeManager, this.githubGateway, this.stateRepo, this.configRepo) : undefined);

    this.startImplementationUseCase =
      deps.startImplementationUseCase ??
      new StartImplementationUseCase(
        this.stateRepo,
        this.configRepo,
        this.planGenerator,
        this.githubGateway,
        resolveSubagentUseCase,
        this.worktreeManager,
        this.inferBaseBranchUseCase,
        this.commandExecutor,
        deps.sourceFileReader
      );

    this.runQualityGateUseCase =
      deps.runQualityGateUseCase ??
      new RunQualityGateUseCase(
        this.stateRepo,
        this.configRepo,
        this.planGenerator,
        this.commandExecutor,
        this.buildDetector,
        resolveSubagentUseCase,
        deps.gateReportRepo,
        deps.etherSandboxService, deps.visualParityService
      );

    this.runReviewUseCase =
      deps.runReviewUseCase ??
      new RunReviewUseCase(
        this.stateRepo,
        this.configRepo,
        this.planGenerator,
        this.standardsRepo,
        this.critique,
        this.commandExecutor,
        resolveSubagentUseCase,
        deps.critiqueInstaller,
        this.confirmationPrompt,
        // Issue #455: the review leg certifies `QUALITY_GATE -> REVIEW` through
        // the same shared chokepoint `transition REVIEW` uses, so it needs the
        // gate evidence channel the in-process gate already files into.
        deps.gateReportRepo
      );

    this.draftCommitUseCase =
      deps.draftCommitUseCase ??
      new DraftCommitUseCase(
        this.stateRepo,
        this.commandExecutor,
        this.githubGateway,
        this.planGenerator
      );

    this.executeCommitUseCase =
      deps.executeCommitUseCase ??
      new ExecuteCommitUseCase(
        this.stateRepo,
        this.commandExecutor,
        this.planGenerator,
        this.confirmationPrompt,
        this.worktreeManager
      );

    this.runPreFlightCheckUseCase =
      deps.runPreFlightCheckUseCase ??
      new RunPreFlightCheckUseCase(
        this.githubGateway,
        this.worktreeManager,
        this.stateRepo,
        deps.etherSandboxService
      );

    this.detectImplementationDiffUseCase =
      deps.detectImplementationDiffUseCase ??
      new DetectImplementationDiffUseCase(this.commandExecutor);
  }

  public async execute(params: RunLifecycleParams = {}): Promise<RunLifecycleResult> {
    const workspace = params.workspaceDir || process.cwd();

    // 1. Load active configuration
    const config = this.configRepo.loadConfig({
      customPath: params.configPath,
      cwd: workspace
    });

    const commitAfter = params.commitAfter ?? config.options?.commitAfter ?? false;

    // Auto-infer issue context if not explicitly provided
    let effectiveIssue =
      params.issue !== undefined && params.issue !== null && String(params.issue).trim() !== ''
        ? Number(params.issue)
        : null;

    if (!effectiveIssue) {
      let inferred = IssueNumber.inferFromPath(workspace);
      if (!inferred && this.worktreeManager && this.worktreeManager.resolveBaseBranch) {
        try {
          const curBranch = await this.worktreeManager.resolveBaseBranch(workspace);
          inferred = IssueNumber.inferFromBranch(curBranch);
        } catch {
          // Non-fatal
        }
      }
      if (inferred) {
        effectiveIssue = inferred;
      }
    }

    // 2. Load state checkpoint and determine execution mode.
    //
    // Issue #278: this is hoisted ABOVE the pre-flight block because it is a
    // pure READ and the "just look" path needs its answer before anything with
    // a side effect (network / `gh`) can run.
    const snapshot = await this.stateRepo.load();
    // Issue #554, AC4: this invocation CREATED the checkpoint. Until the first
    // lifecycle leg succeeds the file is provisional, so a refusal must roll it
    // back instead of leaving a phantom at INITIALIZED.
    const createdNewCheckpoint = snapshot === null && params.dryRun !== true;
    const requestedMode: ExecutionMode = params.mode || MODE_STANDARD;
    const isNewIssue =
      params.issue !== undefined &&
      params.issue !== null &&
      snapshot !== null &&
      snapshot.issue !== null &&
      String(params.issue) !== String(snapshot.issue);
    /**
     * A bare `codeloop` against a COMPLETED checkpoint is a read.
     *
     * Before #278 the standard path unconditionally called `sm.setMode()` and
     * `stateRepo.save()`, so the run rewrote `mode` and `updatedAt`, and then
     * provisioned a worktree on a stale branch. `MODE_IMPLEMENT` is
     * deliberately EXCLUDED: `StartImplementationUseCase` legitimately re-opens
     * COMPLETED → IMPLEMENT.
     */
    const isFinishedStandardRun =
      snapshot?.currentStage === STAGE_COMPLETED &&
      requestedMode === MODE_STANDARD &&
      !isNewIssue;

    // #428: a workspace that can never hold a worktree is refused BEFORE the state
    // initialization below, so the refusal's "Nothing was written." is measured.
    const provisioningIssue =
      params.issue !== undefined && params.issue !== null && String(params.issue).trim() !== ''
        ? Number(params.issue)
        : snapshot?.issue ?? effectiveIssue;

    if (
      willProvisionWorktreeInThisRun(this,
        params,
        requestedMode,
        snapshot?.currentStage ?? STAGE_INITIALIZED,
        provisioningIssue,
        isFinishedStandardRun
      )
    ) {
      await this.worktreeManager!.assertWorkspaceProvisionable!({
        workspaceDir: workspace,
        issue: provisioningIssue
      });
    }

    // Run Pre-Flight Task Check (Anti-Duplicate & Resume Mode)
    const activeIssueToCheck = effectiveIssue;
    let preflightResult = undefined;
    if (activeIssueToCheck && !params.dryRun && !isFinishedStandardRun) {
      const activePackage = this.configRepo.getActiveWorkspacePackage?.() ?? null;
      preflightResult = await this.runPreFlightCheckUseCase.execute({
        issueNumber: activeIssueToCheck, workspaceDir: workspace,
        trackerRepo: config.migration?.trackerRepo, config,
        workspacePackageName: activePackage?.name ?? null
      });
    }

    let sm: StateMachine;
    let activeMode: ExecutionMode = params.mode || MODE_STANDARD;
    if (snapshot) {
      sm = StateMachine.fromSnapshot(snapshot);
      if (isFinishedStandardRun) {
        // Nothing to do, and NOTHING to write: return before the reset/mode
        // legs can touch the checkpoint or provision a worktree.
        return {
          success: true,
          mode: MODE_STANDARD,
          currentStage: STAGE_COMPLETED,
          stateMachine: sm,
          worktree: null,
          message: NOTE_ALREADY_COMPLETED
        };
      }
      if (
        (activeMode === MODE_PLAN && (sm.currentStage === STAGE_COMPLETED || isNewIssue)) ||
        (isNewIssue && (activeMode === MODE_STANDARD || activeMode === MODE_YOLO))
      ) {
        sm.reset(activeMode, params.issue ?? sm.issue);
        if (!params.dryRun) {
          await this.stateRepo.save(sm.toSnapshot());
        }
      } else {
        if (params.mode) {
          activeMode = params.mode;
          // Defence in depth for every other mode (#278 AC-278.2): `setMode`
          // is a no-op when the mode is unchanged, so the save is skipped when
          // there is nothing to persist.
          if (sm.mode !== activeMode) {
            sm.setMode(activeMode);
            if (!params.dryRun) {
              await this.stateRepo.save(sm.toSnapshot());
            }
          }
        } else {
          activeMode = sm.mode || MODE_STANDARD;
        }
      }
    } else {
      activeMode = params.mode || MODE_STANDARD;
      sm = StateMachine.createInitial({
        mode: activeMode,
        issue: params.issue
      });
      if (!params.dryRun) {
        await this.stateRepo.save(sm.toSnapshot());
      }
    }

    // The RESOLVED checkpoint is authoritative about its own issue (issue #250).
    //
    // With the scope applied, `sm` is the checkpoint the operator's issue (or
    // the scan) named — e.g. `.agyloop/tasks/250.json` while the current branch
    // is `task/251-x`. A path/branch inference may only SUPPLY an issue for a
    // checkpoint that has none; it must never RELABEL a resolved one, or the
    // scoped file would be rewritten with someone else's issue number.
    const finalIssue = params.issue ?? sm.issue ?? effectiveIssue;
    if (finalIssue && !isNewIssue && sm.issue !== Number(finalIssue)) {
      sm.setIssue(finalIssue);
      if (!params.dryRun) {
        await this.stateRepo.save(sm.toSnapshot());
      }
    }

    await applyCleanRoomPolicy(this, sm, params.cleanRoom, params.dryRun);
    // Advisory (never blocking) for a pause that was already persisted before this
    // run. This is the single chokepoint every mode flows through, so one check
    // covers `plan`, `implement`, `yolo`, `commit` and the default loop.
    const persistedPauseAdvisory = buildPersistedPauseAdvisory(this, sm);
    const withAdvisory = (result: RunLifecycleResult): RunLifecycleResult => {
      let out = result;
      if (persistedPauseAdvisory) {
        out = { ...out, persistedPauseAdvisory };
      }
      if (preflightResult?.sandbox) {
        out = { ...out, sandboxPreflight: preflightResult.sandbox };
      }
      return out;
    };

    // Issue #604: token-budget circuit breaker at lifecycle entry, reading the
    // ledger already persisted in the checkpoint. Under-budget / ledger-free
    // runs return null and every existing mode path is untouched.
    const tokenBudgetTrip = await this.maybeTripTokenBudgetBreaker(sm, config, params);
    if (tokenBudgetTrip) {
      return withAdvisory(tokenBudgetTrip);
    }

    // If preflight check detected resume mode with PR review comments, route to STAGE_TRIAGE.
    // The predicate lives in the one lifecycle re-entry policy so this rule and
    // `GetNextActionUseCase`'s COMPLETED path can never drift apart: today's
    // condition was `isResume && (comments.length > 0 || changesRequested) && stage !== TRIAGE`,
    // which is exactly `shouldRouteToTriage({ currentStage, hasOpenReviewFeedback })`.
    // Issue #397: this dispatcher built its payload from the UNCLASSIFIED
    // preflight comments, so a YOLO/lifecycle route put the repository's own
    // summary INSIDE the payload (`commentsCount: 3`) while `next` kept it
    // outside (`commentsCount: 2`). One selector, three call sites.
    const actionableReviewComments = actionableReviewFeedback(
      preflightResult?.prReviewComments ?? []
    );
    const hasOpenReviewFeedback = Boolean(
      preflightResult &&
        preflightResult.isResume &&
        (actionableReviewComments.length > 0 || preflightResult.prHasChangesRequested)
    );

    if (preflightResult && shouldRouteToTriage({ currentStage: sm.currentStage, hasOpenReviewFeedback })) {
      if (sm.canTransition(STAGE_TRIAGE)) {
        if (actionableReviewComments.length > 0) {
          sm.setTriagePayload(actionableReviewComments.map((c) => `- [${c.author || 'Unknown'}]: ${c.body}`).join('\n'));
        }
        sm.transition(STAGE_TRIAGE, {
          note: NOTE_PAUSED_TRIAGE_GATE,
          prNumber: preflightResult.resumePrNumber,
          commentsCount: actionableReviewComments.length
        });
      } else {
        return withAdvisory({
          success: false,
          mode: activeMode,
          currentStage: sm.currentStage,
          stateMachine: sm,
          message: `Cannot transition to TRIAGE from ${sm.currentStage}`
        });
      }
      sm.pauseAtGate(GATE_TRIAGE);
      if (!params.dryRun) {
        await this.stateRepo.save(sm.toSnapshot());
      }
      return withAdvisory({
        success: true,
        mode: activeMode,
        currentStage: sm.currentStage,
        stateMachine: sm,
        pausedAtGate: GATE_TRIAGE,
        message: NOTE_PAUSED_TRIAGE_GATE
      });
    }

    if (sm.currentStage === STAGE_TRIAGE) {
      sm.pauseAtGate(GATE_TRIAGE);
      return withAdvisory({
        success: true,
        mode: activeMode,
        currentStage: sm.currentStage,
        stateMachine: sm,
        pausedAtGate: GATE_TRIAGE,
        message: NOTE_PAUSED_TRIAGE_GATE
      });
    }

    // 3. Dispatch based on operational mode
    //
    // A provider quota rejection (HTTP 429 / RESOURCE_EXHAUSTED) raised by any stage
    // use-case is a recoverable halt, not a crash: checkpoint at the
    // CIRCUIT_BREAKER gate so the next invocation resumes with full context
    // (issue #218 AC4). Every other error propagates untouched.
    try {
      // `return await` (not bare `return`): a returned promise settles OUTSIDE the
      // try block, so the rejection would bypass the quota interception below.
      switch (activeMode) {
        case MODE_PLAN:
          return withAdvisory(await runPlanMode(this, sm, params, workspace));

        case MODE_IMPLEMENT:
          return withAdvisory(
            await this.executeImplementMode(sm, params, workspace, preflightResult, snapshot)
          );

        case MODE_COMMIT:
          return withAdvisory(await runCommitMode(this, sm, params, workspace));

        case MODE_YOLO:
          return withAdvisory(await runYoloMode(this, sm, params, commitAfter, workspace, preflightResult));

        case MODE_STANDARD:
        default:
          return withAdvisory(await runStandardMode(this, sm, params, commitAfter, workspace, preflightResult));
      }
    } catch (err: unknown) {
      if (createdNewCheckpoint) {
        await rollbackRefusedNewCheckpoint(this, err);
      }
      if (!(err instanceof QuotaExhaustedError)) {
        throw err;
      }

      sm.pauseAtGate(GATE_CIRCUIT_BREAKER);
      await persistCheckpoint(this, sm, params.dryRun);

      return {
        success: false,
        mode: activeMode,
        currentStage: sm.currentStage,
        stateMachine: sm,
        pausedAtGate: GATE_CIRCUIT_BREAKER,
        quotaExhausted: true,
        message: `${err.message} ${NOTE_PAUSED_CIRCUIT_BREAKER_GATE}: state persisted.`
      };
    }
  }

  async resolveWorktree(
  sm: StateMachine,
  params: RunLifecycleParams,
  rootWorkspace: string
  ): Promise<WorktreeDescriptor | null> {
    return await resolveWorktree(this, sm, params, rootWorkspace);
  }

  /**
   * Measures the working tree against the base branch (issue #259).
   *
   * The base reference follows the same fallback chain the review path uses:
   * an explicit ref -> the inferred base branch -> 'main'.
   */
  async probeImplementationDiff(
    sm: StateMachine,
    params: RunLifecycleParams,
    workspace: string
  ): Promise<ImplementationDiff> {
    const baseRef = params.baseRef ?? params.baseBranch ?? sm.baseBranch ?? 'main';

    return this.detectImplementationDiffUseCase.execute({
      workspaceDir: workspace,
      baseRef
    });
  }

  /**
   * Implement mode: resumes execution directly from approved plan specification.
   *
   * Issue #420: this leg provisions the worktree BEFORE the plan guards run
   * inside `StartImplementationUseCase`, so a guard refusal must undo only what
   * THIS invocation created — the worktree directory, the branch and the
   * descriptor `resolveWorktree` wrote. An adopted worktree, unknown provenance
   * or a failed teardown leaves everything in place (descriptor included) so the
   * orphan stays visible; the guard's own error is always rethrown unchanged.
   *
   * The restore target is the checkpoint the run LOADED (`checkpointAtLoad`),
   * not a fresh `sm.toSnapshot()`: `execute` normalizes `mode`/`issue` before
   * dispatch, and AC3 requires a refusal to leave the values the run loaded —
   * including `updatedAt` — so the approval identity stays byte-stable.
   */
  async executeImplementMode(
    sm: StateMachine,
    params: RunLifecycleParams,
    workspace: string,
    preflightResult?: PreFlightCheckResult,
    checkpointAtLoad?: StateMachineSnapshot | null
  ): Promise<RunLifecycleResult> {
    const hadDescriptor = Boolean(sm.worktree);
    const checkpointBeforeProvisioning = checkpointAtLoad ?? sm.toSnapshot();
    const provenance =
      hadDescriptor || params.dryRun === true || params.worktree === false || !this.worktreeManager
        ? null
        : await captureWorktreeProvisioningProvenance(this, workspace);

    const worktree = await this.resolveWorktree(sm, params, workspace);
    const activeWorkspace = worktree ? worktree.worktreePath : workspace;

    let implResult: StartImplementationResult;
    try {
      implResult = await this.startImplementationUseCase.execute({
        issue: sm.issue,
        planPath: params.planPath,
        planDir: params.planDir,
        userInstructions: params.userInstructions,
        configPath: params.configPath,
        dryRun: params.dryRun,
        // Issue #247: forward the tri-state `worktree === false` (`--no-worktree`)
        // across the boundary so StartImplementationUseCase's `skipWorktree`
        // guardrail really short-circuits instead of re-provisioning through the
        // adopt path. `resolveWorktree` (above) remains the outer layer.
        noWorktree: params.worktree === false,
        workspaceDir: activeWorkspace,
        hasMergeConflicts: preflightResult?.hasMergeConflicts,
        mergeBaseBranch: preflightResult?.candidateBaseBranch,
        // Issue #514: the best-effort sync is now observable and skippable on
        // every lifecycle leg that can start implementation.
        noSync: params.noSync,
        onProgress: params.onProgress
      });
    } catch (err: unknown) {
      // Only a REFUSAL ("this plan/stage cannot start") is torn down. Provisioning
      // failures keep their own transaction teardown in `resolveWorktree`, and a
      // quota halt is intercepted one level up.
      if (
        (err instanceof ValidationError || err instanceof InvalidTransitionError) &&
        !hadDescriptor &&
        worktree &&
        provenance
      ) {
        const cleanup = await discardProvisionedWorktree(this, worktree, provenance, workspace);
        for (const warning of cleanup.warnings) {
          params.onProgress?.(warning);
        }
        if (cleanup.removed) {
          try {
            await this.stateRepo.save(checkpointBeforeProvisioning);
          } catch {
            params.onProgress?.(
              `The worktree was removed, but the checkpoint could not be restored: ${this.stateRepo.getStateFilePath()}. It may still describe the removed worktree.`
            );
          }
        }
      }

      // The guard's own refusal, never a cleanup error (#420 AC4).
      throw err;
    }

    return {
      success: true,
      mode: MODE_IMPLEMENT,
      currentStage: implResult.stateMachine.currentStage,
      stateMachine: implResult.stateMachine,
      implementationResult: implResult,
      worktree,
      message: worktree
        ? `Implementation isolated in worktree: ${worktree.worktreePath}`
        : 'Implementation ready for code modifications.'
    };
  }

  /**
   * The ONE worktree-decision block for the gated modes
   * (issue #441: was written twice across YOLO and standard mode, moved verbatim).
   *
   * Issue #301: only a leg that actually STARTS implementation provisions.
   * A gated mode's re-entry (e.g. a YOLO re-run at REVIEW/COMMIT) honours the
   * descriptor already on the checkpoint instead of creating a second worktree.
   * The default/implement-mode leg keeps its own call — not in scope.
   */
  async resolveWorktreeAndActiveWorkspace(
    sm: StateMachine,
    params: RunLifecycleParams,
    workspace: string,
    mode: ExecutionMode
  ): Promise<{
    worktree: WorktreeDescriptor | null;
    activeWorkspace: string;
    hadDescriptor: boolean;
  }> {
    const hadDescriptor = Boolean(sm.worktree);
    const provision = shouldProvisionWorktree(this, sm.currentStage, mode);
    const worktree = provision
      ? await this.resolveWorktree(sm, params, workspace)
      : (sm.worktree ?? null);
    const activeWorkspace = worktree ? worktree.worktreePath : workspace;
    return { worktree, activeWorkspace, hadDescriptor };
  }

  /**
   * The ONE implementation-start leg with teardown-on-refusal
   * (issue #441: was written twice across YOLO and standard mode, moved verbatim).
   *
   * Issue #301: a worktree provisioned by THIS leg is torn down when the leg
   * fails (a bad plan, a missing approved plan), so the failed run leaves no
   * orphan worktree DIRECTORY behind. The branch it created is NOT deleted
   * (issue #420: only the implement-mode leg has provenance-aware branch
   * cleanup). The leg's own error is what the operator sees — never the cleanup.
   *
   * `forwardUserInstructions` preserves the one deliberate behavioural asymmetry
   * between the modes (AC4): YOLO keeps omitting `userInstructions` from
   * `StartImplementationUseCase`; standard mode still forwards it. The key order
   * and the values of every other entry are the mode's own, verbatim.
   */
  async startImplementationWithTeardownGuard(
    sm: StateMachine,
    params: RunLifecycleParams,
    activeWorkspace: string,
    workspace: string,
    hadDescriptor: boolean,
    worktree: WorktreeDescriptor | null,
    preflightResult: PreFlightCheckResult | undefined,
    forwardUserInstructions: boolean
  ): Promise<StartImplementationResult> {
    // Issue #301: the teardown below runs ONLY when the leg THROWS — a refusal
    // (a bad plan) must not leave an orphan worktree DIRECTORY behind.
    try {
      return await this.startImplementationUseCase.execute({
        issue: sm.issue,
        planPath: params.planPath,
        planDir: params.planDir,
        // YOLO keeps OMITTING `userInstructions` (AC4); only standard mode
        // forwards it into the implementer prompt.
        ...(forwardUserInstructions ? { userInstructions: params.userInstructions } : {}),
        configPath: params.configPath,
        dryRun: params.dryRun,
        // Issue #247: forward the tri-state `worktree === false` (`--no-worktree`)
        // across the boundary so StartImplementationUseCase's `skipWorktree`
        // guardrail really short-circuits instead of re-provisioning through the
        // adopt path. `resolveWorktree` (above) remains the outer layer.
        noWorktree: params.worktree === false,
        workspaceDir: activeWorkspace,
        hasMergeConflicts: preflightResult?.hasMergeConflicts,
        mergeBaseBranch: preflightResult?.candidateBaseBranch,
        // Issue #514: the best-effort sync is now observable and skippable on
        // every lifecycle leg that can start implementation.
        noSync: params.noSync,
        onProgress: params.onProgress
      });
    } catch (err: unknown) {
      if (!hadDescriptor && worktree) {
        await teardownWorktree(this, worktree, workspace);
        try {
          sm.setWorktree(null);
          await this.stateRepo.save(sm.toSnapshot());
        } catch {
          // Best effort: the run fails with the leg's own error.
        }
      }
      throw err;
    }
  }

  /**
   * The ONE implementation-evidence probe + `probeError` verdict guard shared by
   * the gated modes (issue #441: was written twice, moved verbatim).
   *
   * The probe answers exactly one question — "is there an implementation?" —
   * and that question is only meaningful at the IMPLEMENT -> QUALITY_GATE
   * boundary. YOLO runs it ONLY when the checkpoint is at IMPLEMENT
   * (`probeOnlyAtImplementStage`); a re-run of the gates from
   * QUALITY_GATE/COMMIT/COMPLETED answers it implicitly and yields a null diff.
   * Standard probes unconditionally inside its own IMPLEMENT block.
   *
   * A verdict that carries a `probeError` is NOT a verdict: the probe could
   * not read the tree (no git, not a repository, an unreadable directory).
   * The run then keeps its pre-existing behaviour instead of parking on an
   * absence of information.
   */
  async probeImplementationDiffForStage(
    sm: StateMachine,
    params: RunLifecycleParams,
    activeWorkspace: string,
    probeOnlyAtImplementStage: false
  ): Promise<{ implementationDiff: ImplementationDiff; implementationVerdict: ImplementationDiff | null }>;
  async probeImplementationDiffForStage(
    sm: StateMachine,
    params: RunLifecycleParams,
    activeWorkspace: string,
    probeOnlyAtImplementStage: true
  ): Promise<{
    implementationDiff: ImplementationDiff | null;
    implementationVerdict: ImplementationDiff | null;
  }>;
  async probeImplementationDiffForStage(
    sm: StateMachine,
    params: RunLifecycleParams,
    activeWorkspace: string,
    probeOnlyAtImplementStage: boolean
  ): Promise<{
    implementationDiff: ImplementationDiff | null;
    implementationVerdict: ImplementationDiff | null;
  }> {
    const implementationDiff =
      probeOnlyAtImplementStage && sm.currentStage !== STAGE_IMPLEMENT
        ? null
        : await this.probeImplementationDiff(sm, params, activeWorkspace);

    const implementationVerdict =
      implementationDiff !== null && implementationDiff.probeError === null
        ? implementationDiff
        : null;

    return { implementationDiff, implementationVerdict };
  }

  /**
   * The ONE quality-gate invocation shared by the gated modes
   * (issue #441: was written twice, byte-identical). The stage-gating,
   * VACUOUS handling and fail-returns stay per-mode.
   */
  async runStageQualityGate(
    sm: StateMachine,
    params: RunLifecycleParams,
    activeWorkspace: string,
    implementationVerdict: ImplementationDiff | null
  ): Promise<QualityGateRunResult> {
    // B. Quality Gates
    return this.runQualityGateUseCase.execute({
      issue: sm.issue,
      planPath: params.planPath ?? sm.planPath,
      planDir: params.planDir,
      commands: params.commands,
      timeoutSeconds: params.timeoutSeconds,
      dryRun: params.dryRun,
      configPath: params.configPath,
      workspaceDir: activeWorkspace,
      implementationDiff: implementationVerdict
    });
  }

  /**
   * The ONE gate-failure policy read and circuit-breaker trip check shared by
   * the gated modes (issue #441: was written twice, byte-identical except the
   * surrounding mode).
   *
   * The VACUOUS branch (per-mode message constants) STAYS in each mode and
   * precedes this call exactly as today: a VACUOUS verdict is a REFUSAL, not a
   * failure, so it must never consume a gate retry — least of all trip the
   * circuit breaker (issue #259).
   *
   * The retry limit is honoured from the ACTIVE workspace's config (`cwd` is
   * load-bearing for issue #425), the trip comparison stays the seeded
   * `implementToGateLoops` counter against the configured limit, and
   * `handleCircuitBreakerTrip` keeps its abort/warn/pause-for-human contract.
   *
   * Returns `null` when the counter is under the limit; each mode then keeps
   * assembling its own fail-return, unchanged.
   */
  /**
   * Token-budget enforcement shared with `RecordTokenUsageUseCase` (issue #604).
   *
   * Reads cumulative measured tokens from the checkpoint ledger; strictly
   * greater than `circuitBreakers.tokenBudgetThreshold` trips. Delegates to
   * `handleCircuitBreakerTrip` so `abort` throws, `warn` returns a `[WARNING]`
   * result and `pause_for_human` persists `GATE_CIRCUIT_BREAKER`.
   */
  async maybeTripTokenBudgetBreaker(
    sm: StateMachine,
    config: CodeLoopConfig,
    params: RunLifecycleParams
  ): Promise<RunLifecycleResult | null> {
    const assessment = assessTokenBudget(sm.cumulativeTokens, config.circuitBreakers);
    if (!assessment.exceeded) {
      return null;
    }
    return this.handleCircuitBreakerTrip(
      sm,
      CB_BREAKER_TOKEN_BUDGET,
      assessment.threshold,
      assessment.cumulativeTokens,
      assessment.actionOnTrip,
      assessment.message,
      params.dryRun
    );
  }

  async maybeTripGateBreaker(
    sm: StateMachine,
    params: RunLifecycleParams,
    activeWorkspace: string
  ): Promise<RunLifecycleResult | null> {
    const config = this.configRepo.loadConfig({ customPath: params.configPath, cwd: activeWorkspace });
    const maxRetries = config.circuitBreakers?.maxGateRetries ?? DEFAULT_CB_MAX_GATE_RETRIES;
    const actionOnTrip = config.circuitBreakers?.actionOnTrip ?? CB_ACTION_PAUSE_FOR_HUMAN;

    if (sm.implementToGateLoops >= maxRetries) {
      return this.handleCircuitBreakerTrip(
        sm,
        'qualityGateRetries',
        maxRetries,
        sm.implementToGateLoops,
        actionOnTrip,
        'Quality gates failed repeatedly.',
        params.dryRun
      );
    }

    return null;
  }

  /**
   * The ONE AI-review invocation params block shared by the gated modes
   * (issue #441: was written twice, byte-identical). Each mode's
   * review stage-gating guard stays in the mode code.
   */
  async runStageReview(
    sm: StateMachine,
    params: RunLifecycleParams,
    activeWorkspace: string
  ): Promise<RunReviewResult> {
    // C. AI PR Review
    return this.runReviewUseCase.execute({
      issue: sm.issue,
      planPath: params.planPath ?? sm.planPath,
      planDir: params.planDir,
      standardsPath: params.standardsPath,
      userInstructions: params.userInstructions,
      workingDiff: params.workingDiff,
      reviewOutput: params.reviewOutput,
      staged: params.staged,
      baseRef: params.baseRef,
      dryRun: params.dryRun,
      configPath: params.configPath,
      interactive: params.interactive,
      workspaceDir: activeWorkspace
    });
  }

  async handleCircuitBreakerTrip(
    sm: StateMachine,
    breaker: string,
    limit: number,
    actual: number,
    action: string,
    extraMessage?: string,
    dryRun?: boolean
  ): Promise<RunLifecycleResult> {
    const baseMsg = `Circuit breaker '${breaker}' tripped: exceeded limit ${limit} (actual: ${actual}).`;
    const fullMsg = extraMessage ? `${baseMsg} ${extraMessage}` : baseMsg;

    if (action === CB_ACTION_ABORT) {
      throw new CircuitBreakerTrippedError(breaker, limit, actual, action, fullMsg);
    }

    if (action === CB_ACTION_WARN) {
      return {
        success: false,
        mode: sm.mode,
        currentStage: sm.currentStage,
        stateMachine: sm,
        message: `[WARNING] ${fullMsg}`
      };
    }

    // Default: pause_for_human.
    // The pause MUST be persisted (issue #218 AC4): an in-memory pause alone leaves
    // `pausedAtGate: null` on disk, so the next invocation restarts the stage from
    // scratch with no context.
    sm.pauseAtGate(GATE_CIRCUIT_BREAKER);
    await persistCheckpoint(this, sm, dryRun);

    return {
      success: false,
      mode: sm.mode,
      currentStage: sm.currentStage,
      stateMachine: sm,
      pausedAtGate: GATE_CIRCUIT_BREAKER,
      message: `${fullMsg} ${NOTE_PAUSED_CIRCUIT_BREAKER_GATE}: state persisted — re-run after the blocking condition clears.`
    };
  }
}
