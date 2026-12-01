/**
 * codeloop - Plan-directory ownership guard (issue #525, #457 AC1)
 *
 * `artifacts/plans/` is gitignored, and nothing stopped a run from writing
 * into a DIFFERENT, already-completed run's plan directory. The concrete cause
 * of the #425 digest drift was #428's approved plan ordering exactly that.
 *
 * Ownership is decided from the checkpoints themselves: scan
 * `stateRepo.listAllStates?.()` for a snapshot whose `planDir` has the SAME
 * last segment as the target and whose `issue` differs from the active one. A
 * COMPLETED owner is refused; a still-running owner is not (two live runs may
 * legitimately re-enter one directory, and the checkpoint still tracks it).
 *
 * When `listAllStates` is absent the guard fails OPEN — the same optional-port
 * discipline `StateRepository` already uses.
 */

import {
  MSG_PLAN_DIR_FOREIGN_OWNED,
  STAGE_COMPLETED,
  ValidationError,
  planDirectoryFolderName
} from '../domain';
import { StateRepository } from '../ports';

export interface PlanDirectoryOwnershipResult {
  readonly ownerIssue: number | null;
  readonly ownerStage: string | null;
  readonly blocked: boolean;
}

export interface AssessPlanDirectoryOwnershipParams {
  readonly planDir: string | null | undefined;
  readonly issue: number | string | null;
  readonly stateRepo: StateRepository;
  readonly allowForeign?: boolean;
}

/** The owner of `planDir`, when it is another, completed run's directory. */
export async function assessPlanDirectoryOwnership(
  params: AssessPlanDirectoryOwnershipParams
): Promise<PlanDirectoryOwnershipResult> {
  const planDir = typeof params.planDir === 'string' ? params.planDir.trim() : '';
  if (planDir.length === 0) {
    return { ownerIssue: null, ownerStage: null, blocked: false };
  }

  const targetFolder = planDirectoryFolderName(planDir);
  if (targetFolder.length === 0) {
    return { ownerIssue: null, ownerStage: null, blocked: false };
  }

  const listAllStates = params.stateRepo?.listAllStates;
  if (typeof listAllStates !== 'function') {
    return { ownerIssue: null, ownerStage: null, blocked: false };
  }

  let states: readonly unknown[];
  try {
    states = (await listAllStates.call(params.stateRepo)) ?? [];
  } catch {
    // An unreadable catalogue is "unknown", never a refusal.
    return { ownerIssue: null, ownerStage: null, blocked: false };
  }

  const activeIssue =
    params.issue === null || params.issue === undefined ? null : String(params.issue);

  for (const candidate of Array.isArray(states) ? states : []) {
    if (!candidate || typeof candidate !== 'object') continue;
    const state = candidate as {
      readonly issue?: unknown;
      readonly planDir?: unknown;
      readonly currentStage?: unknown;
    };
    const ownerIssue =
      typeof state.issue === 'number'
        ? state.issue
        : typeof state.issue === 'string' && state.issue.trim().length > 0
          ? Number(state.issue)
          : null;
    if (ownerIssue === null || !Number.isFinite(ownerIssue)) continue;
    if (activeIssue !== null && String(ownerIssue) === activeIssue) continue;
    if (typeof state.planDir !== 'string') continue;
    if (planDirectoryFolderName(state.planDir) !== targetFolder) continue;
    if (state.currentStage !== STAGE_COMPLETED) continue;

    return {
      ownerIssue,
      ownerStage: String(state.currentStage),
      blocked: params.allowForeign !== true
    };
  }

  return { ownerIssue: null, ownerStage: null, blocked: false };
}

/**
 * Throws `ValidationError('planDir', …)` naming the owner, the directory and
 * the documented escape when the write is refused.
 */
export function assertOwnershipAcknowledged(
  result: PlanDirectoryOwnershipResult,
  planDir = ''
): void {
  if (!result.blocked || result.ownerIssue === null) return;
  const message = MSG_PLAN_DIR_FOREIGN_OWNED.replace(
    '{owner}',
    String(result.ownerIssue)
  ).replace('{path}', planDir);
  throw new ValidationError('planDir', planDir, message);
}
