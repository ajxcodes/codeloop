import {
  StageFinding,
  StateMachine,
  TriageEvidence,
  TriageEvidenceSerialized,
  TriageProposalSerialized
} from '../../domain';
import { BuildDetectorPort, CiPollerPort, CommandExecutorPort, GateReportRepositoryPort, GitHubGateway, PlanGeneratorPort, StateRepository, WorkspaceMutationProbePort } from '../../ports';
import type { ImplementationProbe } from '../detect-implementation-diff';
import { ResolveSubagentUseCase } from '../resolve-subagent';
import type { CodeLoopConfig } from '../../ports';
import type { EtherSandboxService } from '../ether-sandbox-service';

export interface GetNextActionParams {
  readonly workspaceDir?: string;
  readonly configPath?: string | null;
  readonly issue?: number | string | null;
  /**
   * Explicit opt-in (issue #237). Only this flag authorises `next` to destroy a
   * COMPLETED checkpoint: `reset()` it and re-open at DISCOVERY. Without it,
   * `next` on a COMPLETED checkpoint is a pure read plus at most the
   * TRIAGE route that open PR review feedback justifies.
   */
  readonly restart?: boolean;
  /**
   * Preview without writing (issue #301, absorbing #304). Honoured: the reads
   * run, every suppressed write is declared in `wouldWrite`, and the
   * checkpoint is never touched.
   */
  readonly dryRun?: boolean;
  /** Deterministic clock override for lease acquisition/expiry (issue #606). */
  readonly now?: string;
}

/** Additive lease metadata projected on `next --json` (issue #606). */
export interface StageLeaseView {
  readonly leaseId: string;
  readonly stage: string;
  readonly role: string;
  readonly attempt: number;
  readonly acquiredAt: string;
  readonly expiresAt: string;
  readonly ttlSeconds: number;
  readonly expiresInSeconds: number;
}

/** Additive machine-readable AWAIT_CI poll/Critique outcome (issue #601). */
export interface CiOutcomeView {
  readonly status: string;
  readonly outcome: string | null;
  readonly pollJobId: string | null;
  readonly pollStatus: string | null;
  readonly critiqueStatus: string | null;
  readonly critiqueOutcome: string | null;
  readonly failedChecks: readonly string[];
  readonly actionableCritiqueCount: number;
  readonly skippedCritiqueCount: number;
}

/**
 * Result of probing the task for unaddressed TRIAGE evidence (issue #573).
 *
 * Fields are `readonly` and the shape is internal to this use case: it carries
 * only what the TRIAGE route needs, and it exists so `detectTriageEvidence`
 * can fail closed (return `null`) without a sentinel "no evidence" object that
 * a caller could mistake for evidence.
 */
export interface TriageEvidenceDetection {
  readonly prNumber: number | null;
  /** The actionable, unseen evidence that routes the pipeline to TRIAGE. */
  readonly evidence: readonly TriageEvidence[];
  /** Every current (non-stale) evidence record, covered keys included. */
  readonly detected: readonly TriageEvidence[];
  /** The actionable unseen PR-comment count (the legacy `commentsCount`). */
  readonly commentCount: number;
  /** One summary line per actionable evidence item. */
  readonly payload: string;
  /** The OPEN PR head SHA the detection was measured against (issue #578). */
  readonly headSha?: string | null;
}

/**
 * The DISCOVERY report state projected into the directive (issue #320).
 *
 * Internal to this use case: it is the one scored artefact the directive both
 * reports and (as a path) hands to the discovery prompt, so the operator can
 * tell "keep dispatching discovery" from "advance with `codeloop plan`".
 */
export interface DiscoveryReportState {
  readonly populated: boolean;
  /** The discovery-shaped document that was read; null when none resolved. */
  readonly path: string | null;
  /** `DiscoveryReport.describeMissingEvidence()` when blank; null otherwise. */
  readonly missingEvidence: string | null;
}

export interface SubagentInvocationItem {
  readonly TypeName: string;
  readonly Role: string;
  readonly Model: string;
  readonly Workspace: string;
  readonly Prompt: string;
  /** Resolved runner hops, present only when routing is configured (additive). */
  readonly Route?: readonly { readonly Runner: string; readonly Model: string }[];
}

export interface SubagentInvocationPayload {
  readonly Subagents: readonly SubagentInvocationItem[];
}

export interface NextActionResult {
  readonly currentStage: string;
  readonly nextStage: string;
  /**
   * The KIND of action this directive asks for (issue #337).
   *
   * - `subagent`: a subagent may be dispatched now — the only actionable kind;
   * - `human_gate`: the pipeline waits on a person;
   * - `advance`: the stage's completion condition is MET; run the named
   *   command yourself (no payload, no dispatch);
   * - `completed` / `preflight`: idle and pre-flight reports, nothing to run.
   */
  readonly actionType: 'subagent' | 'human_gate' | 'completed' | 'preflight' | 'advance' | 'wait';
  /** Seconds until the next CI check poll (issue #575, `actionType: 'wait'`). */
  readonly retryAfterSeconds?: number;
  /** A visible warning (e.g. CI watch timeout, issue #575). */
  readonly warning?: string;
  readonly role?: string;
  readonly title: string;
  readonly description: string;
  readonly worktreePath?: string | null;
  readonly baseBranch?: string | null;
  readonly taskBranch?: string | null;
  readonly invocationPayload?: SubagentInvocationPayload | null;
  readonly humanSummary: string;
  /**
   * The recorded re-dispatch count for the current REVIEW round (issue #272).
   * Additive and optional; populated on every REVIEW return.
   */
  readonly reviewDispatchCount?: number;
  /**
   * The recorded re-dispatch count for the current DISCOVERY stage (issue #292).
   */
  readonly discoveryDispatchCount?: number;
  /** The recorded re-dispatch count for the current PLAN stage (issue #292). */
  readonly planDispatchCount?: number;
  /**
   * The recorded re-dispatch count for the current IMPLEMENT stage
   * (issue #327). Additive and optional; populated only at IMPLEMENT.
   */
  readonly implementationDispatchCount?: number;
  /**
   * Whether an implementation diff exists in the task worktree (issue #327).
   *
   * `true` / `false` only when the existing `detectImplementationDiff` probe
   * could measure the tree; `null` means unverified (absent probe, unreadable
   * tree, or an unmeasurable branch diff). Never inferred from a failed read.
   */
  readonly implementationPresent?: boolean | null;
  /**
   * The DISCOVERY report state (issue #320).
   *
   * `next` used to render a static completion condition and never read the RCA,
   * so a blank and a populated report produced byte-identical directives. These
   * three values project the SAME scored report the gate uses; they are absent
   * when no `PlanGeneratorPort` is injected (nothing to verify).
   */
  readonly discoveryReportPopulated?: boolean;
  /** The discovery-shaped document that was read; null when none resolved. */
  readonly discoveryReportPath?: string | null;
  /** `DiscoveryReport.describeMissingEvidence()` when blank; null otherwise. */
  readonly discoveryReportMissingEvidence?: string | null;
  /**
   * Whether THIS gate round's evidence is filed (issue #337).
   *
   * Present only at QUALITY_GATE when a `GateReportRepositoryPort` was
   * injected: `true` when the loaded block certifies the checkpoint's current
   * round (the same formula `transition REVIEW` uses), `false` when nothing (or
   * only a stale block) is on record. Omitted when the evidence could not be
   * measured.
   */
  readonly gateEvidenceFiled?: boolean;
  /** True when the IMPLEMENT directive is the PLANNER because the plan is blank. */
  readonly planBlank?: boolean;
  /**
   * The recorded provenance of the last review verdict (issues #297/#303).
   * Additive and optional; populated on the COMMIT return only, so `next --json`
   * can audit `critique-report` vs `skipped` vs `reviewer-output`.
   */
  readonly lastReviewSource?: string | null;
  readonly lastReviewCritiqueVerified?: boolean;
  /**
   * The review round whose remediation is attached to the IMPLEMENT prompt
   * (issue #313).
   *
   * Present ONLY when the latest recorded review asked for changes and its
   * remediation block was rendered; `null` when the round number was not
   * recorded. Purely additive: absent from every other directive.
   */
  readonly reviewRemediationRound?: number | null;
  /**
   * True when this read was a `--dry-run` preview (issue #301).
   *
   * Always present: a query that can write must state whether it did.
   */
  readonly dryRun: boolean;
  /**
   * The checkpoint writes this read would have made, in operator language.
   *
   * Empty on a real read; populated on a `--dry-run` preview so the operator
   * sees exactly what the write set is (#301, absorbing #304).
   */
  readonly wouldWrite: readonly string[];
  /**
   * Writes measured OUTSIDE the stage's sanctioned scope (issue #389).
   *
   * Present only when a `WorkspaceMutationProbePort` was injected AND it
   * measured at least one change; the key is ABSENT (never `[]`) otherwise, so
   * consumers that gate on key presence keep working — the same contract as
   * `implementationPresent` / `discoveryReportPopulated`.
   */
  readonly stageFindings?: readonly StageFinding[];
  /**
   * The checkpoint's source-tagged TRIAGE evidence records (issue #573).
   * Additive: carried on every directive as serialized records so `next --json`
   * exposes source/key/summary without changing existing fields.
   */
  readonly triageEvidence?: readonly TriageEvidenceSerialized[];
  /** Pending unapproved triage proposal, when one awaits human approval (#574). */
  readonly pendingProposal?: TriageProposalSerialized | null;
  /** The currently held stage lease for this directive (issue #606). */
  readonly lease?: StageLeaseView | null;
  /** True when an expired lease was reclaimed during this read (issue #606). */
  readonly leaseReclaimed?: boolean;
  /** Recovery diagnostics carried on lease reclaim (issue #606). */
  readonly selfCorrectionPayload?: string | null;
  /** Abandonment count for the current stage round (issue #606). */
  readonly leaseAbandonCount?: number;
  /** Additive CI/Critique outcome on AWAIT_CI directives (issue #601). */
  readonly ciOutcome?: CiOutcomeView;
}

/**
 * A directive as built by the use case internals. The public `execute()` adds
 * the read/write contract (`dryRun`, `wouldWrite`), so every internal return
 * is free of bookkeeping and the contract is impossible to omit.
 */
export type DirectiveResult = Omit<NextActionResult, 'dryRun' | 'wouldWrite'>;

/**
 * The resolved read context every extracted stage-directive builder receives.
 *
 * The builders are pure functions of this context: none of them may write a
 * checkpoint — the write contract stays in \`buildDirective\` (issue #547).
 */
export interface StageDirectiveContext {
  readonly sm: StateMachine;
  readonly config: CodeLoopConfig;
  readonly cwd: string;
  readonly activeIssue: number | null;
  readonly baseBranch: string;
  readonly taskBranch: string | null;
  readonly worktreePath: string | null;
  readonly writesEnabled: boolean;
  readonly wouldWrite: string[];
  /** Lease-recovery diagnostics appended when a lease is reclaimed (#606). */
  readonly leaseRecoveryPayload?: string | null;
  /** Optional Ether sandbox service for dispatched gate guidance (#608). */
  readonly etherSandboxService?: EtherSandboxService;
}

/**
 * The use-case surface the extracted builders drive. \`GetNextActionUseCase\`
 * satisfies it structurally, so a builder receives the live use case and no
 * dependency is copied.
 */
export interface GetNextActionRunner {
  readonly buildDetector?: BuildDetectorPort;
  readonly commandExecutor?: CommandExecutorPort;
  readonly gateReportRepo?: GateReportRepositoryPort;
  readonly githubGateway?: GitHubGateway;
  readonly implementationProbe?: ImplementationProbe;
  readonly planGenerator?: PlanGeneratorPort;
  readonly resolveSubagentUseCase: ResolveSubagentUseCase;
  readonly stateRepo: StateRepository;
  readonly workspaceMutationProbe?: WorkspaceMutationProbePort;
  readonly etherSandboxService?: EtherSandboxService;
  readonly ciPoller?: CiPollerPort;
}
