/**
 * codeloop - INTERVIEW spec/plan contract helpers (issue #610)
 *
 * Pure string-level helpers for the application layer. Hashing is the one
 * operation allowed to import `node:crypto` (mirroring `triage-feedback.ts`).
 */

import { createHash } from 'node:crypto';
import {
  parseInterviewSpec,
  SPEC_HASH_PLAN_PREFIX
} from '../domain';

/** Raw UTF-8 sha256 of the spec.md content. */
export function hashSpecContent(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

/** Extracts the recorded `- **Spec Hash:** <hex>` line from a plan, or null. */
export function extractPlanSpecHash(planContent: string | null | undefined): string | null {
  if (typeof planContent !== 'string') return null;
  for (const raw of planContent.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith(SPEC_HASH_PLAN_PREFIX.trimEnd())) continue;
    const value = line.slice(SPEC_HASH_PLAN_PREFIX.trimEnd().length).replace(/^:?\s*/, '').trim();
    if (value.length > 0) return value;
  }
  return null;
}

/**
 * Inserts or replaces the `- **Spec Hash:** <hash>` line in a plan document.
 * Placement is under `## 1. Context & Objectives` after the Acceptance
 * Criteria block when possible, otherwise after the issue header.
 */
export function upsertPlanSpecHash(planContent: string, hash: string): string {
  const line = `${SPEC_HASH_PLAN_PREFIX}${hash}`;
  const lines = planContent.split('\n');
  const existing = lines.findIndex((raw) =>
    raw.trim().startsWith(SPEC_HASH_PLAN_PREFIX.trimEnd())
  );
  if (existing !== -1) {
    lines[existing] = line;
    return lines.join('\n');
  }
  const acIndex = lines.findIndex((raw) => /^-\s+\*\*Acceptance Criteria:\*\*/.test(raw.trim()));
  if (acIndex !== -1) {
    let insertAt = acIndex + 1;
    while (insertAt < lines.length) {
      const trimmed = lines[insertAt].trim();
      if (trimmed.length === 0 || /^-\s+\*\*/.test(trimmed) || trimmed.startsWith('#')) break;
      insertAt += 1;
    }
    lines.splice(insertAt, 0, line);
    return lines.join('\n');
  }
  const headingIndex = lines.findIndex((raw) => raw.trim() === '## 1. Context & Objectives');
  if (headingIndex !== -1) {
    lines.splice(headingIndex + 1, 0, line);
    return lines.join('\n');
  }
  return `${line}\n${planContent}`;
}

export interface SpecHashVerification {
  readonly ok: boolean;
  readonly recordedHash: string | null;
  readonly actualHash: string;
  readonly reason: string | null;
}

/** Compares the plan's recorded spec hash against the current spec.md bytes. */
export function verifyPlanSpecHash(
  planContent: string | null | undefined,
  specContent: string
): SpecHashVerification {
  const actualHash = hashSpecContent(specContent);
  const recordedHash = extractPlanSpecHash(planContent ?? null);
  if (recordedHash === null) {
    return {
      ok: false,
      recordedHash,
      actualHash,
      reason: 'the plan records no `- **Spec Hash:**` line while spec.md exists'
    };
  }
  if (recordedHash !== actualHash) {
    return {
      ok: false,
      recordedHash,
      actualHash,
      reason: `the plan records spec hash ${recordedHash} but spec.md hashes to ${actualHash}`
    };
  }
  return { ok: true, recordedHash, actualHash, reason: null };
}

/** Projects the spec's SC criteria for the Tier 2 reviewer. */
export function specCriteriaForReview(
  specContent: string | null | undefined
): readonly { readonly label: string; readonly text: string }[] {
  if (typeof specContent !== 'string') return Object.freeze([]);
  const spec = parseInterviewSpec(specContent);
  return Object.freeze(
    spec.criteria.map((text, index) => Object.freeze({ label: `SC${index + 1}`, text }))
  );
}
