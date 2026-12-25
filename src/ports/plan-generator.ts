/**
 * codeloop - PlanGeneratorPort Interface
 *
 * Port interface for persistent plan directory scaffolding, templating,
 * and execution log maintenance.
 */

import type { EtherSandboxEvidence, IngestSourceRecord, StageTokenUsageSerialized, TokenSavingsSummary } from '../domain';

export interface ScaffoldParams {
  readonly projectRoot?: string;
  readonly issue?: number | string | null;
  readonly title?: string | null;
  readonly type?: string | null;
  readonly labels?: readonly string[];
  readonly templatesDir?: string;
  /**
   * The checkpoint's tracked directory (issue #283). Explicit intent wins over
   * the derived slug — but a populated sibling report still wins over an empty
   * tracked directory, which is what heals the orphaned-report case.
   *
   * A checkpoint hint may additionally be IGNORED for an ad-hoc run whose
   * folder belongs to another title — see `planDirIsCheckpoint` (issue #383).
   */
  readonly planDir?: string | null;
  /**
   * True when `planDir` is the CHECKPOINT's tracked directory rather than an
   * explicit `--plan-dir` (issue #383). An ad-hoc run is keyed by its TITLE, so
   * a checkpoint tracking a DIFFERENT title's folder is a stale hint.
   */
  readonly planDirIsCheckpoint?: boolean;
}

export interface ScaffoldResult {
  readonly planDir: string;
  readonly folderName: string;
  readonly type: 'discovery' | 'implementation';
  readonly planPath: string;
  readonly mirrorPath: string;
  readonly summaryPath: string;
  /** `mkdir` actually happened this run (issue #240/Defect 5). */
  readonly directoryCreated: boolean;
  /** Any of plan/mirror/summary was actually written this run. */
  readonly filesCreated: boolean;
  /** The target directory already existed and was reused. */
  readonly adoptedExisting: boolean;
  /** The checkpoint's folder was ignored because it names another ad-hoc title (issue #383). */
  readonly checkpointDirIgnored?: boolean;
}

/** One gate that was declared but never executed (issue #284). */
export interface SummaryNotRunEntry {
  readonly id: string;
  readonly label?: string;
  readonly reason: string;
}

/**
 * One declared smoke check and its verdict (issue #325, AC-17).
 *
 * Structurally identical to the domain's `GateSmokeCheck`; declared here so the
 * port stays dependency-free. `passed: null` means "ran without reporting a
 * verdict" and renders as an unknown mark — never as a pass.
 */
export interface SummarySmokeCheck {
  readonly id: string;
  readonly label?: string;
  readonly passed: boolean | null;
}

/** One filed plan deviation, as the summary renders it (issue #432). */
export interface SummaryPlanDeviation {
  readonly id: string;
  readonly planSection: string;
  readonly planLiteral: string;
  readonly implementedAssertion: string;
  readonly acknowledged: boolean;
}

/** One PLAN revision, as `## Plan Revisions` renders it (issue #525, #456). */
export interface SummaryPlanRevision {
  readonly round: number;
  readonly timestamp: string;
  readonly enteredFrom: string | null;
  readonly dispatched: boolean;
  readonly note: string | null;
}

export interface AbortTeardownMetrics {
  readonly processesTerminated?: number;
  readonly terminatedProcessesCount?: number;
  readonly indexLockRemoved?: boolean;
  readonly containersTerminated?: number;
  readonly worktreesQuarantined?: number;
  readonly worktreesQuarantineFailed?: number;
  readonly worktreesQuarantineSkipped?: number;
  /** Ether cleanup counters (issue #608). */
  readonly removedSandboxes?: number;
  readonly removedNetworks?: number;
  readonly removedResources?: Readonly<Record<string, number>>;
  readonly etherCleanupStatus?: string;
  readonly etherCleanupOk?: boolean;
}

export interface SummaryUpdateData {
  readonly stage?: string;
  readonly status?: string;
  readonly subagent?: string;
  readonly model?: string;
  readonly duration?: string;
  readonly notes?: string;
  /**
   * The remediation ROUND this write belongs to (issue #376, AC14).
   *
   * Absent or `1` addresses the unlabelled `<N>. Stage` row exactly as before.
   * `R > 1` names `${base} (round R)`: the first such write renames the plain
   * row to `${base} (round 1)` and appends the `R` row after it, so a later
   * round can never silently replace an earlier one.
   */
  readonly round?: number;
  /**
   * Whether a missing round row may be CREATED by cloning the plain row
   * (issue #525, #490). Defaults to `true`, so every existing caller is
   * unaffected. A revision/self-correction entry passes `false`: it dispatched
   * no subagent, so a cloned row would name work that never ran.
   */
  readonly createIfMissing?: boolean;
  /**
   * The Quality Gate's OWN timer for this round (issue #376, AC16).
   *
   * The Duration column carries ONE clock — the wall clock — so the gate's
   * self-reported number renders as a named note beside the table instead of
   * packing two units into a non-summable cell. `text` is pre-rendered by the
   * application layer (`formatGateReportedDuration`).
   */
  readonly gateSelfReport?: {
    readonly round: number;
    readonly text: string;
  };
  readonly buildStatus?: string;
  readonly testsStatus?: string;
  /** The CI watch outcome (issue #575). Tri-state: undefined leaves untouched. */
  readonly ciStatus?: string | null;
  readonly reviewNote?: string;
  /**
   * ONE review note PER ROUND (issue #284, AC6; re-scoped by issue #376, AC17).
   *
   * `## Review Notes` accumulates one bullet per round, sorted by round. A
   * SECOND round no longer erases the first: the section keeps every verdict
   * and marks the highest round ` (current)`. With a single round the bullet is
   * byte-identical to the pre-#376 shape.
   */
  readonly reviewRecord?: {
    readonly round: number;
    readonly verdict: string;
    readonly baseCommit: string | null;
    readonly timestamp: string;
    readonly summary: string;
  };
  /**
   * Gates that were declared but NOT executed (issue #284). Rendered as one
   * `- **Not Run:** …` line, so "never attempted" is distinguishable from
   * "passed". Tri-state (issue #338): `undefined` leaves the line untouched,
   * `[]` removes it, a non-empty list replaces it.
   */
  readonly notRun?: readonly SummaryNotRunEntry[];
  /**
   * Finalizes the summary when the run lands at COMPLETED (issue #284).
   *
   * Any stage row still `PENDING` / `IN PROGRESS` becomes `NOT RECORDED`, and
   * the metric defaults become `not recorded`. A completed run must never read
   * as one that has not started.
   */
  readonly finalize?: boolean;
  /**
   * The filed report's build system (issue #338). Tri-state, like the list
   * metrics below: `undefined` leaves the line untouched, `null` REMOVES it
   * (this round filed no report, so it names no ecosystem).
   */
  readonly buildSystem?: string | null;
  readonly detectedEcosystems?: readonly string[] | string;
  /**
   * Commands THIS round measured (issue #338). `undefined` leaves the line
   * untouched, `[]` removes it, a non-empty list replaces it.
   */
  readonly executedCommands?: readonly string[];
  /**
   * Declared smoke checks, each with its own verdict (issue #325, AC-17).
   * Rendered as its own line so the command list stays commands only.
   * `undefined` leaves the line untouched, `[]` removes it.
   */
  readonly smokeChecks?: readonly SummarySmokeCheck[];
  /**
   * The round's smoke-protocol verdict (issue #338): a wire token
   * (`PASSED` / `FAILED` / `NOT_DECLARED`) or `SMOKE_PROTOCOL_NOT_REPORTED`.
   * `undefined` leaves the line untouched; `null` removes it.
   */
  readonly smokeProtocol?: string | null;
  readonly commitHash?: string;
  readonly commitMessage?: string;
  readonly commitTimestamp?: string;
  readonly planRevisionCount?: number;
  /**
   * The PLAN revisions themselves (issue #525, #456). Tri-state: `undefined`
   * leaves `## Plan Revisions` untouched, an empty list with count `0` removes
   * it, and a non-empty list replaces it with one bullet per revision.
   */
  readonly planRevisions?: readonly SummaryPlanRevision[];
  /**
   * The implementer's filed plan deviations (issue #432).
   *
   * Tri-state, like every other metric: `undefined` leaves the line untouched,
   * `[]` removes it, a non-empty list renders one line naming each record and
   * its acknowledgement state.
   */
  readonly planDeviations?: readonly SummaryPlanDeviation[];
  readonly prComments?: readonly string[] | string;
  readonly commitRejection?: {
    readonly targetStage?: string;
    readonly reason?: string;
  } | string;
  readonly abortEvent?: {
    readonly timestamp: string;
    readonly stage: string;
    readonly subagent?: string;
    readonly filesTouched?: readonly string[];
    readonly teardownMetrics?: AbortTeardownMetrics | string;
    readonly reason?: string;
  };
  /** Additive Ether sandbox evidence line (issue #608). */
  readonly sandboxEvidence?: EtherSandboxEvidence | null;
  /**
   * Per-stage token usage (issue #604). Tri-state: `undefined` leaves the
   * token sections untouched, `[]` (or `tokenSavings: null`) removes them, and
   * a non-empty list replaces them.
   */
  readonly tokenLedger?: readonly StageTokenUsageSerialized[];
  readonly tokenSavings?: TokenSavingsSummary | null;
  /**
   * Per-source ingest records (issue #609). Tri-state: `undefined` leaves
   * `## Ingest Sources` untouched, `[]` removes it, non-empty replaces it.
   */
  readonly ingestSources?: readonly IngestSourceRecord[];
}

export interface GeneratePlanOptions {
  readonly targetDir: string;
  /**
   * The canonical folder name DERIVED by this call, when the caller derived
   * one (issue #364 review). Omit it when `targetDir` is an ADOPTED directory:
   * a pre-#364 folder name can exceed the 143-byte bound, and the filesystem
   * accepting the name is proof enough. The filename assertion always runs.
   */
  readonly folderName?: string | null;
  /**
   * The exact primary artifact to write (issue #283). When supplied, the
   * existing-primary reuse has already chosen it (e.g. a populated
   * `[Discovery] - <title>.md` that must be reused byte-for-byte).
   */
  readonly planPath?: string | null;
  readonly type?: 'discovery' | 'implementation';
  readonly title?: string;
  readonly issueNumber?: number | string;
  readonly date?: string;
  readonly variables?: Record<string, unknown>;
  readonly overwrite?: boolean;
  readonly createMirror?: boolean;
  readonly templatesDir?: string | null;
}

export interface GeneratePlanResult {
  readonly planPath: string;
  readonly mirrorPath: string | null;
  readonly content: string;
  /** The spec content when it differs from `content` (discovery scaffolds). */
  readonly mirrorContent: string | null;
  readonly created: boolean;
  readonly mirrorCreated: boolean;
}

export interface GenerateSummaryLogOptions {
  readonly targetDir: string;
  readonly projectName?: string;
  readonly issueNumber?: number | string;
  readonly timestamp?: string;
  readonly variables?: Record<string, unknown>;
  readonly overwrite?: boolean;
  readonly templatesDir?: string | null;
}

export interface GenerateSummaryLogResult {
  readonly summaryPath: string;
  readonly content: string;
  readonly created: boolean;
}

export interface ResolvePlanOptions {
  readonly projectRoot?: string;
  readonly issue?: number | string | null;
  readonly planPath?: string | null;
  readonly planDir?: string | null;
  readonly title?: string | null;
  readonly stage?: string;
}

export interface ResolvedPlanLocation {
  readonly planDir: string;
  readonly planPath: string;
  readonly planFileName: string;
  readonly summaryPath?: string;
}

export interface PlanGeneratorPort {
  /**
   * Scaffolds an issue plan directory with templates and execution summary.
   */
  scaffoldPlanDirectory(params: ScaffoldParams): ScaffoldResult;

  /**
   * The plan type a scaffold would resolve from a title + labels (issue #364).
   *
   * `--type auto` delegates here, so a `--dry-run` can preview the SAME
   * artifact prefix the real run writes (`[Discovery] - ` vs
   * `[Implementation] - `) instead of always guessing implementation.
   * Optional so existing fake generators need no change.
   */
  detectPlanType?(title: string, labels?: readonly string[]): 'discovery' | 'implementation';

  /**
   * Generates a plan document in targetDir.
   */
  generatePlan(options: GeneratePlanOptions): GeneratePlanResult;

  /**
   * Generates summary log in targetDir.
   */
  generateSummaryLog(options: GenerateSummaryLogOptions): GenerateSummaryLogResult;

  /**
   * Updates stage status or metrics in an existing CodeLoop Summary.md file.
   */
  updateSummaryLog(summaryFilePath: string, updateData: SummaryUpdateData): boolean;

  /**
   * Finds the existing plan directory for an issue.
   */
  findPlanDirectory(projectRoot: string, issueNumber: number | string, title?: string): string | null;

  /**
   * Resolves the target plan directory and plan specification file.
   */
  resolvePlanFile(options: ResolvePlanOptions): ResolvedPlanLocation | null;

  /**
   * Resolves the existing summary log path for a task's plan directory
   * (issue #604). Optional so existing doubles stay source-compatible.
   */
  resolveSummaryPath?(options: ResolvePlanOptions): string | null;

  /**
   * Resolves the digest path for one ingest source inside the canonical plan
   * directory (issue #609). Optional so existing test doubles remain
   * source-compatible.
   */
  resolveIngestDigestPath?(
    options: ResolvePlanOptions & { readonly sourceName: string; readonly title?: string | null }
  ): { readonly planDir: string; readonly path: string; readonly title: string } | null;

  /**
   * Writes one ingest source's distilled markdown digest into the canonical
   * plan directory (issue #609), overwriting on re-record.
   */
  writeIngestDigest?(
    options: ResolvePlanOptions & {
      readonly sourceName: string;
      readonly title?: string | null;
      readonly content: string;
    }
  ): { readonly planDir: string; readonly path: string; readonly created: boolean } | null;

  /**
   * Resolves the persisted INTERVIEW spec.md path inside the canonical plan
   * directory (issue #610). Optional so existing test doubles stay compatible.
   */
  resolveSpecPath?(options: ResolvePlanOptions): { readonly planDir: string; readonly path: string } | null;

  /**
   * Writes the INTERVIEW spec.md into the canonical plan directory (issue #610).
   */
  writeSpecDocument?(
    options: ResolvePlanOptions & { readonly content: string }
  ): { readonly planDir: string; readonly path: string; readonly created: boolean } | null;

  /**
   * Replaces a plan document's content in place (issue #610). Optional so
   * existing test doubles stay compatible.
   */
  writePlanDocument?(planPath: string, content: string): boolean;

  /**
   * Reads the plan document content from disk.
   */
  readPlanDocument(planPath: string): string;

  /**
   * Returns the sha256 of the NORMALIZED plan bytes (issue #298), or `null`
   * when the file cannot be read. Checkbox ticks and line-ending noise are
   * normalized away, so they are not plan edits.
   *
   * Optional: a legacy/external mock without it simply reports plan integrity
   * as UNVERIFIED instead of failing.
   */
  hashPlanDocument?(planPath: string): string | null;

  /**
   * Returns the sha256 of already-NORMALIZED plan bytes (issue #525).
   *
   * The durable approved-plan snapshot stores the normalized text, so a
   * checkpoint can re-hash what was approved without the plan directory.
   * Optional: a legacy mock without it reports the snapshot as unverifiable.
   */
  hashPlanContent?(content: string): string | null;

  /**
   * Rewrites an approved plan's `**Status:**` line to `APPROVED` (issue #525).
   *
   * Idempotent and touches no other line. Returns `true` only when the bytes
   * actually changed; a missing file returns `false`. Optional so existing
   * fakes need no change.
   */
  markPlanApproved?(planPath: string): boolean;
}
