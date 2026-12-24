/**
 * codeloop - Shared PR and check evaluation helpers (issue #593)
 */

import {
  CiCheckStatus,
  hasPendingCiBucket,
  isFailureCiBucket,
  normaliseCiChecks,
  PHASE_STOP_CODES
} from '../../domain';
import type { GitHubGateway, GitHubPullRequestData } from '../../ports';
import type { PhasePrView } from './types';

export type IssuePrResolution =
  | { readonly ok: true; readonly pr: PhasePrView }
  | { readonly ok: false; readonly code: string; readonly reason: string };

function toView(pr: GitHubPullRequestData): PhasePrView | null {
  if (!pr.headRefOid || pr.headRefOid.trim().length === 0) return null;
  return {
    number: pr.number,
    url: pr.url,
    headSha: pr.headRefOid.trim(),
    baseBranch: pr.baseRefName,
    headBranch: pr.headRefName,
    state: pr.state.toUpperCase(),
    mergeCommitSha:
      pr.mergeCommitSha && pr.mergeCommitSha.trim().length > 0
        ? pr.mergeCommitSha.trim()
        : null,
    labels: [...pr.labels]
  };
}

export async function resolveIssuePr(
  github: GitHubGateway | undefined,
  input: {
    readonly collectorBranch: string;
    readonly taskBranch: string | null;
    readonly workspaceRoot: string;
  }
): Promise<IssuePrResolution> {
  const { collectorBranch, taskBranch, workspaceRoot } = input;
  if (!taskBranch) {
    return {
      ok: false,
      code: PHASE_STOP_CODES.PR_UNRESOLVED,
      reason: 'The active issue checkpoint has no task branch; cannot locate a PR unambiguously.'
    };
  }
  if (!github || !github.listPullRequests) {
    return {
      ok: false,
      code: PHASE_STOP_CODES.PR_UNRESOLVED,
      reason: 'GitHub gateway lacks listPullRequests; refusing to guess the issue pull request.'
    };
  }
  let candidates: readonly GitHubPullRequestData[];
  try {
    candidates = await Promise.resolve(
      github.listPullRequests({
        headBranch: taskBranch,
        state: 'all',
        cwd: workspaceRoot
      })
    );
  } catch (err) {
    return {
      ok: false,
      code: PHASE_STOP_CODES.PR_UNRESOLVED,
      reason: `Could not list pull requests for branch '${taskBranch}': ${err instanceof Error ? err.message : String(err)}`
    };
  }
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return {
      ok: false,
      code: PHASE_STOP_CODES.PR_MISSING,
      reason: `No pull request found for task branch '${taskBranch}'.`
    };
  }

  const exactHead = candidates.filter((pr) => pr.headRefName === taskBranch);
  const exact = exactHead.filter((pr) => pr.baseRefName === collectorBranch);
  if (exact.length === 1) {
    const view = toView(exact[0]);
    if (!view) {
      return {
        ok: false,
        code: PHASE_STOP_CODES.PR_HEAD_UNKNOWN,
        reason: `PR #${exact[0].number} did not report a head commit SHA.`
      };
    }
    return { ok: true, pr: view };
  }
  if (exact.length > 1) {
    return {
      ok: false,
      code: PHASE_STOP_CODES.PR_AMBIGUOUS,
      reason: `Multiple open/merged pull requests match head '${taskBranch}' and base '${collectorBranch}': ${exact.map((pr) => `#${pr.number}`).join(', ')}.`
    };
  }
  if (exactHead.length > 0) {
    return {
      ok: false,
      code: PHASE_STOP_CODES.PR_BASE_MISMATCH,
      reason: `PR #${exactHead[0].number} for task branch '${taskBranch}' targets '${exactHead[0].baseRefName}', expected collector '${collectorBranch}'.`
    };
  }
  const sameBase = candidates.filter((pr) => pr.baseRefName === collectorBranch);
  if (sameBase.length > 0) {
    return {
      ok: false,
      code: PHASE_STOP_CODES.PR_HEAD_MISMATCH,
      reason: `PR #${sameBase[0].number} targets '${collectorBranch}' from head '${sameBase[0].headRefName}', expected task branch '${taskBranch}'.`
    };
  }
  return {
    ok: false,
    code: PHASE_STOP_CODES.PR_HEAD_MISMATCH,
    reason: `No PR matches task branch '${taskBranch}' exactly; refusing title-only matches (${candidates.map((pr) => `#${pr.number}:${pr.headRefName}`).join(', ')}).`
  };
}

export type CheckOutcome = 'passed' | 'failed' | 'pending' | 'none' | 'infra_error';

export interface CheckEvaluation {
  readonly outcome: CheckOutcome;
  readonly detail: string;
  readonly checks: readonly CiCheckStatus[];
}

export async function evaluatePrChecks(
  github: GitHubGateway | undefined,
  prNumber: number,
  workspaceRoot: string
): Promise<CheckEvaluation> {
  if (!github || !github.fetchCheckStatus) {
    return {
      outcome: 'infra_error',
      detail: 'GitHub gateway lacks fetchCheckStatus; cannot verify PR checks.',
      checks: []
    };
  }
  let raw: readonly unknown[];
  try {
    raw = await Promise.resolve(github.fetchCheckStatus(prNumber, { cwd: workspaceRoot }));
  } catch (err) {
    return {
      outcome: 'infra_error',
      detail: `Check status read failed for PR #${prNumber}: ${err instanceof Error ? err.message : String(err)}`,
      checks: []
    };
  }
  const checks = normaliseCiChecks(raw);
  if (checks.length === 0) {
    return { outcome: 'none', detail: `PR #${prNumber} reported no checks.`, checks };
  }
  const failed = checks.filter((check) => isFailureCiBucket(check.bucket));
  if (failed.length > 0) {
    return {
      outcome: 'failed',
      detail: `Failed checks: ${failed.map((check) => `${check.name} (${check.bucket})`).join(', ')}`,
      checks
    };
  }
  if (hasPendingCiBucket(checks)) {
    const pending = checks.filter((check) => !['pass', 'fail', 'cancel', 'skipping'].includes(check.bucket));
    return {
      outcome: 'pending',
      detail: `Pending checks: ${pending.map((check) => `${check.name} (${check.bucket})`).join(', ')}`,
      checks
    };
  }
  return {
    outcome: 'passed',
    detail: `All ${checks.length} checks passed.`,
    checks
  };
}

export function roundCapStop(
  triageRounds: number,
  reviewRounds: number,
  maxTriageRounds: number,
  maxReviewRounds: number
): { readonly code: string; readonly reason: string } | null {
  if (triageRounds > maxTriageRounds) {
    return {
      code: PHASE_STOP_CODES.TRIAGE_ROUND_CAP,
      reason: `Triage rounds ${triageRounds} exceed configured cap ${maxTriageRounds}.`
    };
  }
  if (reviewRounds > maxReviewRounds) {
    return {
      code: PHASE_STOP_CODES.REVIEW_ROUND_CAP,
      reason: `Review rounds ${reviewRounds} exceed configured cap ${maxReviewRounds}.`
    };
  }
  return null;
}
