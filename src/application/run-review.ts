/**
 * codeloop - RunReviewUseCase
 *
 * Coordinates AI Review phase execution:
 * 1. Validates lifecycle stage rules (current stage must be QUALITY_GATE or REVIEW).
 * 2. Advances StateMachine transition: QUALITY_GATE -> REVIEW.
 *    Issue #455: that hop is certified through the ONE shared
 *    `certifyReviewExit` chokepoint, the same guard set `transition REVIEW`
 *    uses, and consumes the filed report after a successful commit.
 * 3. Resolves Reviewer Subagent configuration and model routing.
 * 4. Discovers and ingests repository standards (via StandardsRepository).
 * 5. Resolves approved plan document and extracts Acceptance Criteria.
 * 6. Assembles focused review task prompt.
 * 7. Executes review inspection and parses ReviewVerdict:
 *    - APPROVED: transitions to STAGE_COMMIT.
 *    - CHANGES_REQUESTED: loops back to STAGE_IMPLEMENT with self-correction guidance.
 *    - SKIPPED: transitions to STAGE_COMMIT as an advisory (no reviewer/critique available).
 * 8. Updates CodeLoop Summary.md with review verdict and duration.
 * 9. Checkpoints pipeline state to StateRepository.
 */

import {
  StateMachine,
  STAGE_NONE,
  STAGE_QUALITY_GATE,
  STAGE_REVIEW,
  STAGE_COMMIT,
  STAGE_IMPLEMENT,
  STAGE_COMPLETED,
  MODE_STANDARD,
  ROLE_REVIEWER,
  SUMMARY_STAGE_AI_REVIEW,
  SUMMARY_STAGE_QUALITY_GATES,
  VERDICT_APPROVED,
  VERDICT_CHANGES_REQUESTED,
  VERDICT_SKIPPED,
  NOTE_EXECUTING_REVIEW,
  NOTE_REVIEW_APPROVED,
  NOTE_REVIEW_CHANGES_REQUESTED,
  NOTE_REVIEW_SKIPPED,
  NOTE_REVIEW_REOPENED_FROM_COMMIT,
  GATE_COMMIT,
  deriveStageDuration,
  ReviewVerdict,
  ReviewSource,
  REVIEW_SOURCE_REVIEWER_OUTPUT,
  REVIEW_SOURCE_CRITIQUE_REPORT,
  REVIEW_SOURCE_SKIPPED,
  REVIEW_SOURCE_REVIEWER_OUTPUT_ESCALATED,
  REVIEW_SOURCE_REVIEWER_OUTPUT_ESCALATED_UNVERIFIABLE,
  REVIEW_SOURCE_REVIEWER_OUTPUT_ESCALATED_CLEAN_ROOM,
  parseCleanRoomViolations,
  type CleanRoomViolation,
  InvalidTransitionError,
  ReviewerSubagentError,
  RefutationRefusedError,
  AiReviewReport,
  AiReviewFinding,
  FindingRefutation,
  AppliedFindingRefutation,
  RefutationResolution,
  resolveFindingRefutations,
  NonActionableFindingSummary,
  NOTE_REFUTATION_NO_REPORT,
  NOTE_REFUTATION_REQUIRES_APPROVED,
  NOTE_REFUTATION_REQUIRES_VERDICT,
  excerptFindingBody,
  formatCritiqueIgnoredAffirmations,
  DEFAULT_CRITIQUE_REVIEW_TIMEOUT_MS,
  DIFF_EXCLUDE_ARGS,
  // Issue #432: the analysis of an approved plan literal and of the delivered
  // change set the verdict's evidence must appear in.
  parseAcEvidence,
  classifyAcEvidence,
  formatAcEvidenceRequiredMessage,
  formatAcEvidenceMalformedMessage,
  extractOutOfScopeDeclarations,
  acLabelOfUnverifiableEntry,
  findOutOfScopeDeclarationForAc,
  formatAcEvidenceOperatorStepDiagnostic,
  formatAcEvidenceOperatorStepRemedy,
  formatAcEvidenceOperatorStepSummary,
  ValidationError,
  AC_EVIDENCE_STATUS_MET,
  AC_EVIDENCE_STATUS_OUT_OF_SCOPE,
  MSG_AC_EVIDENCE_UNMEASURED,
  type AcEvidenceParseIssue,
  type AcEvidenceReport,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  DiffAnalyzer,
  // Issue #445 (AC2): a supplied Tier 1 report is evidence only when its
  // provenance sidecar names THIS review's base, HEAD and change-set content.
  DEFAULT_BASE_BRANCH,
  critiqueProvenanceMismatch,
  formatCritiqueProvenanceUnbound,
  type CritiqueProvenance,
  // Issue #524 (AC6): mirrored domain symbols for the Quality Gate summary row.
  SUMMARY_STATUS_COMPLETED,
  SUMMARY_STATUS_FAILED,
  SUMMARY_STATUS_NOT_RECORDED,
  STATUS_PASSED,
  STATUS_FAILED,
  EVIDENCE_NOT_RECORDED,
  DURATION_NOT_RECORDED,
  SMOKE_PROTOCOL_NOT_REPORTED,
  formatStageDuration,
  formatGateReportedDuration,
  measureStageWindowMs,
  parseQualityGateTargets,
  formatActNotRunReason,
  type GateReportNotRun
} from '../domain';
import {
  StateRepository,
  ConfigRepository,
  PlanGeneratorPort,
  StandardsRepository,
  CritiquePort,
  CritiqueResolution,
  CritiqueInstallerPort,
  ConfirmationPromptPort,
  CommandExecutorPort,
  GateReportRepositoryPort,
  SummaryNotRunEntry
} from '../ports';
import { ResolveSubagentUseCase, SubagentDescriptor } from './resolve-subagent';
import { computeChangeSetDigest, resolveDeliveredChangeSet } from './delivered-change-set';
import { certifyReviewExit, type CertifiedGateEvidence } from './certify-review-exit';
import {
  hashSpecContent,
  specCriteriaForReview,
  verifyPlanSpecHash
} from './interview-contract';

export interface RunReviewParams {
  readonly issue?: number | string | null;
  readonly planPath?: string | null;
  readonly planDir?: string | null;
  readonly standardsPath?: string | null;
  readonly userInstructions?: string | null;
  readonly workingDiff?: string | null;
  readonly reviewOutput?: string | null;
  /**
   * A Tier 1 critique report that was produced ELSEWHERE (issue #269, R2/R3).
   *
   * It is the DEDUPED evidence path (issue #297): the report still informs the
   * reviewer prompt and it still drives the TWO-TIER INVARIANT (see
   * `applyTwoTierInvariant`). When it is supplied the critique CLI is not
   * executed — the same evidence, no second subprocess.
   */
  readonly priorCritiqueReport?: AiReviewReport | null;
  /**
   * The provenance sidecar published beside a supplied Tier 1 report
   * (issue #445). It names the base ref and HEAD the report was produced from;
   * `null` when absent, unreadable or a stdin report.
   */
  readonly critiqueProvenance?: CritiqueProvenance | null;
  readonly critiqueReport?: string | null;
  readonly staged?: boolean;
  readonly baseRef?: string;
  readonly dryRun?: boolean;
  readonly configPath?: string | null;
  readonly workspaceDir?: string;
  readonly confirmationPrompt?: ConfirmationPromptPort;
  readonly critiqueInstaller?: CritiqueInstallerPort;
  /**
   * True only when a human can answer prompts. Defaults to true for backwards
   * compatibility; the CLI composition root and the readline adapter both enforce
   * TTY so a non-interactive session can never block (issue #218 AC6).
   */
  readonly interactive?: boolean;
  /**
   * Operator refutations for THIS run (issue #349).
   *
   * Each one names a blocking finding (`path:line[#severity]`) that the
   * operator has verified is false, plus a mandatory reason. They are resolved
   * AFTER the verdict is parsed and BEFORE anything is saved, so a refused
   * refutation leaves the checkpoint byte-identical.
   */
  readonly refutations?: readonly FindingRefutation[];
}

export interface RunReviewResult {
  /**
   * True when the review stage did not block the pipeline — i.e. the verdict was
   * APPROVED, or SKIPPED as an advisory because no reviewer output or critique
   * report was produced (issue #236). Only a genuine CHANGES_REQUESTED is false.
   */
  readonly passed: boolean;
  readonly verdict: ReviewVerdict;
  /**
   * WHERE the recorded verdict came from (issue #269).
   *
   * - `reviewer-output` — the dispatched Reviewer subagent's verdict block
   *   (Tier 2), filed through `codeloop review --verdict-file`.
   * - `critique-report` — the critique CLI's report (Tier 1).
   * - `skipped` — the advisory fail-open: no reviewer output and no critique
   *   report (issue #236).
   * - `reviewer-output+critique-escalation` — the reviewer APPROVED and the
   *   TWO-TIER INVARIANT escalated the verdict because the critique report
   *   carried a blocking/error finding. The source names BOTH contributors so
   *   it can never claim the reviewer asked for changes the reviewer never
   *   asked for (issue #269, R3).
   */
  readonly reviewSource?: ReviewSource;
  /**
   * True when a real (non-bypassed) Tier 1 critique report informed this
   * verdict (issue #297, AC10). Persisted beside `reviewVerdict`/`reviewSource`
   * so a recorded verdict can be audited after the fact: a reviewer verdict
   * recorded with `critiqueVerified: false` was never cross-checked. Issue #445
   * (AC2): a report SUPPLIED from elsewhere also has to be bound — its
   * `.provenance.json` sidecar must name this review's base and HEAD — so a
   * report describing another change set never certifies this one.
   */
  readonly critiqueVerified: boolean;
  /**
   * The captured cause when the Tier 1 critique run threw (issue #524, AC4).
   * `null` when it did not throw (or was not executed).
   */
  readonly critiqueError?: string | null;
  readonly currentStage: string;
  /**
   * The stage the checkpoint was at BEFORE this call transitioned it — the
   * stage a `--dry-run` leaves on disk (#248).
   */
  readonly previousStage?: string;
  /** True when this was a simulation (#248). */
  readonly dryRun?: boolean;
  readonly stateMachine: StateMachine;
  readonly reviewerDef: SubagentDescriptor;
  readonly taskPrompt: string;
  readonly standardsContent: string | null;
  readonly acceptanceCriteria: readonly string[];
  readonly durationMs: number;
  /**
   * The reviewer's OWN status, before the two-tier invariant could escalate it
   * (issue #297). `null` when no reviewer block was supplied this round.
   *
   * It is set from the same local that feeds the transition metadata, so the
   * `--json` payload and the checkpoint can never disagree — and a re-run that
   * supplied no block cannot inherit the previous round's status (#284 D7).
   */
  readonly reviewerVerdict: string | null;
  /** The reviewed HEAD commit (full sha), or `null` when it could not be read. */
  readonly reviewedBaseCommit: string | null;
  /** Which review round this verdict belongs to (1-based, #284). */
  readonly reviewRound: number;
  readonly critiqueReport?: string | null;
  readonly updateNotification?: string | null;
  readonly autoInstalled?: boolean;
  /**
   * Every refutation APPLIED this round, in command-line order (issue #349).
   * Always present: `[]` when the run carried none. This is the machine-readable
   * mirror of the checkpoint's `reviewRefutations` for the round just computed —
   * never read back from history (same currency rule as `reviewerVerdict`).
   */
  readonly refutations: readonly AppliedFindingRefutation[];
  /**
   * The severity-blocking findings that were exempted because their bodies
   * request no change (issue #349). `[]` for a clean or bypassed report.
   */
  readonly nonActionableFindings: readonly NonActionableFindingSummary[];
  /**
   * The AC evidence classification for THIS round (issue #432, AC5).
   *
   * Always present so `--json` can report the current run; the CHECKPOINT
   * provenance is conditional (`reviewAcEvidence` is written only when the
   * reviewer reported the block AND something failed verification — AC7).
   */
  readonly acEvidence: RunReviewAcEvidence;
  /**
   * Reviewer-reported clean-room violations for THIS round (issue #614).
   * Always present: `[]` when the task has no clean-room policy, when no
   * marker was reported, or on the idempotent return.
   */
  readonly cleanRoomViolations: readonly CleanRoomViolation[];
  /**
   * True when this call matched a verdict already recorded for the same HEAD
   * at COMMIT and therefore made no mutation (issue #606).
   */
  readonly idempotent?: boolean;
}

/** The review's per-AC evidence resolution against the delivered change set. */
export interface RunReviewAcEvidence {
  readonly reported: boolean;
  readonly measured: boolean;
  readonly baseRef: string | null;
  /** AC labels verified as met. */
  readonly verified: readonly string[];
  /** `AC<n> — <path>` entries whose evidence is not in the delivered set. */
  readonly unverifiable: readonly string[];
  /** AC labels the reviewer explicitly declared out of scope. */
  readonly outOfScope: readonly string[];
  /**
   * Every block line the parser rejected (issue #435, D4). Always present —
   * `[]` when the block was absent or parsed cleanly.
   */
  readonly issues: readonly AcEvidenceParseIssue[];
  /** A note when the change set could not be measured (never an escalation). */
  readonly note?: string;
}

function cleanBulletLine(rawLine: string): string {
  return rawLine
    .replace(/^[-*+]\s+/, '')
    .replace(/^\d+\.\s+/, '')
    .replace(/^\[[ xX]\]\s+/, '')
    .trim();
}

/**
 * What escalated a verdict, if anything (issue #269, R3).
 *
 * - `critique` — a Tier 1 critique report carried a blocking/error finding;
 * - `unfulfilled-criteria` — the verdict block itself listed unfulfilled
 *   Acceptance Criteria.
 */
export type ReviewEscalation =
  | 'critique'
  | 'unverifiable-evidence'
  | 'unfulfilled-criteria';

/**
 * The outcome of the TWO-TIER INVARIANT.
 */
export interface TwoTierInvariantOutcome {
  readonly verdict: ReviewVerdict;
  /**
   * What escalated the verdict, or `null` when nothing did. The recorded
   * SOURCE is derived from it, so the source can never claim the reviewer
   * produced a status the reviewer did not produce.
   */
  readonly escalatedBy: ReviewEscalation | null;
}

/**
 * The TWO-TIER INVARIANT: a Tier 1 critique report may ESCALATE a verdict to
 * CHANGES_REQUESTED (issue #269, R3).
 *
 * Any actionable critical or error violation from critique, or an APPROVED
 * verdict whose own block lists unfulfilled Acceptance Criteria, mandates
 * CHANGES_REQUESTED. Bypassed reports carry zero findings, but the guard also
 * guarantees a stray finding on a bypassed report can never overwrite SKIPPED
 * with CHANGES_REQUESTED.
 *
 * Issue #349 makes the local gate content-aware: only findings that REQUEST a
 * change count (`AiReviewReport.blockingFindings()`), and an operator
 * refutation may exclude a verified-false one from the escalation. Neither
 * mechanism is silent — the summary names both the ignored affirmations and the
 * refuted count — and the reviewer's own verdict is never rewritten by them.
 *
 * Extracted as a PURE function so the escalation is testable on its own and
 * so the recorded verdict and the recorded source can never drift apart: the
 * caller derives the source from `escalatedBy`, not from a guess.
 *
 * The third parameter is optional on purpose: with it omitted the helper uses
 * the report's own `blockingFindings()`, so every two-argument caller keeps
 * the pre-#349 behaviour exactly.
 */
/**
 * Deduplicates findings by identity key (`path:line:severity:body`) (#339
 * audit extra E5).
 *
 * The escalated verdict now carries the WHOLE tier-2 report beside the
 * tier-1 verdict's findings, so a finding present in both must not double-count
 * in `findingsCount`. Blocking behaviour is untouched — this only widens what
 * the `--json` surface REPORTS.
 */
function dedupeFindings(findings: readonly AiReviewFinding[]): AiReviewFinding[] {
  const seen = new Set<string>();
  const unique: AiReviewFinding[] = [];
  for (const finding of findings) {
    const key = `${finding.path}:${finding.line}:${finding.severity}:${finding.body}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    unique.push(finding);
  }
  return unique;
}

export function applyTwoTierInvariant(
  verdict: ReviewVerdict,
  aiReport: AiReviewReport | null,
  refutations?: RefutationResolution,
  unverifiable: readonly string[] = [],
  outOfScopeDeclarations: readonly string[] = []
): TwoTierInvariantOutcome {
  // ONE source for "what still blocks": the resolution when the caller supplied
  // one (computed from the SAME `blockingFindings()` call), otherwise the
  // report's own actionability-aware set.
  const remaining: readonly AiReviewFinding[] = refutations
    ? refutations.remaining
    : aiReport && !aiReport.bypassed
      ? aiReport.blockingFindings()
      : [];

  if (aiReport && !aiReport.bypassed && remaining.length > 0) {
    const critiqueCriteria: string[] = [];
    const critiqueRemediation: string[] = [];
    for (const finding of remaining) {
      critiqueCriteria.push(`[Critique ${finding.severity.toUpperCase()}] ${finding.path}:${finding.line} - ${finding.body}`);
      critiqueRemediation.push(`Fix ${finding.severity} in ${finding.path}:${finding.line}: ${finding.body}`);
    }
    // Neither exemption is ever silent: the escalation names the number it
    // ignored and the number the operator refuted, so no count silently shrinks.
    const refutedClause =
      refutations && refutations.applied.length > 0
        ? ` (${refutations.applied.length} refuted by the operator)`
        : '';
    const ignoredCount = aiReport.nonActionableBlockingFindings().length;
    const ignoredClause =
      ignoredCount > 0 ? ` ${formatCritiqueIgnoredAffirmations(ignoredCount)}` : '';
    // #339 (audit extra E5): the escalated verdict keeps EVERY report finding
    // (deduplicated), not just the surviving blocking ones — `ReviewVerdict.
    // findingsCount` is `findings.length`, and the JSON surface must distinguish
    // "1 error + 12 warnings" from "1 error". Two exclusions are deliberate:
    // an operator-REFUTED finding stays out (issue #349 — a refutation is an
    // operator fact, U4), and duplicates of tier-1 findings are collapsed.
    // `remaining` (blocking only) still drives the summary, criteria,
    // remediation and the escalation decision itself.
    const refutedIndices = new Set(
      (refutations?.applied ?? []).map((applied) => applied.findingIndex)
    );
    const reportFindings = aiReport.findings.filter(
      (_finding, index) => !refutedIndices.has(index)
    );
    return {
      escalatedBy: 'critique',
      verdict: new ReviewVerdict({
        status: VERDICT_CHANGES_REQUESTED,
        summary: `Review failed: Automated critique detected ${remaining.length} blocking/error violation(s)${refutedClause}.${ignoredClause} ${verdict.summary}`,
        unfulfilledCriteria: [...verdict.unfulfilledCriteria, ...critiqueCriteria],
        remediationGuidance: [...verdict.remediationGuidance, ...critiqueRemediation],
        confidenceLevel: aiReport.confidence.level,
        findings: dedupeFindings([...verdict.findings, ...reportFindings])
      })
    };
  }

  // Issue #432 (AC5): an AC the reviewer counted `met` on evidence that is not
  // in the delivered change set cannot certify the round. The escalation names
  // the AC and the path; the reviewer is never silently overruled.
  //
  // Issue #506: when the plan's own `- **Out of Scope:**` declaration names that
  // AC, the refusal also quotes the declaration and names `out-of-scope`. The
  // verdict STILL escalates — matching free-form plan prose must never grant
  // acceptance — so only the diagnostic is sharpened, never `escalatedBy`.
  //
  // Issue #512: the diagnostic fires only for a POSITIVE declaration — the AC
  // label must share a clause with a non-delivery predicate. A declaration that
  // merely mentions the label (including one that says the AC is in scope)
  // returns `null`, so the `declaration === null` branch below keeps the
  // pre-#506 criterion and remediation byte-identical.
  if (unverifiable.length > 0 && verdict.isApproved()) {
    const criteria: string[] = [];
    const remediation: string[] = [];
    let declaredOutOfScope = 0;
    for (const entry of unverifiable) {
      const criterion = `[Unverifiable evidence] ${entry} is not in the delivered change set`;
      const ac = acLabelOfUnverifiableEntry(entry);
      const declaration = findOutOfScopeDeclarationForAc(ac, outOfScopeDeclarations);
      if (ac === null || declaration === null) {
        criteria.push(criterion);
        remediation.push(`Cite tracked evidence for ${criterion}`);
        continue;
      }
      declaredOutOfScope += 1;
      criteria.push(`${criterion}. ${formatAcEvidenceOperatorStepDiagnostic(declaration)}`);
      remediation.push(formatAcEvidenceOperatorStepRemedy(ac));
    }
    const declaredClause =
      declaredOutOfScope > 0 ? ` ${formatAcEvidenceOperatorStepSummary(declaredOutOfScope)}` : '';
    return {
      escalatedBy: 'unverifiable-evidence',
      verdict: new ReviewVerdict({
        status: VERDICT_CHANGES_REQUESTED,
        summary: `Review requested changes: ${unverifiable.length} acceptance criterion/criteria name evidence outside the delivered change set.${declaredClause} ${verdict.summary}`,
        unfulfilledCriteria: [...verdict.unfulfilledCriteria, ...criteria],
        remediationGuidance: [...verdict.remediationGuidance, ...remediation],
        confidenceLevel: verdict.confidenceLevel,
        findings: verdict.findings
      })
    };
  }

  if (verdict.unfulfilledCriteria.length > 0 && verdict.isApproved()) {
    return {
      escalatedBy: 'unfulfilled-criteria',
      verdict: new ReviewVerdict({
        status: VERDICT_CHANGES_REQUESTED,
        summary: `Review requested changes: Unfulfilled Acceptance Criteria detected. ${verdict.summary}`,
        unfulfilledCriteria: verdict.unfulfilledCriteria,
        remediationGuidance:
          verdict.remediationGuidance.length > 0
            ? verdict.remediationGuidance
            : verdict.unfulfilledCriteria.map((ac) => `Fulfill acceptance criterion: ${ac}`),
        confidenceLevel: verdict.confidenceLevel,
        findings: verdict.findings
      })
    };
  }

  return { escalatedBy: null, verdict };
}

/**
 * Issue #610: deterministic spec-criteria gate. Any SC label not marked `met`
 * in the reviewer's `AC_EVIDENCE` block (or named as unfulfilled), plus any
 * recorded spec-hash mismatch, is appended to `UNFULFILLED_AC` so the existing
 * two-tier invariant escalates an APPROVED verdict to CHANGES_REQUESTED.
 */
export function applySpecCriteriaGate(
  verdict: ReviewVerdict,
  acReport: AcEvidenceReport,
  specCriteria: readonly { readonly label: string; readonly text: string }[],
  hashMismatch: string | null
): ReviewVerdict {
  const criteria = [...verdict.unfulfilledCriteria];
  const remediation = [...verdict.remediationGuidance];
  const has = (criterion: string): boolean => criteria.some((item) => item.includes(criterion));

  if (hashMismatch) {
    if (!has(hashMismatch)) {
      criteria.push(hashMismatch);
      remediation.push(
        `Restore spec.md or the plan's recorded - **Spec Hash:** line so the recorded spec hash matches spec.md: ${hashMismatch}`
      );
    }
  }

  const metLabels = new Set(
    acReport.entries
      .filter((entry) => entry.status === AC_EVIDENCE_STATUS_MET)
      .map((entry) => entry.ac)
  );
  for (const criterion of specCriteria) {
    const listed = verdict.unfulfilledCriteria.some(
      (item) => item.startsWith(criterion.label) || item.includes(`[spec.md] ${criterion.label}:`)
    );
    if (metLabels.has(criterion.label) && !listed) continue;
    const text = `[spec.md] ${criterion.label}: ${criterion.text}`;
    if (!has(text)) {
      criteria.push(text);
      remediation.push(
        `Meet spec.md criterion ${criterion.label} and cite delivered evidence for ${criterion.label} in AC_EVIDENCE.`
      );
    }
  }

  if (criteria.length === verdict.unfulfilledCriteria.length && remediation.length === verdict.remediationGuidance.length) {
    return verdict;
  }
  const summary = hashMismatch ? `${verdict.summary} ${hashMismatch}` : verdict.summary;
  return new ReviewVerdict({
    status: verdict.status,
    summary,
    unfulfilledCriteria: criteria,
    remediationGuidance: remediation,
    confidenceLevel: verdict.confidenceLevel,
    findings: verdict.findings
  });
}

export interface CleanRoomViolationGateOutcome {
  readonly verdict: ReviewVerdict;
  /** True when the input verdict was not already CHANGES_REQUESTED. */
  readonly escalated: boolean;
}

/**
 * Issue #614: any reviewer-reported clean-room violation forces
 * CHANGES_REQUESTED. Pure so the verdict and the recorded source can never
 * drift apart; preserves the reviewer's confidence and findings.
 */
export function applyCleanRoomViolationGate(
  verdict: ReviewVerdict,
  violations: readonly CleanRoomViolation[]
): CleanRoomViolationGateOutcome {
  if (!violations || violations.length === 0) {
    return { verdict, escalated: false };
  }
  const criteria = violations.map(
    (violation) =>
      `[CLEAN_ROOM_VIOLATION] Forbidden path accessed: ${violation.path} — ${violation.evidence}`
  );
  const remediation = violations.map(
    (violation) =>
      `Resolve CLEAN_ROOM_VIOLATION for forbidden path "${violation.path}": remove any dependency on it and reimplement from the allowed inputs only.`
  );
  return {
    escalated: !verdict.isChangesRequested(),
    verdict: new ReviewVerdict({
      status: VERDICT_CHANGES_REQUESTED,
      summary: `Review failed: ${violations.length} clean-room violation(s) recorded. ${verdict.summary}`,
      unfulfilledCriteria: [...verdict.unfulfilledCriteria, ...criteria],
      remediationGuidance: [...verdict.remediationGuidance, ...remediation],
      confidenceLevel: verdict.confidenceLevel,
      findings: verdict.findings
    })
  };
}

export function extractAcceptanceCriteria(planContent: string | null | undefined): readonly string[] {
  if (!planContent || typeof planContent !== 'string') {
    return Object.freeze([]);
  }

  const lines = planContent.split('\n');
  const criteria: string[] = [];
  let inAcSection = false;
  // Issue #432: fenced blocks are not plan text. A plan legitimately embeds a
  // fixture plan (and its `- **Acceptance Criteria:**` bullets) inside a smoke
  // check; those must never reach the reviewer as this plan's criteria.
  let fence = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();

    if (line.startsWith('```')) {
      fence = !fence;
      continue;
    }
    if (fence) {
      continue;
    }

    // Check for Acceptance Criteria section header
    if (
      line.match(/^#{1,4}\s+.*Acceptance\s+Criteria/i) ||
      line.match(/^-\s+\*\*Acceptance\s+Criteria:?\*\*/i) ||
      line.match(/^\*\*Acceptance\s+Criteria:?\*\*/i)
    ) {
      inAcSection = true;

      // Check if criterion is on the same line after colon
      const inline = line.replace(/^.*?Acceptance\s+Criteria:?\*{0,2}\s*/i, '').trim();
      const lower = inline.toLowerCase();
      if (
        inline.length > 0 &&
        !inline.startsWith('-') &&
        !inline.startsWith('#') &&
        lower !== 'none' &&
        lower !== 'none.' &&
        lower !== 'n/a'
      ) {
        criteria.push(cleanBulletLine(inline));
      }
      continue;
    }

    // If in AC section, collect list items until next section
    if (inAcSection) {
      if (line.startsWith('#') || line.match(/^-\s+\*\*[A-Za-z]/)) {
        inAcSection = false;
        continue;
      }

      if (line.startsWith('-') || line.startsWith('*') || line.match(/^\d+\./)) {
        const cleaned = cleanBulletLine(line);
        if (cleaned.length > 0 && cleaned.toLowerCase() !== 'none' && cleaned.toLowerCase() !== 'n/a') {
          criteria.push(cleaned);
        }
      }
    }
  }

  return Object.freeze(criteria);
}

/**
 * Why a FILED `APPROVED` verdict cannot be certified, or `null` (issue #435).
 *
 * The delivered-evidence guard (#432) was opt-in: a verdict with no
 * `AC_EVIDENCE:` block resolved zero evidence and still approved. A filed
 * `APPROVED` verdict is now refused — before any checkpoint write — when the
 * plan declares at least one extractable criterion and the block is absent, or
 * when a reported block parsed no entry at all (a block that says nothing
 * cannot certify anything).
 *
 * A refusal, not an escalation to `CHANGES_REQUESTED`: there is nothing for the
 * implementer to fix, and an escalation would attribute the reviewer's omission
 * to the code. The exemptions are deliberate — the critique-only path derives
 * its verdict from the report (it can never carry a block), a reviewer's own
 * `CHANGES_REQUESTED` certifies nothing, and a plan with no extractable
 * criterion has nothing to certify against.
 */
function filedVerdictEvidenceRefusal(
  filingPath: boolean,
  verdict: ReviewVerdict,
  report: AcEvidenceReport,
  criteria: readonly string[]
): string | null {
  if (!filingPath) return null;
  if (!verdict.isApproved()) return null;

  if (!report.reported) {
    return criteria.length > 0 ? formatAcEvidenceRequiredMessage(criteria.length) : null;
  }

  if (report.entries.length === 0) {
    return formatAcEvidenceMalformedMessage(report.issues ?? []);
  }

  return null;
}

export class RunReviewUseCase {
  private readonly stateRepo: StateRepository;
  private readonly configRepo: ConfigRepository;
  private readonly planGenerator: PlanGeneratorPort;
  private readonly standardsRepo?: StandardsRepository;
  private readonly critique?: CritiquePort;
  private readonly commandExecutor?: CommandExecutorPort;
  private readonly resolveSubagentUseCase: ResolveSubagentUseCase;
  private readonly critiqueInstaller?: CritiqueInstallerPort;
  private readonly confirmationPrompt?: ConfirmationPromptPort;
  /**
   * The gate evidence channel (issue #455). Optional so all 1–9 argument
   * constructions keep compiling, but a `QUALITY_GATE -> REVIEW` exit fails
   * CLOSED without it: the shared chokepoint treats an absent repository as
   * "nothing filed", exactly as `transition REVIEW` does.
   */
  private readonly gateReportRepo?: GateReportRepositoryPort;

  constructor(
    stateRepo: StateRepository,
    configRepo: ConfigRepository,
    planGenerator: PlanGeneratorPort,
    standardsRepo?: StandardsRepository,
    critique?: CritiquePort,
    commandExecutor?: CommandExecutorPort,
    resolveSubagentUseCase?: ResolveSubagentUseCase,
    critiqueInstaller?: CritiqueInstallerPort,
    confirmationPrompt?: ConfirmationPromptPort,
    gateReportRepo?: GateReportRepositoryPort
  ) {
    this.stateRepo = stateRepo;
    this.configRepo = configRepo;
    this.planGenerator = planGenerator;
    this.standardsRepo = standardsRepo;
    this.critique = critique;
    this.commandExecutor = commandExecutor;
    this.resolveSubagentUseCase =
      resolveSubagentUseCase ?? new ResolveSubagentUseCase(configRepo, undefined, undefined, critique);
    this.critiqueInstaller = critiqueInstaller;
    this.confirmationPrompt = confirmationPrompt;
    this.gateReportRepo = gateReportRepo;
  }

  public async execute(params: RunReviewParams = {}): Promise<RunReviewResult> {
    const workspace = params.workspaceDir || process.cwd();
    const startTime = Date.now();

    // A verdict was REQUESTED but arrived EMPTY (issue #269, R1). The
    // operator asked for the reviewer's verdict, so the verdict was never
    // read — and the only safe answer is a LOUD failure. Falling through to
    // the critique path would record a `SKIPPED` verdict, which is a silent
    // downgrade of the reviewer's real one.
    if (
      params.reviewOutput !== undefined &&
      params.reviewOutput !== null &&
      params.reviewOutput.trim().length === 0
    ) {
      throw new ReviewerSubagentError(
        'parse',
        'Reviewer verdict output is empty: a verdict that was never read must fail loudly.'
      );
    }

    /**
     * Whether the dispatched reviewer's verdict block was supplied (issues
     * #269, #297).
     *
     * This is NO LONGER a licence to skip Tier 1. #269 skipped critique to keep
     * the recording path off the network; #297 showed the cost — a self-filed
     * `APPROVED` was never cross-checked, so an `error` finding could be
     * overruled by the very verdict it should fail. The critique still runs on
     * this path (bounded, non-interactive); `priorCritiqueReport` is the dedupe.
     */
    const filingPath =
      typeof params.reviewOutput === 'string' && params.reviewOutput.trim().length > 0;

    // 1. Load active pipeline state checkpoint
    const snapshot = await this.stateRepo.load();
    if (!snapshot) {
      throw new InvalidTransitionError(
        STAGE_NONE,
        STAGE_REVIEW,
        MODE_STANDARD,
        'Cannot run review: No pipeline state found. Run "codeloop implement" and "codeloop next" first.'
      );
    }

    const sm = StateMachine.fromSnapshot(snapshot);

    // Issue #606: a verdict already recorded for this exact HEAD at COMMIT is
    // idempotent — return the recorded outcome without a second verdict,
    // transition, summary write or ledger event.
    if (sm.currentStage === STAGE_COMMIT && params.dryRun !== true) {
      let recordedMetadata: Record<string, unknown> | null = null;
      for (let index = sm.history.length - 1; index >= 0; index -= 1) {
        const metadata = sm.history[index].metadata;
        if (typeof metadata?.reviewVerdict === 'string' && metadata.reviewVerdict.length > 0) {
          recordedMetadata = metadata;
          break;
        }
      }
      const recordedStatus = recordedMetadata?.reviewVerdict;
      if (
        recordedMetadata &&
        (recordedStatus === VERDICT_APPROVED ||
          recordedStatus === VERDICT_CHANGES_REQUESTED ||
          recordedStatus === VERDICT_SKIPPED)
      ) {
        const recordedBaseCommit =
          typeof recordedMetadata.reviewedBaseCommit === 'string'
            ? recordedMetadata.reviewedBaseCommit
            : null;
        const currentHead = await this.readReviewedBaseCommit(sm.worktree?.worktreePath || workspace);
        if (recordedBaseCommit !== null && currentHead !== null && recordedBaseCommit === currentHead) {
          let recordedVerdict: ReviewVerdict;
          if (recordedStatus === VERDICT_SKIPPED) {
            recordedVerdict = ReviewVerdict.skipped();
          } else {
            const tokens =
              typeof recordedMetadata.reviewTokens === 'string'
                ? recordedMetadata.reviewTokens
                : '';
            try {
              recordedVerdict = tokens.trim().length > 0
                ? ReviewVerdict.parse(tokens)
                : new ReviewVerdict({
                    status: recordedStatus,
                    summary: `Recorded review verdict: ${recordedStatus}`
                  });
            } catch {
              recordedVerdict = new ReviewVerdict({
                status: recordedStatus,
                summary: `Recorded review verdict: ${recordedStatus}`
              });
            }
          }
          const idempotentConfig = this.configRepo.loadConfig({
            customPath: params.configPath,
            cwd: workspace
          });
          const idempotentReviewerDef = this.resolveSubagentUseCase.execute({
            role: ROLE_REVIEWER,
            customConfig: idempotentConfig,
            workspaceDir: workspace
          });
          return {
            passed: recordedVerdict.isApproved() || recordedVerdict.isSkipped(),
            verdict: recordedVerdict,
            reviewSource:
              typeof recordedMetadata.reviewSource === 'string'
                ? (recordedMetadata.reviewSource as ReviewSource)
                : undefined,
            critiqueVerified: recordedMetadata.critiqueVerified === true,
            critiqueError:
              typeof recordedMetadata.critiqueError === 'string'
                ? recordedMetadata.critiqueError
                : null,
            currentStage: sm.currentStage,
            previousStage: sm.currentStage,
            dryRun: false,
            stateMachine: sm,
            reviewerDef: idempotentReviewerDef,
            taskPrompt: '',
            standardsContent: null,
            acceptanceCriteria: Object.freeze([]),
            durationMs: 0,
            reviewerVerdict:
              typeof recordedMetadata.reviewerVerdict === 'string'
                ? recordedMetadata.reviewerVerdict
                : null,
            reviewedBaseCommit: recordedBaseCommit,
            reviewRound:
              typeof recordedMetadata.reviewRound === 'number'
                ? recordedMetadata.reviewRound
                : Math.max(1, sm.history.filter((entry) => entry.stage === STAGE_REVIEW).length),
            critiqueReport: null,
            updateNotification: null,
            autoInstalled: false,
            refutations: Object.freeze([]),
            nonActionableFindings: Object.freeze([]),
            cleanRoomViolations: Object.freeze([]),
            acEvidence: {
              reported: false,
              measured: false,
              baseRef: sm.baseBranch ?? null,
              verified: Object.freeze([]),
              unverifiable: Object.freeze([]),
              outOfScope: Object.freeze([]),
              issues: Object.freeze([])
            },
            idempotent: true
          };
        }
      }
    }

    // Captured BEFORE any transition below: on a dry run this is the stage that
    // stays on disk, so the report must never present the unwritten next stage
    // as the current one (#248 AC-248.7).
    const previousStage = sm.currentStage;
    const activeIssue = params.issue || sm.issue;
    if (activeIssue) {
      sm.setIssue(activeIssue);
    }

    // 5. Resolve approved plan specification & extract Acceptance Criteria.
    //
    // Issue #455: hoisted ABOVE the transition so the certifying guards and the
    // reviewer prompt read the SAME bytes — one resolution, never two. For
    // `FilePlanGenerator.resolvePlanFile` only DISCOVERY branches on `stage`, so
    // resolving from QUALITY_GATE yields the identical document.
    const resolvedPlan = this.planGenerator.resolvePlanFile({
      projectRoot: workspace,
      issue: activeIssue,
      planPath: params.planPath,
      planDir: params.planDir || sm.planDir,
      stage: sm.currentStage
    });

    // Issue #455 (AC1/AC2/AC3): the direct `codeloop review` entry performs the
    // `QUALITY_GATE -> REVIEW` transition internally, so guarding only
    // `transition` left a bypass for EVERY certifying guard. It now certifies
    // through the same shared chokepoint `transition REVIEW` uses, before the
    // transition and before anything is written; `--dry-run` warns instead of
    // throwing.
    let certifiedGate: CertifiedGateEvidence | null = null;
    if (previousStage === STAGE_QUALITY_GATE) {
      certifiedGate = certifyReviewExit({
        stateMachine: sm,
        gateReportRepo: this.gateReportRepo,
        planGenerator: this.planGenerator,
        planPath: resolvedPlan?.planPath ?? sm.approvedPlanPath ?? null,
        planDir: sm.planDir ?? null,
        issue: activeIssue,
        workspaceDir: workspace,
        dryRun: params.dryRun
      });
    }

    // Issue #524 (AC6): carry gateNotRun onto the REVIEW entry and keep the
    // Quality Gate summary row in sync.
    let gateNotRun: readonly SummaryNotRunEntry[] = [];
    let gateWallMs: number | null = null;

    // 2. Enforce lifecycle transition rules
    if (sm.currentStage === STAGE_QUALITY_GATE) {
      if (certifiedGate) {
        gateNotRun = this.resolveNotRunReasons(
          certifiedGate.report.notRun,
          resolvedPlan?.planPath ?? sm.approvedPlanPath ?? null
        );
      }
      sm.transition(STAGE_REVIEW, {
        note: NOTE_EXECUTING_REVIEW,
        ...(certifiedGate?.metadata ?? {}),
        ...(gateNotRun.length > 0 ? { gateNotRun } : {})
      });
      if (certifiedGate) {
        gateWallMs = measureStageWindowMs(sm.history, STAGE_QUALITY_GATE);
      }
    } else if (sm.currentStage === STAGE_REVIEW) {
      // Re-running review in REVIEW stage
    } else if (sm.currentStage === STAGE_COMPLETED) {
      sm.transition(STAGE_REVIEW, { note: NOTE_EXECUTING_REVIEW });
    } else if (sm.currentStage === STAGE_COMMIT) {
      // A dispatched reviewer's verdict can arrive while the pipeline ALREADY
      // rests at the COMMIT gate (issue #269). That is precisely the live
      // defect: the commit gate reported "No AI review verdict is recorded for
      // this task" while the reviewer was holding a genuine APPROVED verdict
      // that had NO channel to reach the checkpoint. The verdict is the
      // reviewer's own record of the review, so it must still be recordable —
      // and it must still be able to FAIL the gate.
      //
      // `COMMIT -> REVIEW` is not a legal transition and the transition table
      // is NOT widened (issue #269 invariant 1), so the machine is re-opened
      // through the legal route `COMMIT -> QUALITY_GATE -> REVIEW`. The quality
      // gate had already run — reaching the COMMIT gate requires it — so this
      // is a bookkeeping re-entry, not a re-run.
      //
      // The stale COMMIT pause is consumed here: the human wait at the commit
      // gate is over (a verdict arrived), so it must not keep claiming
      // "waiting for a human" while the machine sits at REVIEW. It is
      // re-recorded below, because the verdict leaves the machine at COMMIT
      // and the operator waits there again (#315).
      if (sm.pausedAtGate) {
        sm.resumeFromGate();
      }
      sm.transition(STAGE_QUALITY_GATE, { note: NOTE_REVIEW_REOPENED_FROM_COMMIT });
      sm.transition(STAGE_REVIEW, { note: NOTE_EXECUTING_REVIEW });
    } else {
      throw new InvalidTransitionError(
        sm.currentStage,
        STAGE_REVIEW,
        sm.mode,
        `Cannot run review from stage '${sm.currentStage}'. Pipeline must be in '${STAGE_QUALITY_GATE}', '${STAGE_COMPLETED}' (or re-running in '${STAGE_REVIEW}').`
      );
    }

    // Issue #524 (AC1): count review rounds AFTER the transition that opens
    // the round, so the round that ran is the round recorded.
    const reviewRound = Math.max(
      1,
      sm.history.filter((entry) => entry.stage === STAGE_REVIEW).length
    );

    // 3. Load config and resolve subagent descriptor
    const config = this.configRepo.loadConfig({
      customPath: params.configPath,
      cwd: workspace
    });

    const reviewerDef = this.resolveSubagentUseCase.execute({
      role: ROLE_REVIEWER,
      customConfig: config,
      workspaceDir: workspace
    });

    // 4. Ingest repository standards
    const standardsContent = this.standardsRepo
      ? this.standardsRepo.loadStandards({
          customPath: params.standardsPath,
          cwd: workspace
        })
      : null;

    // eslint-disable-next-line no-useless-assignment
    let planContent = '';
    let acceptanceCriteria: readonly string[] = Object.freeze([]);
    let outOfScopeDeclarations: readonly string[] = Object.freeze([]);
    let specPathResolved: string | null = null;
    let specHash: string | null = null;
    let specHashMismatch: string | null = null;
    let specCriteria: readonly { readonly label: string; readonly text: string }[] = Object.freeze([]);

    if (resolvedPlan && resolvedPlan.planPath) {
      try {
        planContent = this.planGenerator.readPlanDocument(resolvedPlan.planPath);
        acceptanceCriteria = extractAcceptanceCriteria(planContent);
        outOfScopeDeclarations = extractOutOfScopeDeclarations(planContent);
      } catch {
        // Plan read failure non-fatal, proceed with empty criteria
      }
    }

    // Issue #610: resolve spec.md beside the plan and verify the recorded hash.
    if (typeof this.planGenerator.resolveSpecPath === 'function') {
      try {
        const resolvedSpec = this.planGenerator.resolveSpecPath({
          projectRoot: workspace,
          issue: activeIssue,
          planPath: resolvedPlan?.planPath ?? params.planPath,
          planDir: params.planDir || sm.planDir
        });
        if (resolvedSpec) {
          specPathResolved = resolvedSpec.path;
          const specContent = this.planGenerator.readPlanDocument(resolvedSpec.path);
          specHash = hashSpecContent(specContent);
          const verification = verifyPlanSpecHash(planContent, specContent);
          if (!verification.ok) {
            specHashMismatch = `[spec.md] hash mismatch — ${verification.reason}`;
          }
          specCriteria = specCriteriaForReview(specContent);
        }
      } catch {
        // Absent/unreadable spec.md leaves the plan-only path unchanged.
      }
    }

    const reviewCwd = sm.worktree?.worktreePath || workspace;
    const declaredBaseRef = params.baseRef || sm.baseBranch || undefined;
    // Issue #523 (AC1-AC3): the base this review CERTIFIES. Every consumer
    // below receives THIS value — the gateway flag, the delivered change set,
    // the prompt diff and the audit record. `resolveDeliveredChangeSet` keeps
    // its own `HEAD` fallback (#432) for other callers, but the review never
    // reaches it.
    const reviewedBaseRef = declaredBaseRef ?? DEFAULT_BASE_BRANCH;
    // Issue #284 (AC6): the commit this verdict was made AGAINST. The worktree,
    // not the repo root — the reviewed diff is the worktree's. The name is a
    // historical misnomer (it stores the reviewed HEAD, not the base, which
    // lives in `reviewedBaseRef`); renaming it would touch every snapshot
    // consumer for no acceptance value (issue #445, out of scope).
    const reviewedBaseCommit = await this.readReviewedBaseCommit(reviewCwd);
    // Issue #452: the same change set as CONTENT. Only a supplied report needs
    // it, and `null` means "could not measure" — which can never bind.
    const reviewedChangeSetDigest = params.priorCritiqueReport
      ? await computeChangeSetDigest({ commandExecutor: this.commandExecutor, cwd: reviewCwd })
      : null;

    // Issue #432 (AC5): measure the change set the reviewed worktree delivers.
    // `measured: false` on any git failure — never a guess.
    const deliveredChangeSet = await resolveDeliveredChangeSet({
      commandExecutor: this.commandExecutor,
      cwd: reviewCwd,
      baseRef: reviewedBaseRef
    });

    let updateNotification: string | null = null;
    let autoInstalled = false;

    // Tier 1: Execute Automated Critique Diagnostics (if CritiquePort available)
    //
    // Issue #297: Tier 1 is NOT disabled by a supplied reviewer verdict. The
    // critique run is the cross-check that makes a filed `APPROVED` trustworthy;
    // `priorCritiqueReport` is the dedupe when the evidence was already
    // produced. On the filing path the run is non-interactive (no install
    // prompt, no update check) and carries a bounded timeout.
    let aiReport: AiReviewReport | null = null;
    let critiqueError: string | null = null;
    let critiqueReportText: string | null = params.critiqueReport || null;
    let critiqueResolution: CritiqueResolution | null = null;

    const shouldExecuteCritique = Boolean(this.critique) && !params.priorCritiqueReport;

    if (shouldExecuteCritique && this.critique) {
      const prompt = params.confirmationPrompt ?? this.confirmationPrompt;
      const installer = params.critiqueInstaller ?? this.critiqueInstaller;

      let resolution = typeof this.critique.resolveReviewer === 'function'
        ? await Promise.resolve(this.critique.resolveReviewer(reviewCwd))
        : { source: 'system_path' as const, path: 'critique', isAvailable: true };
      critiqueResolution = resolution;

      // Auto-install fallback prompt if critique CLI is absent and confirmation
      // prompt is available. NEVER on the filing path: a dispatched reviewer's
      // verdict must be recordable without mutating the operator's machine.
      // Skipped when the session is non-interactive: this prompt defaults to
      // "yes", so an unguarded CI/cron run would both block and silently mutate
      // the machine.
      if (!filingPath && !resolution.isAvailable && prompt && installer && params.interactive !== false && !params.dryRun) {
        const confirmed = await prompt.confirm(
          'Critique CLI is not installed. Would you like to install it automatically? [Y/n]',
          true
        );
        if (confirmed) {
          const installResult = await installer.install();
          if (installResult.success) {
            autoInstalled = true;
            if (typeof this.critique.resolveReviewer === 'function') {
              resolution = await Promise.resolve(this.critique.resolveReviewer(reviewCwd));
              critiqueResolution = resolution;
            }
          }
        }
      }

      // Non-blocking version update check with 24-hour cache TTL. A dry run
      // skips it entirely: the check writes the update cache (#248, R13). The
      // filing path skips it too: it is a side effect the verdict does not need.
      if (!filingPath && !params.dryRun && resolution.isAvailable && resolution.path && installer && typeof this.critique.getVersion === 'function') {
        try {
          const currentVer = await this.critique.getVersion(resolution.path);
          const versionInfo = await installer.checkUpdateAvailable(currentVer, {
            resolvedPath: resolution.path,
            timeoutMs: 3000
          });
          if (versionInfo.isOutdated && versionInfo.currentVersion && versionInfo.latestVersion) {
            updateNotification = `💡 A new version of critique is available (v${versionInfo.currentVersion} -> v${versionInfo.latestVersion}).\n   Run \`codeloop critique update\` to upgrade.`;
          }
        } catch {
          // Non-blocking, ignore errors
        }
      }

      try {
        aiReport = await this.critique.review({
          cwd: reviewCwd,
          staged: params.staged,
          baseRef: reviewedBaseRef,
          timeoutMs: filingPath ? DEFAULT_CRITIQUE_REVIEW_TIMEOUT_MS : undefined
        });
        if (aiReport) {
          critiqueReportText = aiReport.formatMarkdownReport();
        }
      } catch (err) {
        // Non-fatal if critique execution fails, but record the cause.
        critiqueError = err instanceof Error ? err.message : String(err);
        console.warn(`[codeloop] Warning: critique execution failed: ${critiqueError}`);
      }
    }

    // A report that was produced ELSEWHERE is the fallback: it still informs
    // the reviewer prompt and it still drives the TWO-TIER INVARIANT below,
    // even though the CLI was not executed for it (issue #269, R2/R3).
    if (!aiReport && params.priorCritiqueReport) {
      aiReport = params.priorCritiqueReport;
      critiqueReportText = aiReport.formatMarkdownReport();
    }

    let workingDiff = params.workingDiff;
    if (workingDiff === undefined && this.commandExecutor) {
      try {
        const targetBase = reviewedBaseRef;
        const diffCmd = params.staged
          ? `git diff --cached -- . ${DIFF_EXCLUDE_ARGS}`
          : `git diff ${targetBase} -- . ${DIFF_EXCLUDE_ARGS}`;
        const res = await this.commandExecutor.execute(diffCmd, { cwd: reviewCwd });
        if (res && typeof res.stdout === 'string' && res.stdout.trim()) {
          workingDiff = res.stdout;
        }
      } catch {
        // Non-fatal, let Reviewer subagent inspect diff on demand
      }
    }

    // Tier 2: Assemble focused review task prompt for Reviewer subagent
    const taskPrompt = this.resolveSubagentUseCase.buildReviewerTaskPrompt({
      issueNumber: activeIssue,
      baseBranch: reviewedBaseRef,
      acceptanceCriteria,
      standardsContent,
      workingDiff,
      critiqueReport: critiqueReportText,
      critiquePath: critiqueResolution?.isAvailable ? critiqueResolution.path : undefined,
      // Issue #445 (AC1): the Tier 1 command runs in the worktree whose diff
      // this verdict certifies, against the base resolved above.
      reviewCwd,
      userInstructions: params.userInstructions,
      workspaceDir: workspace,
      outOfScope: outOfScopeDeclarations,
      specCriteria,
      specPath: specPathResolved,
      specHash,
      config,
      cleanRoom: sm.cleanRoom
    });

    // Evaluate ReviewVerdict
    let verdict: ReviewVerdict;
    let reviewSource: ReviewSource;

    if (params.reviewOutput) {
      // Tier 2: reviewer-subagent output (binary APPROVED | CHANGES_REQUESTED contract).
      //
      // This branch is reachable ONLY through the `codeloop review` path
      // (issue #269): the CLI reads the dispatched Reviewer subagent's verdict
      // block and hands it in here. `ReviewVerdict.parse` refuses a block that
      // carries no `REVIEW_STATUS: APPROVED|CHANGES_REQUESTED` token — and
      // refuses a self-declared `SKIPPED` outright (issue #236's invariant) —
      // so the recorded verdict is the reviewer's or nothing.
      verdict = ReviewVerdict.parse(params.reviewOutput);
      reviewSource = REVIEW_SOURCE_REVIEWER_OUTPUT;
    } else if (aiReport && !aiReport.bypassed) {
      // Tier 1: a real critique report (bypassed reports mean "review not performed").
      verdict = ReviewVerdict.fromAiReviewReport(aiReport);
      reviewSource = REVIEW_SOURCE_CRITIQUE_REPORT;
    } else {
      // Path A (no critique port / critique returned null) AND Path B (bypassed
      // report — the production absence path): the review did not run at all.
      // Advisory fail-open (issue #236): never fabricate CHANGES_REQUESTED.
      verdict = ReviewVerdict.skipped(
        aiReport && aiReport.bypassed ? aiReport.summary : undefined,
        [
          'Configure critique (`codeloop critique install`) or dispatch the Reviewer subagent (`codeloop next`), then re-run the review.'
        ]
      );
      reviewSource = REVIEW_SOURCE_SKIPPED;
    }

    // Issue #614: a clean-room violation reported by the reviewer forces
    // CHANGES_REQUESTED BEFORE the filed-evidence refusal, so an APPROVED
    // verdict carrying a violation is recorded and escalated rather than
    // refused for missing AC evidence. Markers are honored only when the
    // checkpoint carries an active clean-room policy.
    const reviewerVerdictBeforeCleanRoom = filingPath ? verdict.status : null;
    const cleanRoomViolations = sm.cleanRoom
      ? parseCleanRoomViolations(params.reviewOutput)
      : [];
    const cleanRoomOutcome = applyCleanRoomViolationGate(verdict, cleanRoomViolations);
    verdict = cleanRoomOutcome.verdict;
    if (
      cleanRoomOutcome.escalated &&
      reviewSource === REVIEW_SOURCE_REVIEWER_OUTPUT
    ) {
      reviewSource = REVIEW_SOURCE_REVIEWER_OUTPUT_ESCALATED_CLEAN_ROOM;
    }

    // Two-Tier Invariant Enforcement:
    // Any critical or error violations from critique or unfulfilled ACs mandate CHANGES_REQUESTED.
    // Bypassed reports carry zero findings, but the guard also guarantees a stray
    // finding on a bypassed report can never overwrite SKIPPED with CHANGES_REQUESTED.
    //
    // The escalation is applied by the ONE pure helper, and the recorded
    // SOURCE is derived from what escalated it (issue #269, R3): a critique
    // escalation on a reviewer's verdict must never be reported as plain
    // `reviewer-output`, because that would claim the reviewer asked for
    // changes the reviewer never asked for.
    //
    // Issue #297: `reviewerVerdict` is the status the reviewer actually emitted,
    // captured BEFORE the invariant can rewrite it, and `critiqueVerified` says
    // whether real Tier 1 evidence informed the record. Together with
    // `reviewSource` they make the record auditable after the fact.
    // Issue #432 (AC5): classify the reviewer's cited evidence against the
    // delivered change set BEFORE the invariant can escalate the verdict.
    const acReport = parseAcEvidence(params.reviewOutput, {
      knownRefs: [reviewedBaseRef, sm.baseBranch ?? '']
    });

    // Issue #435 (D1): a filed APPROVED verdict must actually resolve the AC
    // evidence it certifies. The refusal is thrown BEFORE any checkpoint write
    // (and before the summary log) so a refused round leaves the state
    // byte-identical; `--dry-run` warns with the same text instead.
    const evidenceRefusal = filedVerdictEvidenceRefusal(
      filingPath,
      verdict,
      acReport,
      acceptanceCriteria
    );
    if (evidenceRefusal) {
      if (params.dryRun) {
        console.warn(`[codeloop] Warning: ${evidenceRefusal}`);
      } else {
        throw new ValidationError('acEvidence', acReport.issues ?? [], evidenceRefusal);
      }
    }

    const acEvidence = this.resolveAcEvidence(
      acReport,
      deliveredChangeSet,
      reviewCwd,
      reviewedBaseRef
    );
    if (acEvidence.note) {
      console.warn(`[codeloop] Note: ${acEvidence.note}`);
    }

    const reviewerVerdict = reviewerVerdictBeforeCleanRoom;
    // Issue #445 (AC2): a supplied report is evidence only when the provenance
    // sidecar the Tier 1 command published names THIS review's base and HEAD.
    // A report produced by this run is bound by construction (it ran in
    // reviewCwd with --commit reviewedBaseRef).
    const critiqueProvenance = params.critiqueProvenance ?? null;
    const provenanceMismatch = params.priorCritiqueReport
      ? critiqueProvenanceMismatch(
          critiqueProvenance,
          reviewedBaseRef,
          reviewedBaseCommit,
          reviewedChangeSetDigest
        )
      : null;
    const suppliedReportBound = provenanceMismatch === null;
    const critiqueVerified = Boolean(aiReport && !aiReport.bypassed && suppliedReportBound);
    if (params.priorCritiqueReport && aiReport && !aiReport.bypassed && !suppliedReportBound) {
      console.warn(
        `[codeloop] Note: ${formatCritiqueProvenanceUnbound({
          reportBase: critiqueProvenance?.baseRef ?? null,
          reportHead: critiqueProvenance?.headCommit ?? null,
          reviewedBase: reviewedBaseRef,
          reviewedHead: reviewedBaseCommit,
          mismatch: provenanceMismatch,
          reportDigest: critiqueProvenance?.changeSetDigest ?? null,
          reviewedDigest: reviewedChangeSetDigest
        })}`
      );
    }

    // Issue #349: resolve the operator's refutations BEFORE the invariant and
    // before ANY write. Every refusal below is fail-closed: it leaves the
    // checkpoint byte-identical and records nothing.
    //
    // Scope limits (deliberate, not incidental): the channel exists to release
    // a VERIFIED-FALSE Tier 1 finding, so it needs a filed reviewer verdict
    // (the critique-only path derives the verdict FROM the report — refuting
    // there would rewrite the verdict itself) and that verdict must be
    // `APPROVED` (a reviewer's own `CHANGES_REQUESTED` can never be rescued).
    const requestedRefutations = params.refutations ?? [];
    if (requestedRefutations.length > 0) {
      if (!filingPath) {
        throw new RefutationRefusedError('review', [NOTE_REFUTATION_REQUIRES_VERDICT]);
      }
      if (!verdict.isApproved()) {
        throw new RefutationRefusedError('review', [NOTE_REFUTATION_REQUIRES_APPROVED]);
      }
      if (!aiReport || aiReport.bypassed) {
        throw new RefutationRefusedError('review', [NOTE_REFUTATION_NO_REPORT]);
      }
    }
    const refutationResolution = resolveFindingRefutations(aiReport, requestedRefutations);
    if (refutationResolution.refusals.length > 0) {
      throw new RefutationRefusedError('review', refutationResolution.refusals);
    }

    // Issue #610: enforce spec.md criteria and the recorded spec hash against
    // the reviewer's verdict before the two-tier invariant runs.
    verdict = applySpecCriteriaGate(verdict, acReport, specCriteria, specHashMismatch);

    // Issue #349: the exemptions are never silent — the CLI prints this list on
    // stderr (both output modes) and `--json` carries it verbatim.
    const nonActionableFindings: readonly NonActionableFindingSummary[] =
      aiReport && !aiReport.bypassed
        ? aiReport.nonActionableBlockingFindings().map((finding) => ({
            path: finding.path,
            line: finding.line,
            severity: finding.severity,
            actionability: finding.actionability(),
            body: excerptFindingBody(finding.body)
          }))
        : [];

    const invariant = applyTwoTierInvariant(
      verdict,
      aiReport,
      refutationResolution,
      acEvidence.unverifiable,
      outOfScopeDeclarations
    );
    verdict = invariant.verdict;

    // Issue #432: an escalation the TOOL performed on the reviewer's APPROVED
    // verdict is recorded with both contributors, exactly like the critique
    // escalation (the source must never claim the reviewer asked for changes
    // the reviewer never asked for).
    if (
      invariant.escalatedBy === 'critique' &&
      reviewSource === REVIEW_SOURCE_REVIEWER_OUTPUT
    ) {
      reviewSource = REVIEW_SOURCE_REVIEWER_OUTPUT_ESCALATED;
    } else if (
      invariant.escalatedBy === 'unverifiable-evidence' &&
      reviewSource === REVIEW_SOURCE_REVIEWER_OUTPUT
    ) {
      reviewSource = REVIEW_SOURCE_REVIEWER_OUTPUT_ESCALATED_UNVERIFIABLE;
    }

    // ONE provenance object, spread into every transition arm: the records
    // cannot drift apart (issue #297, AC3/AC10; #284 adds the round + base).
    //
    // `reviewRefutations` is ADDITIVE and omitted when nothing was refuted, so
    // an unrefuted run's checkpoint is byte-identical to the pre-#349 one and
    // old snapshots (which never carry the key) stay valid (issue #349 §2.5.7b).
    const provenance = {
      reviewVerdict: verdict.status,
      reviewTokens: verdict.formatStructuredTokens(),
      reviewSource,
      critiqueVerified,
      ...(critiqueError ? { critiqueError } : {}),
      reviewRound,
      ...(reviewedBaseCommit ? { reviewedBaseCommit } : {}),
      ...(reviewerVerdict ? { reviewerVerdict } : {}),
      ...(refutationResolution.applied.length > 0
        ? { reviewRefutations: refutationResolution.applied }
        : {}),
      ...(cleanRoomViolations.length > 0 ? { cleanRoomViolations } : {}),
      // Issue #432 (Invariant D-3): written ONLY when the reviewer reported the
      // block AND a path failed verification. Nothing else changes shape.
      ...(acEvidence.reported && acEvidence.unverifiable.length > 0
        ? {
            reviewAcEvidence: {
              measured: acEvidence.measured,
              baseRef: acEvidence.baseRef,
              verified: acEvidence.verified,
              unverifiable: acEvidence.unverifiable,
              outOfScope: acEvidence.outOfScope
            }
          }
        : {}),
      // Issue #445: ADDITIVE and written only when a report was supplied this
      // round, so an old snapshot (which never carries it) stays valid.
      // Issue #452: the record now names the digest it compared and why it did
      // not bind, so the refusal is auditable after the fact.
      ...(params.priorCritiqueReport
        ? {
            reviewCritiqueProvenance: {
              baseRef: critiqueProvenance?.baseRef ?? null,
              headCommit: critiqueProvenance?.headCommit ?? null,
              bound: suppliedReportBound,
              changeSetDigest: critiqueProvenance?.changeSetDigest ?? null,
              reviewedChangeSetDigest,
              mismatch: provenanceMismatch
            }
          }
        : {})
    };

    const durationMs = Date.now() - startTime;

    // Issue #614: keep the REVIEW history entry itself in step with the
    // recorded verdict metadata (the transition entry below also carries it).
    sm.stampStageMetadata(STAGE_REVIEW, provenance);

    // Enforce State Transitions based on ReviewVerdict
    if (verdict.isApproved()) {
      sm.transition(STAGE_COMMIT, {
        note: NOTE_REVIEW_APPROVED,
        ...provenance
      });
    } else if (verdict.isSkipped()) {
      // Advisory advance: REVIEW -> COMMIT is already legal; no self-correction
      // payload because there is nothing to correct (issue #236).
      sm.transition(STAGE_COMMIT, {
        note: NOTE_REVIEW_SKIPPED,
        ...provenance
      });
    } else {
      sm.transition(STAGE_IMPLEMENT, {
        note: NOTE_REVIEW_CHANGES_REQUESTED,
        ...provenance,
        selfCorrectionPayload: verdict.formatSelfCorrectionPayload()
      });
    }

    // The row's duration is measurable only AFTER the transition wrote the
    // entry that ended REVIEW (issue #284): `deriveStageDuration` needs the
    // stage's entry to be the penultimate one.
    const measuredDurationStr = deriveStageDuration(sm.history, STAGE_REVIEW, { humanWaitMs: 0 });

    // The commit gate's human wait starts HERE (issue #315, AC-13; #318.1).
    // The standard REVIEW→COMMIT path used to leave `pausedAtGate` null, so
    // `ExecuteCommitUseCase` measured a wait of `0s` for a gate the operator
    // really waited at — and `next --json` reported the gate as
    // `actionable:true`. Whatever leaves the machine AT COMMIT (APPROVED,
    // SKIPPED, or a REVIEW reopened from an existing COMMIT pause) is waiting
    // on the human who runs `codeloop commit`, so the pause is recorded
    // unconditionally.
    //
    // `pauseAtGate` only stamps when no timestamp exists — and the reopen arm
    // above has ALREADY called `resumeFromGate()`, which banks the elapsed
    // COMMIT wait into `totalHumanWaitMs` and NULLS the timestamp. So a REVIEW
    // reopened from an existing COMMIT pause does not keep the original wait
    // start: that wait is banked as its own interval and this pause starts a
    // fresh clock (the operator waits again after the verdict arrives). Total
    // human wait is the sum of both intervals, never a single stretched one.
    if (sm.currentStage === STAGE_COMMIT) {
      sm.pauseAtGate(GATE_COMMIT);
    }

    // 9. Update CodeLoop Summary.md & State Checkpoint
    if (!params.dryRun) {
      if (this.stateRepo.appendEvent) {
        for (const applied of refutationResolution.applied) {
          this.stateRepo.appendEvent({
            type: 'REFUTATION',
            actor: 'cli:review',
            stage: sm.currentStage,
            payload: { ...applied }
          });
        }
        for (const violation of cleanRoomViolations) {
          this.stateRepo.appendEvent({
            type: 'CLEAN_ROOM_VIOLATION',
            actor: 'cli:review',
            stage: sm.currentStage,
            payload: {
              path: violation.path,
              evidence: violation.evidence,
              issue: activeIssue
            }
          });
        }
      }
      await this.stateRepo.save(sm.toSnapshot());

      // Issue #455 (invariant 3): the certification CONSUMES the round's report
      // only AFTER a successful commit — a failed save must not destroy the
      // evidence the operator still needs (#410). A refusal threw before this
      // block and a `--dry-run` never reaches it.
      if (certifiedGate) {
        this.gateReportRepo?.clear(activeIssue);
      }

      if (resolvedPlan && resolvedPlan.summaryPath) {
        if (certifiedGate) {
          const gateRowStatus =
            certifiedGate.report.verdict === STATUS_PASSED
              ? SUMMARY_STATUS_COMPLETED
              : certifiedGate.report.verdict === STATUS_FAILED
                ? SUMMARY_STATUS_FAILED
                : SUMMARY_STATUS_NOT_RECORDED;
          const gateReportedMs =
            typeof certifiedGate.metadata.gateReportedDurationMs === 'number'
              ? (certifiedGate.metadata.gateReportedDurationMs as number)
              : certifiedGate.report.durationMs !== null
                ? certifiedGate.report.durationMs
                : undefined;
          const gateRowRound = Math.max(1, certifiedGate.round);
          this.planGenerator.updateSummaryLog(resolvedPlan.summaryPath, {
            stage: SUMMARY_STAGE_QUALITY_GATES,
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
            buildStatus: certifiedGate.report.buildStatus,
            testsStatus: certifiedGate.testsStatus ?? EVIDENCE_NOT_RECORDED,
            buildSystem: certifiedGate.report.buildSystem,
            executedCommands: certifiedGate.commands,
            smokeChecks: certifiedGate.smokeChecks,
            smokeProtocol:
              certifiedGate.report.smokeProtocol ?? SMOKE_PROTOCOL_NOT_REPORTED,
            notRun: gateNotRun
          });
        }

        const reviewRecord = {
          round: reviewRound,
          verdict: verdict.status,
          baseCommit: reviewedBaseCommit,
          timestamp: new Date().toISOString(),
          summary: verdict.summary
        };

        this.planGenerator.updateSummaryLog(resolvedPlan.summaryPath, {
          stage: SUMMARY_STAGE_AI_REVIEW,
          subagent: reviewerDef.name,
          model: reviewerDef.model,
          status: verdict.status,
          duration: measuredDurationStr,
          round: reviewRound,
          reviewRecord
        });
      }
    }

    return {
      passed: verdict.isApproved() || verdict.isSkipped(),
      verdict,
      reviewSource,
      critiqueVerified,
      critiqueError,
      reviewerVerdict,
      reviewedBaseCommit,
      reviewRound,
      currentStage: sm.currentStage,
      previousStage,
      dryRun: params.dryRun === true,
      stateMachine: sm,
      reviewerDef,
      taskPrompt,
      standardsContent,
      acceptanceCriteria,
      durationMs,
      critiqueReport: critiqueReportText,
      updateNotification,
      autoInstalled,
      refutations: refutationResolution.applied,
      nonActionableFindings,
      acEvidence,
      cleanRoomViolations
    };
  }

  /**
   * Resolves every reported AC against the delivered change set (issue #432).
   *
   * Only paths the reviewer offered INSIDE an `AC_EVIDENCE:` entry are evidence
   * (issue #449): verdict prose — including the `CRITIQUE_REPORT:` line the
   * reviewer prompt mandates — is never swept, so naming the run's own critique
   * report can no longer escalate an `APPROVED` verdict. A lexically-unverifiable
   * entry (excluded tree / outside the worktree) escalates even when the set
   * could not be measured. An unmeasurable set on otherwise-verifiable evidence
   * is REPORTED as a note, never converted into a false failure (AC5/AC7).
   */
  private resolveAcEvidence(
    report: AcEvidenceReport,
    changeSet: { readonly measured: boolean; readonly paths: readonly string[] },
    reviewCwd: string,
    baseRef: string | null
  ): RunReviewAcEvidence {
    if (!report.reported) {
      return {
        reported: false,
        measured: changeSet.measured,
        baseRef,
        verified: Object.freeze([]),
        unverifiable: Object.freeze([]),
        outOfScope: Object.freeze([]),
        issues: Object.freeze([])
      };
    }

    const verified: string[] = [];
    const unverifiable: string[] = [];
    const outOfScope: string[] = [];
    const seen = new Set<string>();

    const addUnverifiable = (ac: string, path: string): void => {
      const entry = `${ac} — \`${path}\``;
      if (seen.has(entry)) return;
      seen.add(entry);
      unverifiable.push(entry);
    };

    for (const entry of report.entries) {
      const classified = classifyAcEvidence(entry, changeSet, reviewCwd);
      if (classified.status === AC_EVIDENCE_STATUS_MET) {
        verified.push(classified.ac);
      } else if (classified.status === AC_EVIDENCE_STATUS_OUT_OF_SCOPE) {
        outOfScope.push(classified.ac);
      } else {
        for (const path of classified.unverifiablePaths) {
          addUnverifiable(classified.ac, path);
        }
      }
    }

    const note =
      !changeSet.measured && unverifiable.length === 0
        ? MSG_AC_EVIDENCE_UNMEASURED.replace('{base}', baseRef ?? 'HEAD')
        : undefined;

    return {
      reported: true,
      measured: changeSet.measured,
      baseRef,
      verified: Object.freeze(verified),
      unverifiable: Object.freeze(unverifiable),
      outOfScope: Object.freeze(outOfScope),
      issues: report.issues ?? Object.freeze([]),
      ...(note ? { note } : {})
    };
  }

  /**
   * Rewrites the `Not Run` reasons the TOOL can evidence (issue #325.4, AC-19),
   * mirroring TransitionStageUseCase.resolveNotRunReasons.
   */
  private resolveNotRunReasons(
    notRun: readonly GateReportNotRun[],
    planPath: string | null
  ): readonly SummaryNotRunEntry[] {
    if (!Array.isArray(notRun) || notRun.length === 0) {
      return [];
    }
    const mentionsAct = notRun.some((entry) => this.isActEntry(entry));
    let planTargetCount = 0;
    if (mentionsAct && planPath) {
      try {
        planTargetCount = parseQualityGateTargets(this.planGenerator.readPlanDocument(planPath)).commands
          .length;
      } catch {
        planTargetCount = 0;
      }
    }
    return notRun.map((entry) =>
      planTargetCount > 0 && this.isActEntry(entry)
        ? {
            id: entry.id,
            label: entry.label,
            reason: formatActNotRunReason({ planTargetCount, actSkip: 'plan-precedence' })
          }
        : { id: entry.id, label: entry.label, reason: entry.reason }
    );
  }

  /** True when a not-run entry names the `act` CI simulation. */
  private isActEntry(entry: GateReportNotRun): boolean {
    return /^act\b/i.test(entry.id) || /^act\b/i.test(entry.label);
  }

  /**
   * The reviewed HEAD commit (issue #284).
   *
   * `git rev-parse HEAD` in the WORKTREE (the reviewed diff is the worktree's);
   * `null` on any failure, so an unreadable base is reported as unrecorded
   * rather than crashing the review.
   */
  private async readReviewedBaseCommit(cwd: string): Promise<string | null> {
    if (!this.commandExecutor) {
      return null;
    }
    try {
      const res = await this.commandExecutor.execute('git rev-parse HEAD', { cwd });
      const sha = (res.stdout || '').trim();
      if (res.exitCode === 0 && /^[0-9a-f]{7,40}$/i.test(sha)) {
        return sha;
      }
    } catch {
      // Unmeasurable base is not a review failure.
    }
    return null;
  }
}
