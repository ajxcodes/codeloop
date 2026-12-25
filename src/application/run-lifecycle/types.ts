import type { PreFlightCheckResult, EtherPreflightSummary, CleanRoomPolicy } from '../../domain';
import type { EtherSandboxService } from '../ether-sandbox-service';
import type { VisualParityService } from '../visual-parity-service';
import { ExecutionMode, GateCommandDefinition, StageName, StateMachine, GATE_APPROVAL, GATE_COMMIT, GATE_TRIAGE, GATE_CIRCUIT_BREAKER, WorktreeDescriptor } from '../../domain';
import { StartPlanningResult, StartPlanningUseCase } from '../start-planning';
import { StartImplementationResult, StartImplementationUseCase } from '../start-implementation';
import { QualityGateRunResult, RunQualityGateUseCase } from '../run-quality-gate';
import { RunReviewResult, RunReviewUseCase } from '../run-review';
import { DraftCommitResult, DraftCommitUseCase } from '../draft-commit';
import { ExecuteCommitResult, ExecuteCommitUseCase } from '../execute-commit';
import { ImplementationDiff, DetectImplementationDiffUseCase } from '../detect-implementation-diff';
import { StateRepository, ConfigRepository, PlanGeneratorPort, GitHubGateway, CommandExecutorPort, BuildDetectorPort, StandardsRepository, CritiquePort, CritiqueInstallerPort, ConfirmationPromptPort, WorktreeManagerPort, SourceFileReaderPort, GateReportRepositoryPort } from '../../ports';
import { RunPreFlightCheckUseCase } from '../run-preflight-check';
import { InferBaseBranchUseCase } from '../infer-base-branch';

export interface RunLifecycleParams {
  readonly mode?: ExecutionMode;
  readonly issue?: number | string | null;
  readonly title?: string | null;
  readonly type?: string | null;
  readonly commitAfter?: boolean;
  /**
   * Open the delivery PR from the tool (issue #315, AC-22/AC-25). Forwarded to
   * `ExecuteCommitUseCase`; `yolo --commit-after` implies it, because a hands-off
   * run that stops one step short of delivery is not hands-off.
   */
  readonly createPr?: boolean;
  readonly yes?: boolean;
  readonly staged?: boolean;
  readonly message?: string | null;
  readonly dryRun?: boolean;
  readonly configPath?: string | null;
  /**
   * The repository the WHOLE run is bound to (issue #425): the checkpoint
   * directory *and* the provisioning / measurement / gate cwd. Every path the
   * lifecycle derives — config load, pre-flight, plan scaffolding, the worktree,
   * the baseline measurement, the diff and the gate — comes from this one value.
   * Omitted means the process's current directory, which is today's behaviour
   * for a caller that has no `--workspace`.
   */
  readonly workspaceDir?: string;
  readonly workingDiff?: string | null;
  readonly commands?: readonly string[] | readonly GateCommandDefinition[];
  readonly timeoutSeconds?: number;
  readonly baseRef?: string;
  readonly baseBranch?: string;
  readonly standardsPath?: string | null;
  readonly planPath?: string | null;
  readonly planDir?: string | null;
  readonly userInstructions?: string | null;
  /**
   * The dispatched Reviewer subagent's verdict block (issue #269).
   *
   * Forwarded to `RunReviewUseCase` as `reviewOutput` — the domain's chosen
   * seam for "the reviewer's verdict". Omitted, the behaviour is byte-identical
   * to today (the critique-based Tier 1 review, or the #236 advisory
   * fail-open).
   */
  readonly reviewOutput?: string | null;
  readonly interactiveCommit?: boolean;
  /**
   * False when no human can answer prompts (non-TTY, `--json`). Threaded into the
   * stage use cases that own a prompt so a non-interactive run never blocks
   * (issue #218 AC6). Omitted means interactive.
   */
  readonly interactive?: boolean;
  readonly worktree?: boolean;
  readonly step?: boolean;
  /**
   * Explicit operator opt-in that bypasses the DISCOVERY RCA park (issue #237).
   * Threaded into `StartPlanningUseCase` and enforced by
   * `resolveDiscoveryReentry`; recorded in history metadata so a bypassed RCA
   * gate stays auditable. Without it, re-entering a DISCOVERY checkpoint whose
   * report does not yet carry RCA evidence parks instead of advancing.
   */
  readonly skipDiscovery?: boolean;
  /**
   * Issue #514 AC3, issue #533: skip the best-effort collector sync that
   * precedes implementation or planning. Threaded to every
   * `StartImplementationUseCase.execute` and `StartPlanningUseCase.execute`
   * call site so `codeloop implement --no-sync` and `codeloop plan --no-sync`
   * really have an effect.
   */
  readonly noSync?: boolean;
  /** Explicit opt-out of configured inbound ingest (issue #609). */
  readonly noIngest?: boolean;
  /** Explicit opt-out of the INTERVIEW gate (issue #610). */
  readonly skipInterview?: boolean;
  /**
   * Per-task clean-room input restriction policy (issue #614). Persisted to
   * the checkpoint and ledger by `RunLifecycleUseCase.execute` before mode
   * dispatch; absent means no policy.
   */
  readonly cleanRoom?: CleanRoomPolicy | null;
  readonly onProgress?: (message: string) => void;
}

/**
 * Non-blocking notice about a gate pause that was already on disk when this run
 * started (typically a CIRCUIT_BREAKER halt persisted by a previous invocation).
 *
 * Typed on the result instead of `console.warn`-ed from here so the application
 * layer stays free of I/O policy and the presentation layer owns *where* the
 * notice goes — the breaker diagnostic is contractually stderr-only, and
 * stdout may be parsed by `--json` consumers.
 */
export interface PersistedPauseAdvisory {
  /** Gate name recorded on the loaded checkpoint. */
  readonly gate: string;
  /** ISO instant the pause was recorded; null for a timestamp-less checkpoint. */
  readonly pausedAtTimestamp: string | null;
  /** Fully-qualified command that actually clears the pause. */
  readonly resumeCommand: string;
  /** Operator-facing text, including gate, timestamp and the resume command. */
  readonly message: string;
}

export interface RunLifecycleResult {
  readonly success: boolean;
  readonly mode: ExecutionMode;
  readonly currentStage: StageName;
  readonly stateMachine: StateMachine;
  readonly pausedAtGate?: typeof GATE_APPROVAL | typeof GATE_COMMIT | typeof GATE_TRIAGE | typeof GATE_CIRCUIT_BREAKER | null;
  /**
   * Set when the checkpoint loaded at the start of the run was already paused at a
   * gate. ADVISORY ONLY — the run proceeds and the exit path is unchanged.
   */
  readonly persistedPauseAdvisory?: PersistedPauseAdvisory;
  /**
   * True when the halt was caused by provider quota exhaustion rather than a
   * retry-count circuit breaker. Lets the CLI pick a distinguishable exit code.
   */
  readonly quotaExhausted?: boolean;
  readonly planResult?: StartPlanningResult;
  readonly implementationResult?: StartImplementationResult;
  readonly qualityGateResult?: QualityGateRunResult;
  readonly reviewResult?: RunReviewResult;
  readonly draftCommitResult?: DraftCommitResult;
  readonly executeCommitResult?: ExecuteCommitResult;
  readonly worktree?: WorktreeDescriptor | null;
  readonly message?: string;
  /**
   * True when the run parked because NO implementation was detected (issue
   * #259). The stage stayed at IMPLEMENT: no transition happened, nothing was
   * reverted, and no gate command was executed.
   */
  readonly implementationHalted?: boolean;
  /**
   * The implementation-evidence verdict the run was given (issue #259). It is
   * the operator-facing diagnostic for the park and the `--json` payload for
   * machine consumers.
   */
  readonly implementationDiff?: ImplementationDiff | null;
  /**
   * True when the plan the run was given carries NO implementation steps —
   * the tool's own blank scaffold (issue #259, S10). The fast-path never
   * dispatches the planner, so its plan IS the scaffold; a directive that
   * points at an empty plan is a false instruction, so the park suppresses it
   * and names the plan instead.
   */
  readonly implementationPlanEmpty?: boolean;
  /**
   * How many blank-plan parks have been recorded for this checkpoint
   * (issue #267). 1 on the first park, 2+ on a repeat, so the CLI can say
   * "attempt N, still blank" instead of repeating the same text.
   */
  readonly implementationPlanParkCount?: number;
  /** Optional additive Ether pre-flight diagnostics (issue #608). */
  readonly sandboxPreflight?: EtherPreflightSummary;
}

export interface RunLifecycleDependencies {
  readonly stateRepo: StateRepository;
  readonly configRepo: ConfigRepository;
  readonly planGenerator: PlanGeneratorPort;
  readonly githubGateway: GitHubGateway;
  readonly commandExecutor: CommandExecutorPort;
  readonly buildDetector?: BuildDetectorPort;
  readonly standardsRepo?: StandardsRepository;
  readonly critique?: CritiquePort;
  readonly aiReviewer?: CritiquePort;
  readonly critiqueInstaller?: CritiqueInstallerPort;
  readonly confirmationPrompt?: ConfirmationPromptPort;
  readonly startPlanningUseCase?: StartPlanningUseCase;
  readonly startImplementationUseCase?: StartImplementationUseCase;
  readonly runQualityGateUseCase?: RunQualityGateUseCase;
  readonly runReviewUseCase?: RunReviewUseCase;
  readonly draftCommitUseCase?: DraftCommitUseCase;
  readonly executeCommitUseCase?: ExecuteCommitUseCase;
  readonly worktreeManager?: WorktreeManagerPort;
  /**
   * The Test Register's pinned-test reader (issue #432). Optional so existing
   * callers compile; the CLI wires it, so a real `implement` resolves a pin.
   */
  readonly sourceFileReader?: SourceFileReaderPort;
  readonly runPreFlightCheckUseCase?: RunPreFlightCheckUseCase;
  readonly inferBaseBranchUseCase?: InferBaseBranchUseCase;
  /**
   * The implementation-evidence probe (issue #259). Injectable so a caller can
   * drive the park deterministically without a real git repository.
   */
  readonly detectImplementationDiffUseCase?: DetectImplementationDiffUseCase;
  /**
   * The gate evidence channel (issue #284). Optional; injected by the CLI
   * composition root so an in-process gate run files the same record a
   * dispatched gate files.
   */
  readonly gateReportRepo?: GateReportRepositoryPort;
  /** Thin Ether sandbox provider integration (issue #608). */
  readonly etherSandboxService?: EtherSandboxService;
  /** Optional visual-parity check (issue #613). */
  readonly visualParityService?: VisualParityService;
}

/**
 * "Did this invocation create it?" evidence captured BEFORE provisioning
 * (issue #420).
 *
 * `createWorktree` can CREATE or ADOPT a worktree, and the descriptor does not
 * say which, so the pre-provisioning worktree list plus the pre-provisioning
 * local branch list are the only reliable provenance evidence.
 *
 * #426: `null` means the probe did not answer — never "nothing existed". `[]` is
 * a valid, TRUSTED answer ("a successful read found nothing") and only comes
 * from `probeProvisioningState`, never from the `[]`-on-failure readers.
 */
export interface WorktreeProvisioningProvenance {
  /** `null` = the probe did not answer; provenance is UNKNOWN, never assume new. */
  readonly existingWorktreePaths: readonly string[] | null;
  /** `null` = unknown; the worktree may still be removed, the branch must not. */
  readonly existingBranches: readonly string[] | null;
}

export interface ProvisionedWorktreeCleanup {
  readonly removed: boolean;
  readonly warnings: readonly string[];
}

/**
 * The lifecycle surface the extracted per-mode / per-phase helpers drive.
 *
 * `RunLifecycleUseCase` satisfies it structurally, so a moved helper receives
 * the live use case (never a copy) and the pinned single-invocation literals
 * stay in the use case that owns them (issue #547).
 */
export interface LifecycleModeRunner {
  readonly confirmationPrompt?: ConfirmationPromptPort;
  readonly draftCommitUseCase: DraftCommitUseCase;
  readonly executeCommitUseCase: ExecuteCommitUseCase;
  readonly inferBaseBranchUseCase?: InferBaseBranchUseCase;
  maybeTripGateBreaker( sm: StateMachine, params: RunLifecycleParams, activeWorkspace: string ): Promise<RunLifecycleResult | null>;
  readonly planGenerator: PlanGeneratorPort;
  probeImplementationDiffForStage( sm: StateMachine, params: RunLifecycleParams, activeWorkspace: string, probeOnlyAtImplementStage: false ): Promise<{ implementationDiff: ImplementationDiff; implementationVerdict: ImplementationDiff | null }>;
  probeImplementationDiffForStage( sm: StateMachine, params: RunLifecycleParams, activeWorkspace: string, probeOnlyAtImplementStage: true ): Promise<{ implementationDiff: ImplementationDiff | null; implementationVerdict: ImplementationDiff | null; }>;
  probeImplementationDiffForStage( sm: StateMachine, params: RunLifecycleParams, activeWorkspace: string, probeOnlyAtImplementStage: boolean ): Promise<{ implementationDiff: ImplementationDiff | null; implementationVerdict: ImplementationDiff | null; }>;
  resolveWorktreeAndActiveWorkspace( sm: StateMachine, params: RunLifecycleParams, workspace: string, mode: ExecutionMode ): Promise<{ worktree: WorktreeDescriptor | null; activeWorkspace: string; hadDescriptor: boolean; }>;
  runStageQualityGate( sm: StateMachine, params: RunLifecycleParams, activeWorkspace: string, implementationVerdict: ImplementationDiff | null ): Promise<QualityGateRunResult>;
  runStageReview( sm: StateMachine, params: RunLifecycleParams, activeWorkspace: string ): Promise<RunReviewResult>;
  startImplementationWithTeardownGuard( sm: StateMachine, params: RunLifecycleParams, activeWorkspace: string, workspace: string, hadDescriptor: boolean, worktree: WorktreeDescriptor | null, preflightResult: PreFlightCheckResult | undefined, forwardUserInstructions: boolean ): Promise<StartImplementationResult>;
  readonly startPlanningUseCase: StartPlanningUseCase;
  readonly stateRepo: StateRepository;
  readonly worktreeManager?: WorktreeManagerPort;
}
