import { OpenReviewFeedback } from './types';
import { GitHubPullRequestData, PullRequestReviewComment } from '../../ports';
import { TriageDisposition, StateMachine, TRIAGE_EXIT_PULL_REQUEST_TERMINAL, NOTE_REVIEW_DISPATCH_ORDINAL, MAX_REVIEW_DISPATCH_LOOPS, NOTE_REVIEW_DISPATCH_CAP, VERDICT_APPROVED, VERDICT_SKIPPED, VERDICT_CHANGES_REQUESTED } from '../../domain';
import { actionableReviewFeedback, feedbackKeysOf } from '../triage-feedback';
import type { GetNextActionRunner } from './types';

/**
 * The ONE guarded PR lookup (issue #351).
 *
 * `next` is a query: an offline, unauthenticated or rate-limited GitHub must
 * still get an answer, so every failure collapses to `null` — "not measured",
 * never "closed". Callers decide what null means; this helper never guesses.
 */
export async function findPullRequestOrNull(runner: GetNextActionRunner,
  issue: number,
  cwd: string
): Promise<GitHubPullRequestData | null> {
  const gateway = runner.githubGateway;
  if (!gateway?.findPullRequest) {
    return null;
  }
  try {
    return (await gateway.findPullRequest({ issueNumber: issue, cwd })) ?? null;
  } catch {
    return null;
  }
}

/**
 * Probes the OPEN PR of `issue` for unaddressed review feedback.
 *
 * Reuses the exact optional-port method chain and the non-fatal discipline of
 * `TriagePrCommentsUseCase` and `RunPreFlightCheckUseCase` (issue #237): a
 * `next` invocation is a query, and an offline or rate-limited GitHub must
 * still get an answer. Every step is individually guarded, so a gateway that
 * throws, a missing PR, a merged/closed PR, or a gateway without either
 * optional method all collapse to `null` — treated as "no feedback", never as
 * "authorise a reset".
 *
 * The detector CLASSIFIES the comments (issue #269) instead of counting
 * them:
 *
 * - the tool's OWN replies are excluded, so dismissing feedback cannot
 *   increase the detected count;
 * - the repository's own automated summaries are excluded, because a status
 *   post is not review feedback;
 * - feedback already covered by the recorded triage DISPOSITION is excluded,
 *   which is what turns the TRIAGE livelock into a one-shot gate.
 */
export async function detectOpenReviewFeedback(runner: GetNextActionRunner,
  issue: number,
  cwd: string,
  disposition: TriageDisposition | null
): Promise<OpenReviewFeedback | null> {
  const gateway = runner.githubGateway;
  if (!gateway?.findPullRequest) {
    return null;
  }

  try {
    const pr = await findPullRequestOrNull(runner, issue, cwd);
    // Only an OPEN PR's review feedback is actionable: a merged or closed one
    // was already resolved by whatever closed it.
    if (!pr || pr.state !== 'OPEN' || !pr.number) {
      return null;
    }

    let comments: readonly PullRequestReviewComment[] = [];
    if (gateway.fetchPullRequestComments) {
      const fetched = await gateway.fetchPullRequestComments(pr.number, { cwd });
      if (fetched) {
        comments = fetched;
      }
    }

    // Same predicate as run-preflight-check.ts: an empty comment list is not
    // feedback.
    //
    // The clause that used to follow — `|| comments.some(c => c.state ===
    // 'CHANGES_REQUESTED')` — was dead: `CliGitHubGateway.fetchPullRequest
    // Comments` only pushes a review when it has a non-empty body, so any
    // entry carrying `state: 'CHANGES_REQUESTED'` already made the list
    // non-empty. A CHANGES_REQUESTED verdict submitted with NO prose is
    // therefore invisible to this port entirely — a real limitation, but not
    // one a second operand on the same list can repair, and pretending
    // otherwise made the predicate look stricter than it is.
    if (comments.length === 0) {
      return null;
    }

    // The ACTIONABLE comments are the only ones that can route the pipeline
    // (issue #269): the tool's own replies and the repository's automated
    // summaries are not feedback. The selector is SHARED with the TRIAGE
    // command (issue #397), so the dispatched set and the acted-on set are
    // the same predicate.
    const actionable = actionableReviewFeedback(comments);
    if (actionable.length === 0) {
      return null;
    }

    // The recorded disposition covers the feedback that was already
    // disposed of. A NEW comment (a key the disposition does not cover) still
    // routes — the tool does not go blind.
    //
    // The disposition applies to ONE pull request (issue #269, R4): a
    // disposition recorded for PR #7 must never suppress feedback on PR #8.
    // The check is cheap defence in depth — REST comment ids are globally
    // unique today, and `TriageDisposition.merge` replaces the disposition
    // when the PR changes — but the rule "for that PR" is explicit, and a
    // disposition for another PR leaves the feedback undispositioned, so it
    // routes to TRIAGE exactly as it would without any disposition.
    const keys = feedbackKeysOf(actionable);
    if (disposition && disposition.prNumber === pr.number && disposition.coversAll(keys)) {
      return null;
    }

    return {
      prNumber: pr.number,
      commentCount: actionable.length,
      payload: actionable.map((c) => `- [${c.author || 'Unknown'}]: ${c.body}`).join('\n')
    };
  } catch {
    return null;
  }
}

/**
 * Reads the metadata of the MOST RECENT review entry in the checkpoint
 * history (issues #259, #313).
 *
 * `RunReviewUseCase` records everything about a verdict in the metadata of
 * the history entry it writes (`reviewVerdict`, `reviewTokens`,
 * `reviewRound`, `reviewSource`, …). Both the COMMIT-gate description
 * (#259) and the IMPLEMENT remediation channel (#313) read that ONE record,
 * so the scan lives here.
 *
 * The history is scanned backwards: the newest review entry wins, so a
 * re-recorded verdict cannot inherit older fields. An entry without a
 * non-empty string `reviewVerdict` is not a review entry and is skipped.
 */
export function lastReviewMetadata(runner: GetNextActionRunner, sm: StateMachine): Record<string, unknown> | null {
  const history = sm.history;

  for (let index = history.length - 1; index >= 0; index -= 1) {
    const metadata = history[index].metadata;
    const verdict = metadata?.reviewVerdict;
    if (typeof verdict === 'string' && verdict.length > 0) {
      return metadata ?? null;
    }
  }

  return null;
}

/**
 * The newest recorded TRIAGE exit, or null (issue #351).
 *
 * Mirrors `lastReviewMetadata`: the history is scanned backwards, so the
 * exit the idle report names is the most recent one.
 */
export function lastTriageExit(runner: GetNextActionRunner, sm: StateMachine): Record<string, unknown> | null {
  for (let index = sm.history.length - 1; index >= 0; index -= 1) {
    const metadata = sm.history[index].metadata;
    if (metadata?.triageExit === TRIAGE_EXIT_PULL_REQUEST_TERMINAL) {
      return metadata ?? null;
    }
  }
  return null;
}

/**
 * Reads the MOST RECENT recorded AI-review verdict from the checkpoint
 * history (issue #259).
 *
 * `RunReviewUseCase` records the verdict in the metadata of the history
 * entry it writes (`reviewVerdict`), so the COMMIT gate can describe what
 * actually happened instead of hard-coding "Review passed". The scan is
 * shared with the remediation channel (issue #313): the newest review entry
 * wins, so a re-recorded verdict cannot inherit older fields.
 */
export function lastReviewVerdict(runner: GetNextActionRunner, sm: StateMachine): string | null {
  const verdict = lastReviewMetadata(runner, sm)?.reviewVerdict;
  return typeof verdict === 'string' && verdict.length > 0 ? verdict : null;
}

/**
 * Reads the MOST RECENT recorded AI-review verdict SOURCE from the checkpoint
 * history (issue #297, AC10).
 *
 * Mirrors `lastReviewVerdict`: the last review entry wins, so a re-recorded
 * verdict cannot inherit an older provenance. Returns null when no review has
 * persisted a source (legacy checkpoints).
 */
export function lastReviewSource(runner: GetNextActionRunner, sm: StateMachine): string | null {
  const history = sm.history;

  for (let index = history.length - 1; index >= 0; index -= 1) {
    const source = history[index].metadata?.reviewSource;
    if (typeof source === 'string' && source.length > 0) {
      return source;
    }
  }

  return null;
}

/**
 * Whether the most recent review was cross-checked by a real (non-bypassed)
 * Tier 1 critique report (issue #297, AC10). Defaults to false — a record that
 * cannot prove the cross-check never claims it.
 */
export function lastCritiqueVerified(runner: GetNextActionRunner, sm: StateMachine): boolean {
  const history = sm.history;

  for (let index = history.length - 1; index >= 0; index -= 1) {
    const entry = history[index];
    if (typeof entry.metadata?.reviewSource === 'string') {
      return entry.metadata?.critiqueVerified === true;
    }
  }

  return false;
}

/**
 * Renders `NOTE_REVIEW_DISPATCH_ORDINAL` for the current REVIEW round
 * (issue #272). Mirrors `formatStaleWorktreeNote`'s placeholder style in the
 * CLI rather than inventing a second templating mechanism.
 */
export function formatReviewDispatchOrdinal(runner: GetNextActionRunner, current: number): string {
  return NOTE_REVIEW_DISPATCH_ORDINAL
    .replace('{n}', String(current))
    .replace('{max}', String(MAX_REVIEW_DISPATCH_LOOPS));
}

/**
 * Renders one of the early-stage ordinal notes (`{n}`) for the current
 * DISCOVERY/PLAN round (issue #292).
 */
export function formatDispatchOrdinal(runner: GetNextActionRunner, template: string, current: number): string {
  return template.replace('{n}', String(current));
}

/** Renders the breaker's cap + the way out of it (issue #272). */
export function formatReviewDispatchCap(runner: GetNextActionRunner, channelCommand: string): string {
  return NOTE_REVIEW_DISPATCH_CAP
    .replace('{max}', String(MAX_REVIEW_DISPATCH_LOOPS))
    .replace('{command}', channelCommand);
}

/**
 * Builds the COMMIT-gate description for the recorded review verdict.
 *
 * The approved path keeps its original wording; every other verdict says
 * what actually happened. A skipped review is advisory, never a pass — the
 * #236 fail-open is preserved, only the WORDING at this gate changes.
 *
 * Issue #297: the provenance suffix is appended only when a source was
 * recorded, so a legacy checkpoint renders exactly as it did before.
 */
export function buildCommitGateDescription(runner: GetNextActionRunner, record: {
  readonly verdict: string | null;
  readonly source: string | null;
  readonly critiqueVerified: boolean;
}): string {
  // Issue #315 (AC-21 / #332): the delivery step is part of the gate, not an
  // optional postscript — a pushed branch with no PR is not a delivered run.
  const commitInstructions =
    'Draft conventional commit, prompt for confirmation, push to remote, open the PR, and teardown worktree. The run is NOT delivered until that PR is merged.';

  let verdictLine: string;
  if (record.verdict === VERDICT_APPROVED) {
    verdictLine = 'Review passed.';
  } else if (record.verdict === VERDICT_SKIPPED) {
    verdictLine = 'AI review was SKIPPED (no reviewer output, no critique report) — advisory, not a pass.';
  } else if (record.verdict === VERDICT_CHANGES_REQUESTED) {
    verdictLine = 'AI review requested changes — this checkpoint should not be at the COMMIT gate.';
  } else {
    verdictLine = 'No AI review verdict is recorded for this task.';
  }

  const provenance = record.source
    ? ` [Verdict source: ${record.source}; Tier 1 critique verified: ${record.critiqueVerified}]`
    : '';

  return `${verdictLine}${provenance} ${commitInstructions}`;
}
