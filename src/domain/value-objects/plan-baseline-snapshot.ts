/**
 * codeloop - Plan Baseline Snapshot Value Object (issue #541)
 *
 * APPROVAL measures a plan's declared baselines and refuses a mismatch, so the
 * measurement IS the certification. Before #541 the measurement was not
 * retained: a run that went `APPROVAL -> IMPLEMENT -> PLAN -> APPROVAL` re-ran
 * the same commands against the ALREADY IMPLEMENTED tree, so a plan whose
 * pre-state claim had legitimately been true was refused for no longer matching
 * its own post-state.
 *
 * This module is the serialisable evidence of that first measurement: the
 * values each claim declared and the values the commands actually printed,
 * captured once at the gate. A later approval compares the revised PLAN TEXT
 * against this snapshot and executes nothing; it never mistakes the
 * implemented tree for the pre-state.
 *
 * No I/O and no external imports — it mirrors `workspace-mutation.ts`'s
 * value-object + type-guard pattern, so the checkpoint can carry it verbatim.
 */

/** One claim as it was measured at the gate that certified it. */
export interface PlanBaselineClaimSnapshot {
  /** The claim id from the `#### <claim-id>` heading. */
  readonly id: string;
  /** 1-based plan line of the claim heading at capture time. */
  readonly line: number;
  readonly command: string;
  /** The value the plan declared at capture time. */
  readonly declared: string;
  /** The value the plan attested as the command's output at capture time. */
  readonly output: string;
  /** The trimmed stdout the command printed, i.e. the normative pre-state. */
  readonly measured: string;
  /** The directory the command was measured in. */
  readonly workspaceDir: string;
  readonly capturedAt: string;
}

/**
 * The pre-state evidence recorded by the first approval that measured.
 *
 * It is evidence of PRE-state, never a cache of post-state: it is written once,
 * in the same checkpoint write as the approved digest, and a later approval
 * compares against it without re-executing anything.
 */
export interface PlanBaselineSnapshot {
  readonly planPath: string;
  readonly capturedAt: string;
  /** The stage the snapshot was captured at (the approval gate). */
  readonly stage: string;
  readonly claims: readonly PlanBaselineClaimSnapshot[];
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isClaimSnapshot(value: unknown): value is PlanBaselineClaimSnapshot {
  if (!value || typeof value !== 'object') return false;
  const claim = value as Partial<PlanBaselineClaimSnapshot>;
  if (!isNonEmptyString(claim.id)) return false;
  if (typeof claim.line !== 'number' || !Number.isFinite(claim.line)) return false;
  if (!isNonEmptyString(claim.workspaceDir)) return false;
  if (!isNonEmptyString(claim.capturedAt)) return false;
  // These four may legitimately be empty text (a command that prints nothing),
  // but they must BE strings: an absent key is a malformed record, not evidence.
  return (
    typeof claim.command === 'string' &&
    typeof claim.declared === 'string' &&
    typeof claim.output === 'string' &&
    typeof claim.measured === 'string'
  );
}

/** True when `value` is a structurally usable pre-state snapshot. */
export function isPlanBaselineSnapshot(value: unknown): value is PlanBaselineSnapshot {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<PlanBaselineSnapshot>;
  if (!isNonEmptyString(candidate.planPath)) return false;
  if (!isNonEmptyString(candidate.capturedAt)) return false;
  if (typeof candidate.stage !== 'string') return false;
  if (!Array.isArray(candidate.claims)) return false;
  return candidate.claims.every(isClaimSnapshot);
}
