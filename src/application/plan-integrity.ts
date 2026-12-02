/**
 * codeloop - Approved-plan integrity verdict (issue #525, #457 AC6)
 *
 * The checkpoint's `approvedPlanDigest` was only ever enforced LIVE, during
 * `QUALITY_GATE -> REVIEW`. A later run could edit a completed run's plan (in
 * a gitignored directory) and the stored digest silently stopped matching the
 * bytes it approved, with nothing in the record able to say so.
 *
 * This module computes the verdict `codeloop status` reports:
 *
 *   - `verified`   — the live plan still hashes to the recorded digest;
 *   - `stale`      — the live plan changed, naming both digests (and whether
 *                    the approved bytes survive in the checkpoint snapshot);
 *   - `unverified` — no digest was ever recorded (a legacy checkpoint).
 *
 * Pure application layer: no `fs`, no `path`. The file reads go through
 * `PlanGeneratorPort`, and the verdict is computed, never persisted.
 */

import {
  ApprovedPlanIntegrity,
  ApprovedPlanSnapshot
} from '../domain';
import { PlanGeneratorPort } from '../ports';

export interface AssessApprovedPlanIntegrityParams {
  readonly snapshot?: ApprovedPlanSnapshot | null;
  readonly expectedDigest: string | null;
  readonly planPath: string | null;
  readonly planGenerator?: PlanGeneratorPort;
}

/** `VERIFIED` / `STALE` / `UNVERIFIED` for an approved plan (issue #525). */
export function assessApprovedPlanIntegrity(
  params: AssessApprovedPlanIntegrityParams
): ApprovedPlanIntegrity {
  const expectedDigest =
    typeof params.expectedDigest === 'string' && params.expectedDigest.trim().length > 0
      ? params.expectedDigest
      : null;
  const planPath = params.planPath ?? null;
  const snapshot = params.snapshot ?? null;

  if (!expectedDigest) {
    return {
      status: 'unverified',
      reason: 'no approved plan digest is recorded',
      planPath,
      expectedDigest: null,
      snapshotDigest: null,
      liveDigest: null
    };
  }

  const snapshotDigest = snapshot ? hashSnapshot(params.planGenerator, snapshot.content) : null;
  const liveDigest = hashLivePlan(params.planGenerator, planPath);

  if (snapshot) {
    if (snapshotDigest !== expectedDigest) {
      return {
        status: 'stale',
        reason:
          'the durable snapshot does not match the checkpoint digest; the approved bytes recorded with the checkpoint are unusable',
        planPath,
        expectedDigest,
        snapshotDigest,
        liveDigest
      };
    }
    if (liveDigest === expectedDigest) {
      return {
        status: 'verified',
        reason: '',
        planPath,
        expectedDigest,
        snapshotDigest,
        liveDigest
      };
    }
    return {
      status: 'stale',
      reason: `the plan file changed after approval: expected ${expectedDigest}, found ${liveDigest ?? '(unreadable)'}; the approved bytes are preserved in the checkpoint snapshot`,
      planPath,
      expectedDigest,
      snapshotDigest,
      liveDigest
    };
  }

  if (liveDigest === expectedDigest) {
    return {
      status: 'verified',
      reason: '',
      planPath,
      expectedDigest,
      snapshotDigest: null,
      liveDigest
    };
  }

  return {
    status: 'stale',
    reason: `the plan file changed after approval: expected ${expectedDigest}, found ${liveDigest ?? '(unreadable)'}; no approved plan snapshot is recorded, so the approved bytes cannot be recovered`,
    planPath,
    expectedDigest,
    snapshotDigest: null,
    liveDigest
  };
}

function hashSnapshot(
  planGenerator: PlanGeneratorPort | undefined,
  content: string
): string | null {
  if (!planGenerator || typeof planGenerator.hashPlanContent !== 'function') return null;
  try {
    return planGenerator.hashPlanContent(content) || null;
  } catch {
    return null;
  }
}

function hashLivePlan(
  planGenerator: PlanGeneratorPort | undefined,
  planPath: string | null
): string | null {
  if (!planGenerator || !planPath || typeof planGenerator.hashPlanDocument !== 'function') {
    return null;
  }
  try {
    return planGenerator.hashPlanDocument(planPath) || null;
  } catch {
    return null;
  }
}
