/**
 * codeloop - Triage Approval Policy & Current Evidence Seam (issue #574)
 *
 * One place that answers two questions for propose, approve and direct route:
 * 1. Does this decision require human approval (and if not, who auto-approves)?
 * 2. What are the CURRENT actionable evidence keys (fresh PR comments plus
 *    local operator-note / CI records, minus already-dispositioned keys)?
 */

import {
  MODE_YOLO,
  TRIAGE_REQUIRE_APPROVAL_DEFAULT,
  TriageDisposition,
  TriageEvidence,
  TriageEvidenceSerialized
} from '../domain';
import type { CodeLoopConfig, GitHubGateway } from '../ports';
import type { CiCheckFetchCache } from './ci-evidence';
import { detectTriageEvidence } from './get-next-action/review-context';

export interface EffectiveTriageApproval {
  readonly requiresHumanApproval: boolean;
  readonly autoApprovedBy: 'yolo' | 'config' | null;
}

export function resolveEffectiveTriageApproval(params: {
  readonly config?: CodeLoopConfig | null;
  readonly mode?: string | null;
  readonly hasOperatorNotes: boolean;
}): EffectiveTriageApproval {
  if (params.mode === MODE_YOLO) {
    return { requiresHumanApproval: false, autoApprovedBy: 'yolo' };
  }

  const modeSetting =
    params.config?.triage?.requireApproval ?? TRIAGE_REQUIRE_APPROVAL_DEFAULT;
  if (modeSetting === 'never') {
    return { requiresHumanApproval: false, autoApprovedBy: 'config' };
  }
  if (modeSetting === 'operator-notes-only') {
    return params.hasOperatorNotes
      ? { requiresHumanApproval: true, autoApprovedBy: null }
      : { requiresHumanApproval: false, autoApprovedBy: 'config' };
  }
  // `always` or any unrecognized policy fails closed to human approval.
  return { requiresHumanApproval: true, autoApprovedBy: null };
}

export interface CurrentTriageEvidenceView {
  readonly keys: readonly string[];
  readonly evidence: readonly TriageEvidence[];
  readonly hasOperatorNotes: boolean;
  readonly payload: string;
  readonly prNumber: number | null;
}

export async function readCurrentTriageEvidence(
  deps: { readonly githubGateway?: GitHubGateway },
  params: {
    readonly issue: number;
    readonly cwd: string;
    readonly disposition: TriageDisposition | null;
    readonly triageEvidence: readonly (TriageEvidence | TriageEvidenceSerialized)[];
    readonly fetchChecks?: boolean;
    readonly ciCache?: CiCheckFetchCache;
  }
): Promise<CurrentTriageEvidenceView> {
  const detection = await detectTriageEvidence(
    deps,
    params.issue,
    params.cwd,
    params.disposition,
    params.triageEvidence,
    { fetchChecks: params.fetchChecks, ciCache: params.ciCache }
  );
  if (!detection) {
    return {
      keys: [],
      evidence: [],
      hasOperatorNotes: false,
      payload: '',
      prNumber: null
    };
  }

  return {
    keys: detection.evidence.map((evidence) => evidence.key),
    evidence: detection.evidence,
    hasOperatorNotes: detection.evidence.some(
      (evidence) => evidence.source === 'operator-note'
    ),
    payload: detection.payload,
    prNumber: detection.prNumber
  };
}
