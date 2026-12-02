/**
 * codeloop - Approved Plan Snapshot Value Object (issue #525, #457)
 *
 * The checkpoint used to keep only the sha256 of the approved plan, and the
 * approved plan itself lives in `artifacts/plans/`, which is gitignored. A
 * later run could edit a completed run's plan file and the stored digest then
 * silently stopped matching the bytes it approved — with nothing in the record
 * able to say so, and no copy of the approved text left anywhere.
 *
 * This value object is the durable half of that record: the NORMALIZED plan
 * bytes captured in the SAME step that recorded the digest. A checkpoint that
 * carries it can always re-hash what was approved, so a drifted file is
 * reported `STALE` rather than silently disagreeing.
 *
 * Pure domain: no I/O, no `node:crypto`, no Node module. It mirrors
 * `plan-baseline-snapshot.ts`'s value-object + type-guard pattern.
 */

/**
 * The approved plan's identity and bytes.
 *
 * `content` is the NORMALIZED text (see `normalizePlanForDigest`), so
 * `hashPlanContent(content)` reproduces `digest` without the plan directory.
 */
export interface ApprovedPlanSnapshot {
  readonly planPath: string;
  readonly digest: string;
  readonly capturedAt: string;
  /** The NORMALIZED plan bytes, so the approved text survives the file. */
  readonly content: string;
}

/** The integrity verdict `codeloop status` reports for an approved plan. */
export type ApprovedPlanIntegrityStatus = 'verified' | 'stale' | 'unverified';

export interface ApprovedPlanIntegrity {
  readonly status: ApprovedPlanIntegrityStatus;
  readonly reason: string;
  readonly planPath: string | null;
  readonly expectedDigest: string | null;
  readonly snapshotDigest: string | null;
  readonly liveDigest: string | null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/** True when `value` is a structurally usable approved-plan snapshot. */
export function isApprovedPlanSnapshot(value: unknown): value is ApprovedPlanSnapshot {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<ApprovedPlanSnapshot>;
  if (!isNonEmptyString(candidate.planPath)) return false;
  if (!isNonEmptyString(candidate.digest)) return false;
  if (!isNonEmptyString(candidate.capturedAt)) return false;
  return typeof candidate.content === 'string';
}
