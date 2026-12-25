/**
 * codeloop - Pure StateMachine Domain Entity
 *
 * Deterministic lifecycle state machine coordinating the 7-stage pair-programming contract:
 * INITIALIZED -> DISCOVERY -> PLAN -> APPROVAL -> IMPLEMENT -> QUALITY_GATE -> REVIEW -> COMMIT -> COMPLETED
 *
 * Pure domain entity: 100% free of filesystem, child processes, or network I/O.
 */

import { StageName, STAGE_INITIALIZED, STAGE_INGEST, STAGE_APPROVAL, STAGE_COMPLETED, STAGE_DISCOVERY, STAGE_INTERVIEW, STAGE_PLAN, STAGE_IMPLEMENT, STAGE_REVIEW, STAGE_TRIAGE } from '../lifecycle-stages';
import { ExecutionMode, MODE_PLAN, MODE_STANDARD, EXECUTION_MODES } from '../execution-modes';
import { STATE_SCHEMA_VERSION, HUMAN_WAIT_GATES } from '../vocabulary';
import { Stage } from '../value-objects/stage';
import { IssueNumber } from '../value-objects/issue-number';
import { WorktreeDescriptor } from '../value-objects/worktree-descriptor';
import { TriageDisposition, TriageDispositionSerialized } from '../value-objects/triage-disposition';
import {
  TriageEvidence,
  TriageEvidenceSerialized,
  hydrateTriageEvidence
} from '../value-objects/triage-evidence';
import { TriageProposal, TriageProposalSerialized } from '../value-objects/triage-proposal';
import { CiWatch, CiWatchSerialized } from '../value-objects/ci-watch';
import { TriageEntry, TriageEntrySerialized } from '../value-objects/triage-entry';
import {
  WorkspaceMutationBaseline,
  isWorkspaceMutationBaseline
} from '../value-objects/workspace-mutation';
import {
  PlanBaselineSnapshot,
  isPlanBaselineSnapshot
} from '../value-objects/plan-baseline-snapshot';
import {
  ApprovedPlanSnapshot,
  isApprovedPlanSnapshot
} from '../value-objects/approved-plan-snapshot';
import {
  RecordedPlanDeviation,
  hydrateRecordedPlanDeviations,
  planDeviationIdentity,
  PlanDeviationProps
} from '../value-objects/plan-deviation';
import {
  StageTokenUsage,
  StageTokenUsageProps,
  StageTokenUsageSerialized,
  TaskTokenLedger,
  TokenSavingsSummary
} from '../value-objects/token-usage';
import { StageLease, StageLeaseSerialized } from '../value-objects/stage-lease';
import { CleanRoomPolicy, CleanRoomPolicySerialized } from '../value-objects/clean-room-policy';
import {
  IngestSourceRecord,
  hydrateIngestSourceRecords
} from '../value-objects/ingest';
import { InvalidTransitionError, ValidationError } from '../errors';

export interface StateHistoryEntry {
  readonly stage: StageName;
  readonly timestamp: string;
  readonly metadata?: Record<string, unknown>;
}

/**
 * The stages `mode: plan` legitimately DESCRIBES (#339 item 11).
 *
 * A plan-only run halted at APPROVAL is exactly that — still plan. The first
 * transition past APPROVAL is real implementation work, so the CHECKPOINT FIELD
 * itself flips to `standard`: `status` prints the raw field, and the field and
 * the rendered `Execution Mode` cell must never disagree.
 */
const PLAN_PHASE_STAGES: ReadonlySet<string> = new Set<string>([
  STAGE_INITIALIZED,
  STAGE_INGEST,
  STAGE_DISCOVERY,
  STAGE_INTERVIEW,
  STAGE_PLAN,
  STAGE_APPROVAL
]);

/**
 * What this run recorded about its delivery PR (issue #315, AC-24 / #332).
 *
 * `missing` is the meaningful case: the branch was pushed and the checkpoint
 * still reached COMPLETED, so the report must say the run is NOT delivered
 * rather than let a terminal stage imply it was. `merged` records that the
 * delivery PR is proven merged, so a completed run must not read as merely
 * created (issue #554, AC2).
 */
export type RecordedPullRequestStatus = 'created' | 'existing' | 'merged' | 'missing';

export interface RecordedPullRequest {
  readonly number: number | null;
  readonly url: string | null;
  readonly status: RecordedPullRequestStatus;
}

export interface StateMachineSnapshot {
  readonly version: string;
  readonly currentStage: StageName;
  readonly mode: ExecutionMode;
  readonly issue: number | null;
  readonly milestoneTitle?: string | null;
  readonly baseBranch?: string | null;
  readonly worktree?: Record<string, unknown> | null;
  readonly planDir?: string | null;
  /**
   * An operator-supplied plan FILE (issue #267). When present it wins over any
   * directory resolution, so the lifecycle executes exactly the document the
   * operator handed in.
   */
  readonly planPath?: string | null;
  readonly triagePayload?: string | null;
  /**
   * The recorded triage disposition (issue #269). Its ABSENCE is meaningful:
   * a checkpoint without one has never dispositioned any feedback, so the
   * TRIAGE detector must see the pull request's feedback afresh.
   */
  readonly triageDisposition?: TriageDispositionSerialized | null;
  /**
   * The source-tagged TRIAGE evidence records (issue #573). Optional and
   * written ONLY when non-empty, so a legacy checkpoint serializes
   * byte-identically; the frozen record shape is ledger-ready.
   */
  readonly triageEvidence?: readonly TriageEvidenceSerialized[] | null;
  /** Pending (unapproved) triage proposal (issue #574); omitted when none. */
  readonly triageProposal?: TriageProposalSerialized | null;
  /** Last applied approved triage proposal provenance (issue #574). */
  readonly lastTriageApproval?: TriageProposalSerialized | null;
  /** The post-PR CI watch recorded by AWAIT_CI (issue #575). */
  readonly ciWatch?: CiWatchSerialized | null;
  /** The recorded AWAIT_CI TRIAGE entry decision (issue #575). */
  readonly triageEntry?: TriageEntrySerialized | null;
  /**
   * The sha256 of the NORMALIZED approved plan (issue #298). A checkpoint
   * without one predates the contract and is reported UNVERIFIED, never
   * broken.
   */
  readonly approvedPlanDigest?: string | null;
  /** The plan path the digest was taken from (issue #298). */
  readonly approvedPlanPath?: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly history: readonly StateHistoryEntry[];
  readonly pausedAtGate?: string | null;
  readonly pausedAtTimestamp?: string | null;
  readonly totalHumanWaitMs?: number;
  readonly planRevisionCount?: number;
  readonly implementToGateLoops?: number;
  /**
   * How many times the current REVIEW round has dispatched the reviewer
   * without a verdict being filed (issue #272). Optional: a checkpoint written
   * before this field loads as `0`.
   */
  readonly reviewDispatchCount?: number;
  /**
   * How many times the current DISCOVERY stage has dispatched the discovery
   * subagent without the report being populated (issue #292). Optional: a
   * checkpoint written before this field loads as `0`.
   */
  readonly discoveryDispatchCount?: number;
  /**
   * How many times the current PLAN stage has dispatched the planner without
   * the plan becoming non-blank (issue #292).
   */
  readonly planDispatchCount?: number;
  /**
   * How many times the current IMPLEMENT stage has dispatched the implementer
   * without an implementation diff appearing in the task worktree
   * (issue #327). Optional: a checkpoint written before this field loads as `0`.
   */
  readonly implementationDispatchCount?: number;
  /**
   * How many blank-plan parks the run has recorded at IMPLEMENT (issue #267).
   * Reset when the pipeline re-enters PLAN.
   */
  readonly planEmptyParkCount?: number;
  /**
   * The delivery PR this run recorded on reaching COMPLETED (issue #315,
   * AC-24). Optional: a checkpoint written before this field loads as `null`,
   * which means "not recorded" — never "delivered".
   */
  readonly pullRequest?: RecordedPullRequest | null;
  /**
   * The dispatch-time scoped-write reference for the current DISCOVERY round
   * (issue #389). Optional: a checkpoint written before this field loads as
   * `null`, which means "not measured" — never "clean".
   */
  readonly discoveryMutationBaseline?: WorkspaceMutationBaseline | null;
  /**
   * The implementer's filed plan deviations (issue #432). OPTIONAL and written
   * ONLY when non-empty, so a run with no deviation serializes byte-identically
   * to the pre-#432 checkpoint (AC7).
   */
  readonly planDeviations?: readonly RecordedPlanDeviation[];
  /**
   * The pre-state baseline evidence recorded by the first approval that
   * measured (issue #541). OPTIONAL: a checkpoint written before this field —
   * or one that never measured — loads as `null`, which the contract reports as
   * "no pre-state evidence" rather than treating a post-state tree as one.
   */
  readonly planBaselineSnapshot?: PlanBaselineSnapshot | null;
  /**
   * The approved plan's bytes, recorded alongside the digest (issue #525,
   * #457). OPTIONAL and written only when recorded, so a run that never
   * approved serializes byte-identically to the pre-#525 checkpoint.
   */
  readonly approvedPlanSnapshot?: ApprovedPlanSnapshot | null;
  /**
   * Per-stage provider token usage (issue #604). OPTIONAL and written ONLY
   * when non-empty, so a run with no recorded usage serializes byte-identically
   * to the pre-#604 checkpoint.
   */
  readonly tokenLedger?: readonly StageTokenUsageSerialized[] | null;
  /**
   * Per-source inbound ingest state (issue #609). OPTIONAL and written ONLY
   * when non-empty, so legacy checkpoints serialize byte-identically.
   */
  readonly ingestSources?: readonly IngestSourceRecord[] | null;
  /** Persisted INTERVIEW spec reference (issue #610). Optional; omitted when absent. */
  readonly specPath?: string | null;
  readonly specHash?: string | null;
  readonly specAssumptions?: boolean;
  /**
   * The currently active stage dispatch lease (issue #606). OPTIONAL and
   * omitted when absent so legacy checkpoints serialize byte-identically.
   */
  readonly activeLease?: StageLeaseSerialized | null;
  /**
   * How many times the current stage round's lease has been abandoned
   * (issue #606). OPTIONAL and omitted while zero.
   */
  readonly leaseAbandonCount?: number;
  /** Per-task clean-room input restriction policy (issue #614); omitted when absent. */
  readonly cleanRoom?: CleanRoomPolicySerialized | null;
}

export interface StateStatusSummary {
  readonly currentStage: StageName;
  readonly mode: ExecutionMode;
  readonly issue: number | null;
  readonly milestoneTitle?: string | null;
  readonly baseBranch?: string | null;
  readonly worktree?: WorktreeDescriptor | null;
  readonly planDir?: string | null;
  /** The operator-supplied plan file, when one was recorded (issue #267). */
  readonly planPath?: string | null;
  readonly triagePayload?: string | null;
  readonly triageDisposition?: TriageDispositionSerialized | null;
  readonly ciWatch?: CiWatchSerialized | null;
  readonly triageEntry?: TriageEntrySerialized | null;
  readonly stepCount: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly pausedAtGate?: string | null;
  readonly totalHumanWaitMs: number;
  readonly activeExecutionDurationMs: number;
  readonly planRevisionCount: number;
  readonly implementToGateLoops: number;
  readonly reviewDispatchCount: number;
  readonly discoveryDispatchCount: number;
  readonly planDispatchCount: number;
  readonly implementationDispatchCount: number;
  readonly planEmptyParkCount: number;
  readonly tokenLedger: readonly StageTokenUsageSerialized[];
  readonly tokenSavings: TokenSavingsSummary;
  /** Always present; legacy checkpoints report `[]` (issue #609). */
  readonly ingestSources: readonly IngestSourceRecord[];
}

export class StateMachine {
  private _stage: Stage;
  private _mode: ExecutionMode;
  private _issue: IssueNumber | null;
  private _milestoneTitle: string | null;
  private _baseBranch: string | null;
  private _worktree: WorktreeDescriptor | null;
  private _planDir: string | null;
  private _planPath: string | null;
  private _approvedPlanDigest: string | null;
  private _approvedPlanPath: string | null;
  private _triagePayload: string | null;
  private _triageDisposition: TriageDisposition | null;
  private _triageEvidence: TriageEvidence[];
  private _triageProposal: TriageProposal | null;
  private _lastTriageApproval: TriageProposal | null;
  private _ciWatch: CiWatch | null;
  private _triageEntry: TriageEntry | null;
  private _createdAt: string;
  private _updatedAt: string;
  private _history: StateHistoryEntry[];
  private _pausedAtGate: string | null;
  private _pausedAtTimestamp: string | null;
  private _totalHumanWaitMs: number;
  private _planRevisionCount: number;
  private _implementToGateLoops: number;
  private _reviewDispatchCount: number;
  private _discoveryDispatchCount: number;
  private _planDispatchCount: number;
  private _implementationDispatchCount: number;
  private _planEmptyParkCount: number;
  private _pullRequest: RecordedPullRequest | null;
  private _discoveryMutationBaseline: WorkspaceMutationBaseline | null;
  private _planDeviations: RecordedPlanDeviation[];
  private _planBaselineSnapshot: PlanBaselineSnapshot | null;
  private _approvedPlanSnapshot: ApprovedPlanSnapshot | null;
  private _tokenLedger: TaskTokenLedger;
  private _ingestSources: IngestSourceRecord[];
  private _specPath: string | null;
  private _specHash: string | null;
  private _specAssumptions: boolean;
  private _activeLease: StageLease | null;
  private _leaseAbandonCount = 0;
  private _cleanRoom: CleanRoomPolicy | null;

  constructor(options: {
    stage?: Stage;
    mode?: ExecutionMode;
    issue?: IssueNumber | null;
    milestoneTitle?: string | null;
    baseBranch?: string | null;
    worktree?: WorktreeDescriptor | null;
    planDir?: string | null;
    planPath?: string | null;
    approvedPlanDigest?: string | null;
    approvedPlanPath?: string | null;
    triagePayload?: string | null;
    triageDisposition?: TriageDisposition | null;
    triageEvidence?: readonly (TriageEvidence | TriageEvidenceSerialized)[] | null;
    triageProposal?: TriageProposal | TriageProposalSerialized | null;
    lastTriageApproval?: TriageProposal | TriageProposalSerialized | null;
    ciWatch?: CiWatch | CiWatchSerialized | null;
    triageEntry?: TriageEntry | TriageEntrySerialized | null;
    createdAt?: string;
    updatedAt?: string;
    history?: readonly StateHistoryEntry[];
    pausedAtGate?: string | null;
    pausedAtTimestamp?: string | null;
    totalHumanWaitMs?: number;
    planRevisionCount?: number;
    implementToGateLoops?: number;
    reviewDispatchCount?: number;
    discoveryDispatchCount?: number;
    planDispatchCount?: number;
    implementationDispatchCount?: number;
    planEmptyParkCount?: number;
    pullRequest?: RecordedPullRequest | null;
    discoveryMutationBaseline?: WorkspaceMutationBaseline | null;
    planDeviations?: readonly RecordedPlanDeviation[];
    planBaselineSnapshot?: PlanBaselineSnapshot | null;
    approvedPlanSnapshot?: ApprovedPlanSnapshot | null;
    tokenLedger?: TaskTokenLedger | readonly (StageTokenUsage | StageTokenUsageSerialized | unknown)[] | null;
    ingestSources?: readonly IngestSourceRecord[] | null;
    specPath?: string | null;
    specHash?: string | null;
    specAssumptions?: boolean;
    activeLease?: StageLease | StageLeaseSerialized | null;
    leaseAbandonCount?: number;
    cleanRoom?: CleanRoomPolicy | CleanRoomPolicySerialized | null;
  } = {}) {
    this._stage = options.stage || new Stage(STAGE_INITIALIZED);
    this._mode = options.mode || MODE_STANDARD;
    this._issue = options.issue || null;
    this._milestoneTitle = options.milestoneTitle && options.milestoneTitle.trim() ? options.milestoneTitle.trim() : null;
    this._baseBranch = options.baseBranch || null;
    this._worktree = options.worktree || null;
    this._planDir = options.planDir || null;
    this._planPath = options.planPath || null;
    this._approvedPlanDigest = options.approvedPlanDigest || null;
    this._approvedPlanPath = options.approvedPlanPath || null;
    this._triagePayload = options.triagePayload || null;
    this._triageDisposition = options.triageDisposition || null;
    this._triageEvidence = [];
    for (const item of options.triageEvidence ?? []) {
      const parsed = item instanceof TriageEvidence ? item : TriageEvidence.fromJSON(item);
      if (parsed) {
        this._triageEvidence.push(parsed);
      }
    }
    const hydratedProposal = options.triageProposal
      ? (options.triageProposal instanceof TriageProposal
          ? options.triageProposal
          : TriageProposal.fromJSON(options.triageProposal))
      : null;
    this._triageProposal =
      hydratedProposal && hydratedProposal.approvedBy === null ? hydratedProposal : null;
    const hydratedApproval = options.lastTriageApproval
      ? (options.lastTriageApproval instanceof TriageProposal
          ? options.lastTriageApproval
          : TriageProposal.fromJSON(options.lastTriageApproval))
      : null;
    this._lastTriageApproval =
      hydratedApproval && hydratedApproval.approvedBy !== null ? hydratedApproval : null;
    const hydratedCiWatch = options.ciWatch
      ? options.ciWatch instanceof CiWatch
        ? options.ciWatch
        : CiWatch.fromJSON(options.ciWatch)
      : null;
    this._ciWatch = hydratedCiWatch;
    const hydratedEntry = options.triageEntry
      ? options.triageEntry instanceof TriageEntry
        ? options.triageEntry
        : TriageEntry.fromJSON(options.triageEntry)
      : null;
    this._triageEntry = hydratedEntry;
    const now = new Date().toISOString();
    this._createdAt = options.createdAt || now;
    this._updatedAt = options.updatedAt || now;
    this._pausedAtGate = options.pausedAtGate || null;
    this._pausedAtTimestamp = options.pausedAtTimestamp || null;
    this._totalHumanWaitMs = typeof options.totalHumanWaitMs === 'number' ? options.totalHumanWaitMs : 0;
    this._planRevisionCount = typeof options.planRevisionCount === 'number' ? options.planRevisionCount : 0;
    this._implementToGateLoops = typeof options.implementToGateLoops === 'number' ? options.implementToGateLoops : 0;
    this._reviewDispatchCount = typeof options.reviewDispatchCount === 'number' ? options.reviewDispatchCount : 0;
    this._discoveryDispatchCount =
      typeof options.discoveryDispatchCount === 'number' ? options.discoveryDispatchCount : 0;
    this._planDispatchCount =
      typeof options.planDispatchCount === 'number' ? options.planDispatchCount : 0;
    this._implementationDispatchCount =
      typeof options.implementationDispatchCount === 'number'
        ? options.implementationDispatchCount
        : 0;
    this._planEmptyParkCount =
      typeof options.planEmptyParkCount === 'number' ? options.planEmptyParkCount : 0;
    this._pullRequest = options.pullRequest ?? null;
    this._discoveryMutationBaseline =
      options.discoveryMutationBaseline && isWorkspaceMutationBaseline(options.discoveryMutationBaseline)
        ? options.discoveryMutationBaseline
        : null;
    this._planDeviations = hydrateRecordedPlanDeviations(options.planDeviations);
    this._planBaselineSnapshot =
      options.planBaselineSnapshot && isPlanBaselineSnapshot(options.planBaselineSnapshot)
        ? options.planBaselineSnapshot
        : null;
    this._approvedPlanSnapshot =
      options.approvedPlanSnapshot && isApprovedPlanSnapshot(options.approvedPlanSnapshot)
        ? options.approvedPlanSnapshot
        : null;
    this._tokenLedger =
      options.tokenLedger instanceof TaskTokenLedger
        ? new TaskTokenLedger(options.tokenLedger.entries)
        : new TaskTokenLedger(options.tokenLedger ?? null);
    this._ingestSources = hydrateIngestSourceRecords(options.ingestSources);
    this._specPath = options.specPath && options.specPath.trim() ? options.specPath.trim() : null;
    this._specHash = options.specHash && options.specHash.trim() ? options.specHash.trim() : null;
    this._specAssumptions = options.specAssumptions === true;
    // Malformed persisted leases hydrate as null (fail-safe legacy behaviour).
    this._activeLease = StageLease.fromJSON(options.activeLease ?? null);
    this._leaseAbandonCount =
      typeof options.leaseAbandonCount === 'number' &&
      Number.isFinite(options.leaseAbandonCount) &&
      options.leaseAbandonCount >= 0
        ? Math.floor(options.leaseAbandonCount)
        : 0;
    this._cleanRoom =
      options.cleanRoom instanceof CleanRoomPolicy
        ? options.cleanRoom
        : CleanRoomPolicy.fromJSON(options.cleanRoom ?? null);

    if (options.history && options.history.length > 0) {
      this._history = [...options.history];
    } else {
      this._history = [
        {
          stage: this._stage.value,
          timestamp: now,
          metadata: { note: 'Pipeline initialized' }
        }
      ];
    }
  }

  public get stage(): Stage {
    return this._stage;
  }

  public get currentStage(): StageName {
    return this._stage.value;
  }

  public get mode(): ExecutionMode {
    return this._mode;
  }

  public get issue(): number | null {
    return this._issue ? this._issue.value : null;
  }

  public get issueNumber(): IssueNumber | null {
    return this._issue;
  }

  public get milestoneTitle(): string | null {
    return this._milestoneTitle;
  }

  public get baseBranch(): string | null {
    return this._baseBranch;
  }

  public get worktree(): WorktreeDescriptor | null {
    return this._worktree;
  }

  public get planDir(): string | null {
    return this._planDir;
  }

  /** The operator-supplied plan file, or null when none was recorded. */
  public get planPath(): string | null {
    return this._planPath;
  }

  /** The digest of the approved plan bytes, or null when never recorded. */
  public get approvedPlanDigest(): string | null {
    return this._approvedPlanDigest;
  }

  /** The plan path the approved digest was taken from. */
  public get approvedPlanPath(): string | null {
    return this._approvedPlanPath;
  }

  /**
   * Records the approved plan's identity (issue #298). Called on a real
   * approval, and on entering IMPLEMENT from a fresh approval — never on a
   * retry/self-correction re-entry, which must preserve the frozen bytes.
   *
   * Issue #541: the pre-state baseline evidence measured in the SAME step is
   * recorded here too, so the digest and the evidence can never diverge.
   */
  public recordApprovedPlan(
    planPath: string | null | undefined,
    digest: string | null | undefined,
    baselineSnapshot?: PlanBaselineSnapshot | null,
    content?: string | null
  ): void {
    this._approvedPlanPath = planPath && planPath.trim() ? planPath.trim() : null;
    this._approvedPlanDigest = digest && digest.trim().length > 0 ? digest : null;
    if (baselineSnapshot && isPlanBaselineSnapshot(baselineSnapshot)) {
      this._planBaselineSnapshot = baselineSnapshot;
    }
    // Issue #525 (#457 AC2/AC5): keep the approved BYTES, not only their hash.
    // Set-only: a later call without content must never erase the snapshot that
    // keeps a completed run's approval recoverable after its plan file changes.
    if (
      this._approvedPlanPath &&
      this._approvedPlanDigest &&
      typeof content === 'string' &&
      content.trim().length > 0
    ) {
      this._approvedPlanSnapshot = Object.freeze({
        planPath: this._approvedPlanPath,
        digest: this._approvedPlanDigest,
        capturedAt: new Date().toISOString(),
        content
      });
    }
    this._updatedAt = new Date().toISOString();
  }

  /** The approved plan's durable bytes, or `null` when none was recorded. */
  public get approvedPlanSnapshot(): ApprovedPlanSnapshot | null {
    return this._approvedPlanSnapshot;
  }

  /** The currently active stage lease, or null when none is held (issue #606). */
  public get activeLease(): StageLease | null {
    return this._activeLease;
  }

  /** The per-task clean-room input restriction policy, or null when absent (issue #614). */
  public get cleanRoom(): CleanRoomPolicy | null {
    return this._cleanRoom;
  }

  /**
   * Sets or clears the clean-room policy (issue #614). Returns `false` without
   * bumping `updatedAt` when the policy is already equal; otherwise stores the
   * policy, bumps `updatedAt`, and returns `true`.
   */
  public setCleanRoomPolicy(policy: CleanRoomPolicy | null): boolean {
    const next = policy ?? null;
    const unchanged =
      next === null ? this._cleanRoom === null : next.equals(this._cleanRoom);
    if (unchanged) {
      return false;
    }
    this._cleanRoom = next;
    this._updatedAt = new Date().toISOString();
    return true;
  }

  /** How many leases the current stage round has abandoned (issue #606). */
  public get leaseAbandonCount(): number {
    return this._leaseAbandonCount;
  }

  public setActiveLease(lease: StageLease | StageLeaseSerialized | null | undefined): void {
    this._activeLease = lease ? StageLease.fromJSON(lease) : null;
    this._updatedAt = new Date().toISOString();
  }

  public clearActiveLease(): void {
    this._activeLease = null;
    this._updatedAt = new Date().toISOString();
  }

  public incrementLeaseAbandonCount(): void {
    this._leaseAbandonCount += 1;
    this._updatedAt = new Date().toISOString();
  }

  /** The recorded per-stage token usage entries (issue #604). */
  public get tokenLedger(): readonly StageTokenUsage[] {
    return this._tokenLedger.entries;
  }

  /** The per-source inbound ingest records (issue #609). */
  public get ingestSources(): readonly IngestSourceRecord[] {
    return Object.freeze([...this._ingestSources]);
  }

  /** Replaces the per-source ingest records, preserving configured order. */
  public setIngestSources(records: readonly IngestSourceRecord[] | null | undefined): void {
    this._ingestSources = hydrateIngestSourceRecords(records);
    this._updatedAt = new Date().toISOString();
  }

  /** Records/replaces one source's ingest state by name (issue #609). */
  public recordIngestSource(record: IngestSourceRecord): void {
    if (!record || typeof record !== 'object') {
      throw new ValidationError('ingestSource', record, 'Ingest source record must be an object.');
    }
    const normalized = hydrateIngestSourceRecords([{ ...record, updatedAt: record.updatedAt || new Date().toISOString() }]);
    if (normalized.length === 0) {
      throw new ValidationError('ingestSource', record, 'Ingest source record is malformed.');
    }
    const stored = normalized[0];
    const index = this._ingestSources.findIndex((entry) => entry.name === stored.name);
    if (index === -1) {
      this._ingestSources = [...this._ingestSources, stored];
    } else {
      const next = [...this._ingestSources];
      next[index] = stored;
      this._ingestSources = next;
    }
    this._updatedAt = new Date().toISOString();
  }

  /** The three requested categories of the INTERVIEW spec reference (issue #610). */
  public get specPath(): string | null {
    return this._specPath;
  }

  public get specHash(): string | null {
    return this._specHash;
  }

  public get specAssumptions(): boolean {
    return this._specAssumptions;
  }

  /** Records the persisted spec.md reference (issue #610). */
  public recordSpecReference(reference: {
    readonly path: string | null | undefined;
    readonly hash: string | null | undefined;
    readonly assumptions?: boolean;
  }): void {
    this._specPath =
      reference.path && reference.path.trim().length > 0 ? reference.path.trim() : null;
    this._specHash =
      reference.hash && reference.hash.trim().length > 0 ? reference.hash.trim() : null;
    this._specAssumptions = reference.assumptions === true;
    this._updatedAt = new Date().toISOString();
  }

  /** Cumulative measured tokens (`Σ inputTokens + outputTokens`). */
  public get cumulativeTokens(): number {
    return this._tokenLedger.cumulativeTokens;
  }

  /** Deterministic context-isolation savings summary for the current ledger. */
  public get tokenSavings(): TokenSavingsSummary {
    return this._tokenLedger.savings;
  }

  /**
   * Records one measured stage token usage entry (issue #604).
   *
   * A context field, like the dispatch counters: it never changes
   * `currentStage`. A genuinely invalid live input throws `ValidationError`.
   */
  public recordTokenUsage(usage: StageTokenUsage | StageTokenUsageSerialized): StageTokenUsage {
    if (!usage || typeof usage !== 'object' || Array.isArray(usage)) {
      throw new ValidationError('usage', usage, 'Token usage must be a usage record.');
    }
    const entry =
      usage instanceof StageTokenUsage ? usage : new StageTokenUsage(usage as StageTokenUsageProps);
    const stored = this._tokenLedger.add(entry);
    this._updatedAt = new Date().toISOString();
    return stored;
  }

  /**
   * The pre-state baseline evidence recorded at approval, or `null` when none
   * was measured (issue #541).
   */
  public get planBaselineSnapshot(): PlanBaselineSnapshot | null {
    return this._planBaselineSnapshot;
  }

  /**
   * Records the pre-state baseline evidence (issue #541).
   *
   * Set-only: an omitted or malformed value is a no-op, never a clear, so a
   * later approval can never erase the evidence it is supposed to compare
   * against. `reset()` is the ONE place that clears it.
   */
  public recordPlanBaselineSnapshot(snapshot: PlanBaselineSnapshot | null | undefined): void {
    if (!snapshot || !isPlanBaselineSnapshot(snapshot)) return;
    this._planBaselineSnapshot = snapshot;
    this._updatedAt = new Date().toISOString();
  }

  /**
   * True when an `IMPLEMENT` history entry follows the LAST `APPROVAL` entry
   * (issue #541): the tree may already carry the implementation, so a
   * re-approval must compare the plan text with the recorded pre-state evidence
   * instead of re-measuring live.
   */
  public get implementedSinceApproval(): boolean {
    let lastApproval = -1;
    let lastImplement = -1;
    this._history.forEach((entry, index) => {
      if (entry.stage === STAGE_APPROVAL) lastApproval = index;
      if (entry.stage === STAGE_IMPLEMENT) lastImplement = index;
    });
    return lastApproval !== -1 && lastImplement > lastApproval;
  }

  public get triagePayload(): string | null {
    return this._triagePayload;
  }

  /**
   * The recorded triage disposition, or `null` when none was ever taken.
   */
  public get triageDisposition(): TriageDisposition | null {
    return this._triageDisposition;
  }

  /** The source-tagged TRIAGE evidence records (issue #573). */
  public get triageEvidence(): readonly TriageEvidence[] {
    return Object.freeze([...this._triageEvidence]);
  }

  /** The pending unapproved triage proposal, if any (issue #574). */
  public get triageProposal(): TriageProposal | null {
    return this._triageProposal;
  }

  /** The last applied approved proposal provenance, if any (issue #574). */
  public get lastTriageApproval(): TriageProposal | null {
    return this._lastTriageApproval;
  }

  /** The post-PR CI watch recorded by AWAIT_CI (issue #575). */
  public get ciWatch(): CiWatch | null {
    return this._ciWatch;
  }

  /** The recorded AWAIT_CI entry decision (issue #575). */
  public get triageEntry(): TriageEntry | null {
    return this._triageEntry;
  }

  public setCiWatch(watch: CiWatch | null | undefined): void {
    this._ciWatch = watch instanceof CiWatch ? watch : null;
    this._updatedAt = new Date().toISOString();
  }

  public setTriageEntry(entry: TriageEntry | null | undefined): void {
    this._triageEntry = entry instanceof TriageEntry ? entry : null;
    this._updatedAt = new Date().toISOString();
  }

  public get createdAt(): string {
    return this._createdAt;
  }

  public get updatedAt(): string {
    return this._updatedAt;
  }

  public get history(): readonly StateHistoryEntry[] {
    return Object.freeze([...this._history]);
  }

  public get pausedAtGate(): string | null {
    return this._pausedAtGate;
  }

  public get pausedAtTimestamp(): string | null {
    return this._pausedAtTimestamp;
  }

  public get totalHumanWaitMs(): number {
    return this._totalHumanWaitMs;
  }

  public get planRevisionCount(): number {
    return this._planRevisionCount;
  }

  public get implementToGateLoops(): number {
    return this._implementToGateLoops;
  }

  public incrementImplementGateLoop(): void {
    this._implementToGateLoops++;
    this._updatedAt = new Date().toISOString();
  }

  public get reviewDispatchCount(): number {
    return this._reviewDispatchCount;
  }

  /**
   * Records one reviewer dispatch in the current REVIEW round (issue #272).
   *
   * Mirrors `incrementImplementGateLoop`: the counter is a context field, so
   * `next` may record it without advancing a stage.
   */
  public recordReviewDispatch(): void {
    this._reviewDispatchCount++;
    this._updatedAt = new Date().toISOString();
  }

  public get discoveryDispatchCount(): number {
    return this._discoveryDispatchCount;
  }

  /**
   * Records one discovery-subagent dispatch in the current DISCOVERY stage
   * (issue #292). A context field: `next` may record it without advancing.
   */
  public recordDiscoveryDispatch(): void {
    this._discoveryDispatchCount++;
    this._updatedAt = new Date().toISOString();
  }

  /**
   * The scoped-write reference captured at the current DISCOVERY dispatch
   * (issue #389). `null` means unmeasured.
   */
  public get discoveryMutationBaseline(): WorkspaceMutationBaseline | null {
    return this._discoveryMutationBaseline;
  }

  /**
   * Records the dispatch-time boundary reference (issue #389).
   *
   * A context field on the read path, like `recordDiscoveryDispatch`: `next`
   * may record it without advancing a stage. The use case captures it at most
   * once per round (earliest wins) so a second dispatch cannot launder the
   * first run's writes.
   */
  public setDiscoveryMutationBaseline(baseline: WorkspaceMutationBaseline | null): void {
    this._discoveryMutationBaseline = baseline;
    this._updatedAt = new Date().toISOString();
  }

  public get planDispatchCount(): number {
    return this._planDispatchCount;
  }

  /** Records one planner dispatch in the current PLAN stage (issue #292). */
  public recordPlanDispatch(): void {
    this._planDispatchCount++;
    this._updatedAt = new Date().toISOString();
  }

  public get implementationDispatchCount(): number {
    return this._implementationDispatchCount;
  }

  /**
   * Records one implementer dispatch in the current IMPLEMENT stage
   * (issue #327). Mirrors `recordPlanDispatch`: a context field, so `next` may
   * record it without advancing a stage.
   */
  public recordImplementationDispatch(): void {
    this._implementationDispatchCount++;
    this._updatedAt = new Date().toISOString();
  }

  /**
   * Stamps the latest history entry for `stage` with additional metadata
   * without appending an entry (issue #614). Used to keep the REVIEW entry's
   * own metadata in sync with the verdict entry that follows it.
   */
  public stampStageMetadata(stage: StageName, metadata: Record<string, unknown>): void {
    for (let index = this._history.length - 1; index >= 0; index -= 1) {
      const entry = this._history[index];
      if (entry.stage !== stage) continue;
      const now = new Date().toISOString();
      this._history[index] = Object.freeze({
        ...entry,
        metadata: Object.freeze({
          ...(entry.metadata ?? {}),
          ...metadata
        })
      });
      this._updatedAt = now;
      return;
    }
  }

  /**
   * Stamps the LATEST history entry for `stage` with the dispatch that really
   * ran (issue #525, #490).
   *
   * A stage ENTRY is not a dispatch: `transition PLAN`/`implement` can re-enter
   * a stage without instructing a subagent. This record is what lets the
   * summary distinguish a dispatched round from a revision/self-correction.
   * It never appends an entry and never touches another stage's entry, so it
   * cannot change round numbering.
   */
  public recordStageDispatch(
    stage: StageName,
    dispatch: { role: string; model: string }
  ): void {
    for (let index = this._history.length - 1; index >= 0; index -= 1) {
      const entry = this._history[index];
      if (entry.stage !== stage) continue;
      const now = new Date().toISOString();
      this._history[index] = Object.freeze({
        ...entry,
        metadata: Object.freeze({
          ...(entry.metadata ?? {}),
          dispatchedRole: dispatch.role,
          dispatchedModel: dispatch.model,
          dispatchedAt: now
        })
      });
      this._updatedAt = now;
      return;
    }
  }

  public get planEmptyParkCount(): number {
    return this._planEmptyParkCount;
  }

  /** Every filed plan deviation, in filing order (issue #432). */
  public get planDeviations(): readonly RecordedPlanDeviation[] {
    return Object.freeze([...this._planDeviations]);
  }

  /**
   * Records one implementer deviation (issue #432, AC1).
   *
   * Identity/dedupe is pure domain: filing the same
   * section|literal|assertion triple twice is a no-op that returns the
   * existing record, so a re-dispatched implementer cannot inflate the record.
   * Ids are `PD-1`, `PD-2`, … — the domain needs no `node:crypto`.
   */
  public recordPlanDeviation(props: PlanDeviationProps): RecordedPlanDeviation {
    const identity = planDeviationIdentity(props);
    const existing = this._planDeviations.find(
      (record) => planDeviationIdentity(record) === identity
    );
    if (existing) {
      return existing;
    }
    const now = new Date().toISOString();
    const record: RecordedPlanDeviation = Object.freeze({
      id: `PD-${this._planDeviations.length + 1}`,
      planSection: props.planSection,
      planLiteral: props.planLiteral,
      implementedAssertion: props.implementedAssertion,
      reason: props.reason,
      files: Object.freeze([...(props.files ?? [])]),
      recordedAt: now,
      acknowledged: false,
      acknowledgedAt: null,
      acknowledgementReason: null
    });
    this._planDeviations.push(record);
    this._updatedAt = now;
    return record;
  }

  /**
   * Acknowledges one filed deviation (issue #432, AC2). Returns `false` for an
   * unknown id; the caller lists the known ids. A reason is mandatory: an
   * acknowledgement without one is refused, like a bare `--refute`.
   */
  public acknowledgePlanDeviation(id: string, reason: string | null | undefined): boolean {
    const trimmedReason = typeof reason === 'string' ? reason.trim() : '';
    if (trimmedReason.length === 0) {
      throw new ValidationError(
        'reason',
        reason,
        'acknowledging a plan deviation requires a reason explaining why the new literal is right'
      );
    }
    const index = this._planDeviations.findIndex((record) => record.id === id);
    if (index === -1) {
      return false;
    }
    const now = new Date().toISOString();
    this._planDeviations[index] = Object.freeze({
      ...this._planDeviations[index],
      acknowledged: true,
      acknowledgedAt: now,
      acknowledgementReason: trimmedReason
    });
    this._updatedAt = now;
    return true;
  }

  /** The delivery PR recorded on reaching COMPLETED, or null when none is recorded. */
  public get pullRequest(): RecordedPullRequest | null {
    return this._pullRequest;
  }

  /**
   * Records what this run did about the delivery PR (issue #315, AC-24).
   *
   * Called once, before the checkpoint is persisted at the COMMIT gate's exit,
   * so `status` and the `commit` output can tell "delivered" from "pushed with
   * no PR" instead of inferring it from a terminal stage.
   */
  public recordPullRequest(pullRequest: RecordedPullRequest): void {
    this._pullRequest = {
      number: typeof pullRequest.number === 'number' ? pullRequest.number : null,
      url: pullRequest.url && pullRequest.url.trim() ? pullRequest.url.trim() : null,
      status: pullRequest.status
    };
    this._updatedAt = new Date().toISOString();
  }

  /**
   * Records one blank-plan park at IMPLEMENT (issue #267). The count makes a
   * silently repeated park observable instead of an identical message.
   */
  public recordPlanEmptyPark(): void {
    this._planEmptyParkCount++;
    this._updatedAt = new Date().toISOString();
  }

  public resetImplementGateLoop(): void {
    this._implementToGateLoops = 0;
    this._updatedAt = new Date().toISOString();
  }

  public pauseAtGate(gateName: string): void {
    if (!this._pausedAtTimestamp) {
      this._pausedAtGate = gateName;
      this._pausedAtTimestamp = new Date().toISOString();
      this._updatedAt = this._pausedAtTimestamp;
    }
  }

  public resumeFromGate(): void {
    // A checkpoint written by an older schema (or hand-edited) can carry a gate
    // name with no timestamp. The pause is still a pause, so it must still be
    // cleared — otherwise that machine is un-resumable forever. Only the time
    // accounting needs the timestamp.
    if (!this._pausedAtTimestamp && !this._pausedAtGate) {
      return;
    }

    if (this._pausedAtTimestamp) {
      const elapsed = Date.now() - new Date(this._pausedAtTimestamp).getTime();
      if (elapsed > 0) {
        this._totalHumanWaitMs += elapsed;
      }
    }
    this._pausedAtGate = null;
    this._pausedAtTimestamp = null;
    this._updatedAt = new Date().toISOString();
  }

  public activeExecutionDurationMs(referenceTime?: number | Date | string): number {
    const endMs =
      referenceTime !== undefined && referenceTime !== null
        ? new Date(referenceTime).getTime()
        : Date.now();
    const startMs = new Date(this._createdAt).getTime();
    const totalElapsed = Math.max(0, endMs - startMs);
    let currentPause = 0;
    if (this._pausedAtTimestamp) {
      const pauseStart = new Date(this._pausedAtTimestamp).getTime();
      currentPause = Math.max(0, endMs - pauseStart);
    }
    return Math.max(0, totalElapsed - this._totalHumanWaitMs - currentPause);
  }

  public setIssue(issue: number | string | null | undefined): void {
    this._issue = IssueNumber.tryFrom(issue);
    this._updatedAt = new Date().toISOString();
  }

  public inferIssue(context?: {
    cwd?: string | null;
    branch?: string | null;
    worktreePath?: string | null;
  }): number | null {
    if (this._issue) {
      return this._issue.value;
    }
    const inferred = IssueNumber.inferFromContext({
      worktreePath: this._worktree?.worktreePath ?? context?.worktreePath,
      cwd: context?.cwd,
      branch: this._worktree?.branch ?? context?.branch
    });
    if (inferred !== null) {
      this.setIssue(inferred);
      return inferred;
    }
    return null;
  }

  public setMilestoneTitle(milestone: string | null | undefined): void {
    this._milestoneTitle = milestone && milestone.trim() ? milestone.trim() : null;
    this._updatedAt = new Date().toISOString();
  }

  public setBaseBranch(baseBranch: string | null | undefined): void {
    this._baseBranch = baseBranch && baseBranch.trim() ? baseBranch.trim() : null;
    this._updatedAt = new Date().toISOString();
  }

  public setWorktree(worktree: WorktreeDescriptor | null | undefined): void {
    this._worktree = worktree || null;
    this._updatedAt = new Date().toISOString();
  }

  public setPlanDir(dir: string | null | undefined): void {
    this._planDir = dir && dir.trim() ? dir.trim() : null;
    this._updatedAt = new Date().toISOString();
  }

  /**
   * Records the operator-supplied plan file (issue #267). It is an explicit
   * intent, not an inference: the lifecycle executes THIS document even when a
   * plan directory is also tracked.
   */
  public setPlanPath(planPath: string | null | undefined): void {
    this._planPath = planPath && planPath.trim() ? planPath.trim() : null;
    this._updatedAt = new Date().toISOString();
  }

  public setTriagePayload(payload: string | null | undefined): void {
    this._triagePayload = payload && payload.trim() ? payload.trim() : null;
    this._updatedAt = new Date().toISOString();
  }

  /**
   * Records the triage disposition (issue #269).
   *
   * The disposition is a FACT, not a gate: no pause is set by it. It is what
   * makes returning to the TRIAGE gate unnecessary, because the detector
   * consults it before routing.
   */
  public setTriageDisposition(disposition: TriageDisposition | null): void {
    this._triageDisposition = disposition || null;
    this._updatedAt = new Date().toISOString();
  }

  /**
   * Replaces the recorded TRIAGE evidence (issue #573).
   *
   * Malformed serialized records are dropped, never thrown: the checkpoint
   * field is tolerated the same way `fromSnapshot` tolerates it.
   */
  public setTriageEvidence(
    evidence: readonly (TriageEvidence | TriageEvidenceSerialized)[] | null | undefined
  ): void {
    const normalized: TriageEvidence[] = [];
    for (const item of evidence ?? []) {
      const parsed = item instanceof TriageEvidence ? item : TriageEvidence.fromJSON(item);
      if (parsed) {
        normalized.push(parsed);
      }
    }
    this._triageEvidence = normalized;
    this._updatedAt = new Date().toISOString();
  }

  public setTriageProposal(proposal: TriageProposal | null): void {
    const next = proposal && proposal.approvedBy === null ? proposal : null;
    if (this._triageProposal !== next) {
      this._triageProposal = next;
      this._updatedAt = new Date().toISOString();
    }
  }

  public setLastTriageApproval(proposal: TriageProposal | null): void {
    this._lastTriageApproval = proposal && proposal.approvedBy !== null ? proposal : null;
    this._updatedAt = new Date().toISOString();
  }

  public setMode(mode: ExecutionMode): void {
    if (!Object.values(EXECUTION_MODES).includes(mode)) {
      throw new ValidationError('mode', mode, `Invalid execution mode: ${mode}`);
    }
    // Issue #278: setting the mode it ALREADY has is not a change. Mutating
    // `_updatedAt` here made a read-only bare `codeloop` rewrite the checkpoint
    // and advance the timestamp even though nothing happened.
    if (this._mode === mode) {
      return;
    }
    this._mode = mode;
    this._updatedAt = new Date().toISOString();
  }

  public canTransition(targetStage: string | Stage): boolean {
    try {
      const target = typeof targetStage === 'string' ? new Stage(targetStage) : targetStage;
      return this._stage.canTransitionTo(target, this._mode);
    } catch {
      return false;
    }
  }

  public transition(targetStage: string | Stage, metadata: Record<string, unknown> = {}): void {
    const target = typeof targetStage === 'string' ? new Stage(targetStage) : targetStage;

    if (!this.canTransition(target)) {
      throw new InvalidTransitionError(this._stage.value, target.value, this._mode);
    }

    const previousStage = this._stage.value;
    // A pending proposal never survives leaving TRIAGE (or entering TRIAGE
    // from another stage). `propose` never calls transition, so it stays.
    if (target.value !== STAGE_TRIAGE || previousStage !== STAGE_TRIAGE) {
      this._triageProposal = null;
    }

    // Issue #525 (#456): a revision is ANY entry into PLAN after the first one,
    // not only the APPROVAL -> PLAN edge. `IMPLEMENT -> PLAN` is the documented
    // "the plan is wrong, revise it" route and must be counted too. Counting
    // the entries BEFORE the push keeps the initial plan at 0 and counts each
    // legal re-entry exactly once.
    const priorPlanEntries = this._history.filter((entry) => entry.stage === STAGE_PLAN).length;
    if (target.value === STAGE_PLAN && priorPlanEntries > 0) {
      this._planRevisionCount++;
    }

    const now = new Date().toISOString();
    this._stage = target;
    this._updatedAt = now;
    // A new stage round resets the stage lease and its abandonment record (#606).
    this._activeLease = null;
    this._leaseAbandonCount = 0;
    // #339 (item 11): `plan` mode describes the PLAN phase. The first
    // transition past APPROVAL is real implementation work, so the CHECKPOINT
    // FIELD itself must change — `status` prints the raw field, and the field
    // and the rendered cell must never disagree (a COMPLETED run that
    // implemented/gated/reviewed/committed no longer renders `Execution Mode:
    // plan`). A plan-only run halted at APPROVAL keeps `plan` (truthful).
    // Only MODE_PLAN is affected; YOLO/standard and `setMode` are untouched,
    // and `isLegalTransition` is untouched — mode is not a legality input here.
    if (this._mode === MODE_PLAN && !PLAN_PHASE_STAGES.has(target.value)) {
      this._mode = MODE_STANDARD;
    }
    // A transition INTO REVIEW starts a fresh review round, so the dispatch
    // record of the previous round must not leak into it (issue #272).
    if (target.value === STAGE_REVIEW) {
      this._reviewDispatchCount = 0;
    }
    // Entering INGEST starts a fresh per-source round; leaving INGEST keeps
    // the records so DISCOVERY/PLAN and `status` retain them (issue #609).
    if (target.value === STAGE_INGEST) {
      this._ingestSources = [];
    }
    // Entering INTERVIEW starts a fresh spec round; a prior spec reference must
    // never satisfy a new interview (issue #610).
    if (target.value === STAGE_INTERVIEW) {
      this._specPath = null;
      this._specHash = null;
      this._specAssumptions = false;
    }
    // Same rule for the two early-stage dispatch records (issue #292): a
    // transition INTO the stage starts a fresh round.
    if (target.value === STAGE_DISCOVERY) {
      this._discoveryDispatchCount = 0;
      // A new DISCOVERY round has a new boundary reference (issue #389).
      this._discoveryMutationBaseline = null;
    }
    // Leaving DISCOVERY ends the measurement window: later stages legitimately
    // build, so they must never be measured against a discovery baseline.
    if (previousStage === STAGE_DISCOVERY && target.value !== STAGE_DISCOVERY) {
      this._discoveryMutationBaseline = null;
    }
    if (target.value === STAGE_PLAN) {
      this._planDispatchCount = 0;
      this._planEmptyParkCount = 0;
      // Issue #432: re-planning IS the "the plan is wrong, revise it" route, so
      // the deviations a revised plan supersedes are cleared here.
      this._planDeviations = [];
    }
    if (
      target.value === STAGE_IMPLEMENT &&
      (previousStage === STAGE_PLAN ||
        previousStage === STAGE_APPROVAL ||
        previousStage === STAGE_COMPLETED)
    ) {
      // A fresh approval starts a new plan's implementation. A
      // QUALITY_GATE -> IMPLEMENT retry is the SAME plan, so it preserves them.
      this._planDeviations = [];
    }
    // A transition INTO IMPLEMENT starts a fresh implementation round, so the
    // re-dispatch record of the previous round must not leak into it (#327).
    if (target.value === STAGE_IMPLEMENT) {
      this._implementationDispatchCount = 0;
    }
    this._history.push({
      stage: target.value,
      timestamp: now,
      metadata: Object.freeze({ ...metadata })
    });

    // The machine genuinely advanced (transitions to the current stage are not
    // allowed), so a pause at a NON-human gate is now stale: the condition that
    // halted the run — an exhausted retry budget, a quota rejection — was
    // resolved by this run getting further. Leaving `pausedAtGate` set would
    // make the checkpoint claim "waiting for a human" forever, and
    // `activeExecutionDurationMs()` would keep subtracting a pause that ended.
    //
    // Human gates are deliberately preserved: `TransitionStageUseCase`
    // transitions out of APPROVAL/COMMIT only after the human answered, and
    // TRIAGE hands control back to a human (see `HUMAN_WAIT_GATES`).
    //
    // COMPLETED is the exception, and it is not a special case bolted on: it is the
    // same rule bounded by "the run finished". A machine that has reached its terminal
    // stage is not waiting on a human, so the pause must be consumed (and its elapsed
    // time banked into `totalHumanWaitMs`) here. Without this, `ExecuteCommitUseCase`'s
    // `COMMIT -> COMPLETED` persisted `{ currentStage: COMPLETED, pausedAtGate: COMMIT }`
    // and, because COMMIT is in `HUMAN_WAIT_GATES`, no later transition could ever clear
    // it: `status` reported a finished pipeline that was also waiting on a human, and
    // `totalHumanWaitMs` stayed 0 forever (#226).
    const terminal = target.value === STAGE_COMPLETED;
    if (this._pausedAtGate !== null && (terminal || !HUMAN_WAIT_GATES.includes(this._pausedAtGate))) {
      this.resumeFromGate();
    }
  }

  public reset(mode?: ExecutionMode, issue?: number | string | null): void {
    const now = new Date().toISOString();
    this._stage = new Stage(STAGE_INITIALIZED);
    if (mode) {
      this._mode = mode;
    }
    this._issue = IssueNumber.tryFrom(issue);
    this._milestoneTitle = null;
    this._baseBranch = null;
    this._worktree = null;
    this._planDir = null;
    this._planPath = null;
    this._approvedPlanDigest = null;
    this._approvedPlanPath = null;
    this._triagePayload = null;
    // A re-opened task starts with NO disposition: the tool must see the
    // pull request's feedback again, because the task is being REDONE.
    this._triageDisposition = null;
    this._triageEvidence = [];
    this._triageProposal = null;
    this._lastTriageApproval = null;
    this._ciWatch = null;
    this._triageEntry = null;
    this._pausedAtGate = null;
    this._pausedAtTimestamp = null;
    this._totalHumanWaitMs = 0;
    this._planRevisionCount = 0;
    this._implementToGateLoops = 0;
    this._reviewDispatchCount = 0;
    this._discoveryDispatchCount = 0;
    this._planDispatchCount = 0;
    this._implementationDispatchCount = 0;
    this._planEmptyParkCount = 0;
    this._pullRequest = null;
    this._discoveryMutationBaseline = null;
    this._planDeviations = [];
    this._planBaselineSnapshot = null;
    this._approvedPlanSnapshot = null;
    this._tokenLedger = new TaskTokenLedger();
    this._ingestSources = [];
    this._specPath = null;
    this._specHash = null;
    this._specAssumptions = false;
    this._activeLease = null;
    this._leaseAbandonCount = 0;
    this._cleanRoom = null;
    this._updatedAt = now;
    this._history = [
      {
        stage: STAGE_INITIALIZED,
        timestamp: now,
        metadata: { note: 'Pipeline reset' }
      }
    ];
  }

  public getStatus(): StateStatusSummary {
    return {
      currentStage: this._stage.value,
      mode: this._mode,
      issue: this.issue,
      milestoneTitle: this._milestoneTitle,
      baseBranch: this._baseBranch,
      worktree: this._worktree,
      planDir: this._planDir,
      planPath: this._planPath,
      triagePayload: this._triagePayload,
      triageDisposition: this._triageDisposition ? this._triageDisposition.toJSON() : null,
      ciWatch: this._ciWatch ? this._ciWatch.toJSON() : null,
      triageEntry: this._triageEntry ? this._triageEntry.toJSON() : null,
      stepCount: this._history.length,
      createdAt: this._createdAt,
      updatedAt: this._updatedAt,
      pausedAtGate: this._pausedAtGate,
      totalHumanWaitMs: this._totalHumanWaitMs,
      activeExecutionDurationMs: this.activeExecutionDurationMs(),
      planRevisionCount: this._planRevisionCount,
      implementToGateLoops: this._implementToGateLoops,
      reviewDispatchCount: this._reviewDispatchCount,
      discoveryDispatchCount: this._discoveryDispatchCount,
      planDispatchCount: this._planDispatchCount,
      implementationDispatchCount: this._implementationDispatchCount,
      planEmptyParkCount: this._planEmptyParkCount,
      tokenLedger: this._tokenLedger.toJSON(),
      tokenSavings: this._tokenLedger.savings,
      ingestSources: Object.freeze([...this._ingestSources])
    };
  }

  public toSnapshot(): StateMachineSnapshot {
    return {
      version: STATE_SCHEMA_VERSION,
      currentStage: this._stage.value,
      mode: this._mode,
      issue: this.issue,
      milestoneTitle: this._milestoneTitle,
      baseBranch: this._baseBranch,
      worktree: this._worktree ? this._worktree.toJSON() : null,
      planDir: this._planDir,
      planPath: this._planPath,
      approvedPlanDigest: this._approvedPlanDigest,
      approvedPlanPath: this._approvedPlanPath,
      triagePayload: this._triagePayload,
      triageDisposition: this._triageDisposition ? this._triageDisposition.toJSON() : null,
      // Issue #573: written ONLY when non-empty, so legacy snapshots stay
      // byte-identical.
      ...(this._triageEvidence.length > 0
        ? {
            triageEvidence: Object.freeze(this._triageEvidence.map((e) => e.toJSON()))
          }
        : {}),
      ...(this._triageProposal ? { triageProposal: this._triageProposal.toJSON() } : {}),
      ...(this._lastTriageApproval
        ? { lastTriageApproval: this._lastTriageApproval.toJSON() }
        : {}),
      ...(this._ciWatch ? { ciWatch: this._ciWatch.toJSON() } : {}),
      ...(this._triageEntry ? { triageEntry: this._triageEntry.toJSON() } : {}),
      createdAt: this._createdAt,
      updatedAt: this._updatedAt,
      history: Object.freeze([...this._history]),
      pausedAtGate: this._pausedAtGate,
      pausedAtTimestamp: this._pausedAtTimestamp,
      totalHumanWaitMs: this._totalHumanWaitMs,
      planRevisionCount: this._planRevisionCount,
      implementToGateLoops: this._implementToGateLoops,
      reviewDispatchCount: this._reviewDispatchCount,
      discoveryDispatchCount: this._discoveryDispatchCount,
      planDispatchCount: this._planDispatchCount,
      implementationDispatchCount: this._implementationDispatchCount,
      planEmptyParkCount: this._planEmptyParkCount,
      pullRequest: this._pullRequest,
      discoveryMutationBaseline: this._discoveryMutationBaseline,
      // Issue #541: written only when measured, so a run that never measured a
      // baseline serializes byte-identically to the pre-#541 checkpoint.
      ...(this._planBaselineSnapshot ? { planBaselineSnapshot: this._planBaselineSnapshot } : {}),
      // Issue #525 (#457 AC5): written ONLY when recorded, so a run that never
      // approved a plan serializes byte-identically to the pre-#525 checkpoint.
      ...(this._approvedPlanSnapshot ? { approvedPlanSnapshot: this._approvedPlanSnapshot } : {}),
      // Issue #432 (AC7): written ONLY when non-empty. A conditional spread
      // keeps a run with no deviation byte-identical to the pre-#432 snapshot.
      ...(this._planDeviations.length > 0
        ? { planDeviations: Object.freeze([...this._planDeviations]) }
        : {}),
      // Issue #604: written ONLY when non-empty, so a run with no recorded
      // token usage serializes byte-identically to the pre-#604 checkpoint.
      ...(this._tokenLedger.size > 0
        ? { tokenLedger: Object.freeze(this._tokenLedger.toJSON()) }
        : {}),
      // Issue #609: written ONLY when non-empty, so legacy checkpoints stay
      // byte-identical.
      ...(this._ingestSources.length > 0
        ? { ingestSources: Object.freeze([...this._ingestSources]) }
        : {}),
      // Issue #610: written ONLY when recorded, so legacy checkpoints stay
      // byte-identical.
      ...(this._specPath ? { specPath: this._specPath } : {}),
      ...(this._specHash ? { specHash: this._specHash } : {}),
      ...(this._specAssumptions ? { specAssumptions: true } : {}),
      // Issue #606: written ONLY when present/non-zero, so legacy checkpoints
      // serialize byte-identically until a lease is actually acquired.
      ...(this._activeLease ? { activeLease: this._activeLease.toJSON() } : {}),
      ...(this._leaseAbandonCount > 0 ? { leaseAbandonCount: this._leaseAbandonCount } : {}),
      // Issue #614: written ONLY when a clean-room policy is active, so legacy
      // checkpoints serialize byte-identically.
      ...(this._cleanRoom ? { cleanRoom: this._cleanRoom.toJSON() } : {})
    };
  }

  public toJSON(): StateMachineSnapshot {
    return this.toSnapshot();
  }

  public static fromSnapshot(snapshot: StateMachineSnapshot): StateMachine {
    if (!snapshot || typeof snapshot !== 'object') {
      throw new ValidationError('snapshot', snapshot, 'State snapshot must be an object.');
    }

    const stage = new Stage(snapshot.currentStage);
    const mode = snapshot.mode || MODE_STANDARD;
    const worktree = snapshot.worktree ? WorktreeDescriptor.fromJSON(snapshot.worktree) : null;
    let issue = IssueNumber.tryFrom(snapshot.issue);
    if (!issue && worktree) {
      const inferred = IssueNumber.inferFromContext({
        worktreePath: worktree.worktreePath,
        branch: worktree.branch
      });
      if (inferred !== null) {
        issue = IssueNumber.tryFrom(inferred);
      }
    }
    const milestoneTitle = snapshot.milestoneTitle || null;
    const baseBranch = snapshot.baseBranch || null;
    const planDir = snapshot.planDir || null;
    const planPath = snapshot.planPath || null;
    const approvedPlanDigest = snapshot.approvedPlanDigest || null;
    const approvedPlanPath = snapshot.approvedPlanPath || null;
    const triagePayload = snapshot.triagePayload || null;
    // A legacy checkpoint (no `triageDisposition` key) and a malformed one
    // both load as `null` — `fromJSON` never throws.
    const triageDisposition = TriageDisposition.fromJSON(snapshot.triageDisposition);
    // A legacy checkpoint has no `pullRequest` key: null means "not recorded",
    // never "delivered" (issue #315, AC-24). An unrecognised status is treated
    // as `missing` — the honest reading when the record is unusable.
    const rawPullRequest = snapshot.pullRequest;
    const pullRequest: RecordedPullRequest | null =
      rawPullRequest && typeof rawPullRequest === 'object'
        ? {
            number: typeof rawPullRequest.number === 'number' ? rawPullRequest.number : null,
            url: typeof rawPullRequest.url === 'string' && rawPullRequest.url.trim() ? rawPullRequest.url : null,
            status:
              rawPullRequest.status === 'created' ||
              rawPullRequest.status === 'existing' ||
              rawPullRequest.status === 'merged' ||
              rawPullRequest.status === 'missing'
                ? rawPullRequest.status
                : 'missing'
          }
        : null;

    return new StateMachine({
      stage,
      mode,
      issue,
      milestoneTitle,
      baseBranch,
      worktree,
      planDir,
      planPath,
      approvedPlanDigest,
      approvedPlanPath,
      triagePayload,
      triageDisposition,
      triageEvidence: hydrateTriageEvidence(snapshot.triageEvidence),
      triageProposal: snapshot.triageProposal ?? null,
      lastTriageApproval: snapshot.lastTriageApproval ?? null,
      ciWatch: snapshot.ciWatch ?? null,
      triageEntry: snapshot.triageEntry ?? null,
      createdAt: snapshot.createdAt,
      updatedAt: snapshot.updatedAt,
      history: snapshot.history || [],
      pausedAtGate: snapshot.pausedAtGate || null,
      pausedAtTimestamp: snapshot.pausedAtTimestamp || null,
      totalHumanWaitMs: typeof snapshot.totalHumanWaitMs === 'number' ? snapshot.totalHumanWaitMs : 0,
      planRevisionCount: typeof snapshot.planRevisionCount === 'number' ? snapshot.planRevisionCount : 0,
      implementToGateLoops: typeof snapshot.implementToGateLoops === 'number' ? snapshot.implementToGateLoops : 0,
      reviewDispatchCount: typeof snapshot.reviewDispatchCount === 'number' ? snapshot.reviewDispatchCount : 0,
      discoveryDispatchCount:
        typeof snapshot.discoveryDispatchCount === 'number' ? snapshot.discoveryDispatchCount : 0,
      planDispatchCount: typeof snapshot.planDispatchCount === 'number' ? snapshot.planDispatchCount : 0,
      implementationDispatchCount:
        typeof snapshot.implementationDispatchCount === 'number'
          ? snapshot.implementationDispatchCount
          : 0,
      planEmptyParkCount:
        typeof snapshot.planEmptyParkCount === 'number' ? snapshot.planEmptyParkCount : 0,
      pullRequest,
      discoveryMutationBaseline:
        snapshot.discoveryMutationBaseline &&
        isWorkspaceMutationBaseline(snapshot.discoveryMutationBaseline)
          ? snapshot.discoveryMutationBaseline
          : null,
      planDeviations: hydrateRecordedPlanDeviations(snapshot.planDeviations),
      // A legacy checkpoint has no `planBaselineSnapshot` key: it loads as
      // `null`, which is "no pre-state evidence", never "clean" (issue #541).
      planBaselineSnapshot:
        snapshot.planBaselineSnapshot && isPlanBaselineSnapshot(snapshot.planBaselineSnapshot)
          ? snapshot.planBaselineSnapshot
          : null,
      // A legacy checkpoint has no `approvedPlanSnapshot` key: it loads as
      // `null`, which means "unverified", never "broken" (issue #525).
      approvedPlanSnapshot:
        snapshot.approvedPlanSnapshot && isApprovedPlanSnapshot(snapshot.approvedPlanSnapshot)
          ? snapshot.approvedPlanSnapshot
          : null,
      // A legacy checkpoint has no `tokenLedger` key: it loads as an empty
      // ledger; malformed entries are dropped by the ledger hydrator (#604).
      tokenLedger: snapshot.tokenLedger ?? null,
      ingestSources: snapshot.ingestSources ?? null,
      specPath: snapshot.specPath ?? null,
      specHash: snapshot.specHash ?? null,
      specAssumptions: snapshot.specAssumptions === true,
      // Legacy checkpoints load as no lease / zero abandonments (#606).
      activeLease: snapshot.activeLease ?? null,
      leaseAbandonCount:
        typeof snapshot.leaseAbandonCount === 'number' ? snapshot.leaseAbandonCount : 0,
      // Malformed/absent clean-room policy loads as null (issue #614).
      cleanRoom: CleanRoomPolicy.fromJSON(snapshot.cleanRoom)
    });
  }

  public static fromJSON(json: StateMachineSnapshot): StateMachine {
    return StateMachine.fromSnapshot(json);
  }

  public static createInitial(options: {
    mode?: ExecutionMode;
    issue?: number | string | null;
    milestoneTitle?: string | null;
    baseBranch?: string | null;
    worktree?: WorktreeDescriptor | null;
    planDir?: string | null;
    planPath?: string | null;
    triagePayload?: string | null;
  } = {}): StateMachine {
    return new StateMachine({
      stage: new Stage(STAGE_INITIALIZED),
      mode: options.mode || MODE_STANDARD,
      issue: IssueNumber.tryFrom(options.issue),
      milestoneTitle: options.milestoneTitle,
      baseBranch: options.baseBranch,
      worktree: options.worktree,
      planDir: options.planDir,
      planPath: options.planPath
    });
  }
}
