/**
 * codeloop - Idempotent phase comment posting helpers (issue #593)
 */

import { PhaseDefinition, PhaseOrchestrationError, PHASE_STOP_CODES } from '../../domain';
import type { GitHubGateway } from '../../ports';
import { redactFor } from './phase-shared';

export interface UmbrellaCommentResult {
  readonly posted: boolean;
  readonly alreadyPresent: boolean;
  readonly wouldPost: boolean;
}

export async function postUmbrellaCommentOnce(input: {
  readonly definition: PhaseDefinition;
  readonly githubGateway?: GitHubGateway;
  readonly umbrellaIssue: number;
  readonly marker: string;
  readonly body: string;
  readonly workspaceRoot: string;
  readonly dryRun: boolean;
  readonly wouldWrite: string[];
}): Promise<UmbrellaCommentResult> {
  const { definition, githubGateway, umbrellaIssue, marker, body, workspaceRoot, dryRun } = input;
  if (!githubGateway || !githubGateway.commentOnIssue || !githubGateway.listIssueComments) {
    throw new PhaseOrchestrationError(
      PHASE_STOP_CODES.REPORTING_UNAVAILABLE,
      `Cannot update umbrella issue #${umbrellaIssue}: gateway lacks comment/read capability.`,
      { umbrellaIssue }
    );
  }
  let comments;
  try {
    comments = await Promise.resolve(
      githubGateway.listIssueComments(umbrellaIssue, { cwd: workspaceRoot })
    );
  } catch (err) {
    throw new PhaseOrchestrationError(
      PHASE_STOP_CODES.REPORTING_UNAVAILABLE,
      `Cannot read comments on umbrella issue #${umbrellaIssue}: ${err instanceof Error ? err.message : String(err)}`,
      { umbrellaIssue }
    );
  }
  if (Array.isArray(comments) && comments.some((comment) => (comment.body || '').includes(marker))) {
    return { posted: false, alreadyPresent: true, wouldPost: false };
  }
  const safeBody = redactFor(definition, body);
  if (dryRun) {
    input.wouldWrite.push(`post comment to umbrella issue #${umbrellaIssue}`);
    return { posted: false, alreadyPresent: false, wouldPost: true };
  }
  try {
    await Promise.resolve(
      githubGateway.commentOnIssue(umbrellaIssue, safeBody, { cwd: workspaceRoot })
    );
  } catch (err) {
    throw new PhaseOrchestrationError(
      PHASE_STOP_CODES.REPORTING_UNAVAILABLE,
      `Failed to post comment on umbrella issue #${umbrellaIssue}: ${err instanceof Error ? err.message : String(err)}`,
      { umbrellaIssue }
    );
  }
  return { posted: true, alreadyPresent: false, wouldPost: false };
}
