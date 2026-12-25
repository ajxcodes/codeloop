import { TriageEvidenceDetection } from './types';
import { GitHubPullRequestData, PullRequestReviewComment } from '../../ports';
import { TriageDisposition, TriageEvidence, TriageEvidenceSerialized, StateMachine, TRIAGE_EXIT_PULL_REQUEST_TERMINAL, NOTE_REVIEW_DISPATCH_ORDINAL, MAX_REVIEW_DISPATCH_LOOPS, NOTE_REVIEW_DISPATCH_CAP, VERDICT_APPROVED, VERDICT_SKIPPED, VERDICT_CHANGES_REQUESTED } from '../../domain';
import { actionableReviewFeedback, feedbackKeyOf, critiqueSeverityOfComment, isCritiqueReviewComment } from '../triage-feedback';
import {
  buildFailedCheckEvidence,
  createCiCheckFetchCache,
  fetchFailedChecksCached
} from '../ci-evidence';
import type { CiCheckFetchCache } from '../ci-evidence';
import type { GetNextActionRunner } from './types';

/**
 * The ONE guarded PR lookup (issue #351).
 *
 * `next` is a query: an offline, unauthenticated or rate-limited GitHub must
 * still get an answer, so every failure collapses to `null` — "not measured",
 * never "closed". Callers decide what null means; this helper never guesses.
 */
export async function findPullRequestOrNull(runner: Pick<GetNextActionRunner, 'githubGateway'>,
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
 * Whether the recorded disposition covers this evidence item (issue #573).
 *
 * A covered key suppresses ONLY that key, and only for a matching subject:
 * when both sides carry an issue they must agree, and when both sides carry a
 * pull request number they must agree. A disposition for PR #6 never
 * suppresses PR #7's feedback (issue #269, R4).
 */
function dispositionCoversEvidence(
  disposition: TriageDisposition | null,
  evidence: TriageEvidence
): boolean {
  if (!disposition || !disposition.covers(evidence.key)) {
    return false;
  }
  if (disposition.issue !== null && disposition.issue !== evidence.issue) {
    return false;
  }
  if (
    disposition.prNumber !== null &&
    evidence.prNumber !== null &&
    disposition.prNumber !== evidence.prNumber
  ) {
    return false;
  }
  return true;
}

/**
 * Whether evidence is still current (invariant 3, issue #573).
 *
 * - `pr-comment` is actionable only while an OPEN PR matches its PR number
 *   (and its head SHA, when recorded);
 * - `ci-check` is actionable only while the current head SHA is known and
 *   equal (a CI record always carries a head SHA);
 * - `operator-note` has no PR/head requirement;
 * - evidence anchored to a different issue is ignored.
 */
function isCurrentEvidence(
  evidence: TriageEvidence,
  issue: number,
  openPr: GitHubPullRequestData | null,
  currentHeadSha: string | null
): boolean {
  if (evidence.issue !== issue) {
    return false;
  }
  if (evidence.source === 'operator-note') {
    return true;
  }
  if (evidence.source === 'pr-comment') {
    if (!openPr || !openPr.number) {
      return false;
    }
    if (evidence.prNumber === null || evidence.prNumber !== openPr.number) {
      return false;
    }
    if (evidence.headSha !== null && evidence.headSha !== currentHeadSha) {
      return false;
    }
    return true;
  }
  if (evidence.source === 'ci-check') {
    if (currentHeadSha === null) {
      return false;
    }
    if (
      openPr &&
      evidence.prNumber !== null &&
      evidence.prNumber !== openPr.number
    ) {
      return false;
    }
    return evidence.headSha === currentHeadSha;
  }
  return false;
}

function normalizePersistedEvidence(
  persisted: readonly (TriageEvidence | TriageEvidenceSerialized)[] | null | undefined
): TriageEvidence[] {
  if (!Array.isArray(persisted)) {
    return [];
  }
  const normalized: TriageEvidence[] = [];
  for (const entry of persisted) {
    const evidence = entry instanceof TriageEvidence ? entry : TriageEvidence.fromJSON(entry);
    if (evidence) {
      normalized.push(evidence);
    }
  }
  return normalized;
}

/**
 * Probes the task for unaddressed, current TRIAGE evidence (issue #573).
 *
 * Reuses the exact optional-port PR lookup and comment classification of the
 * old `detectOpenReviewFeedback` (issues #237, #269, #397): an offline or
 * rate-limited GitHub still yields an answer, and the tool's own replies and
 * automated summaries are never feedback. Fresh PR-comment evidence is
 * combined with persisted evidence (issue-matched, deduped by `source+key`,
 * fresh wins), then filtered to the current head SHA and to keys the recorded
 * disposition does NOT cover.
 */
export async function detectTriageEvidence(
  runner: Pick<GetNextActionRunner, 'githubGateway'>,
  issue: number,
  cwd: string,
  disposition: TriageDisposition | null,
  persistedEvidence: readonly (TriageEvidence | TriageEvidenceSerialized)[] = [],
  options: { readonly fetchChecks?: boolean; readonly ciCache?: CiCheckFetchCache } = {}
): Promise<TriageEvidenceDetection | null> {
  const gateway = runner.githubGateway;

  try {
    const pr = gateway?.findPullRequest
      ? await findPullRequestOrNull(runner, issue, cwd)
      : null;
    // Only an OPEN PR's review feedback is actionable: a merged or closed one
    // was already resolved by whatever closed it.
    const openPr = pr && pr.state === 'OPEN' && pr.number ? pr : null;
    const currentHeadSha = openPr?.headRefOid ?? null;

    let actionableComments: readonly PullRequestReviewComment[] = [];
    if (openPr && gateway?.fetchPullRequestComments) {
      try {
        const fetched = await gateway.fetchPullRequestComments(openPr.number, { cwd });
        if (fetched) {
          // Same predicate as run-preflight-check.ts: an empty comment list is
          // not feedback.
          //
          // The ACTIONABLE comments are the only ones that can route the
          // pipeline (issue #269): the tool's own replies and the repository's
          // automated summaries are not feedback. The selector is SHARED with
          // the TRIAGE command (issue #397), so the dispatched set and the
          // acted-on set are the same predicate.
          actionableComments = fetched.length > 0 ? actionableReviewFeedback(fetched) : [];
        }
      } catch {
        actionableComments = [];
      }
    }

    const recordedAt = new Date().toISOString();
    const fresh: TriageEvidence[] = [];
    if (openPr) {
      for (const comment of actionableComments) {
        const meta: Record<string, unknown> = {};
        if (typeof comment.id === 'number') {
          meta.commentId = comment.id;
        }
        if (comment.surface) {
          meta.surface = comment.surface;
        }
        if (comment.state) {
          meta.state = comment.state;
        }
        // Issue #601: additive provenance for the AWAIT_CI Critique severity
        // filter. Existing keys/shapes stay untouched when these are absent.
        if (typeof comment.author === 'string' && comment.author.length > 0) {
          meta.author = comment.author;
        }
        const severity = critiqueSeverityOfComment(comment);
        if (severity !== null && severity.length > 0) {
          meta.severity = severity;
        }
        if (typeof comment.category === 'string' && comment.category.length > 0) {
          meta.category = comment.category;
        }
        meta.critiqueSource = isCritiqueReviewComment({
          author: comment.author,
          body: comment.body,
          severity: comment.severity,
          category: comment.category
        });
        fresh.push(
          new TriageEvidence({
            source: 'pr-comment',
            key: feedbackKeyOf(comment),
            summary: `- [${comment.author || 'Unknown'}]: ${comment.body}`,
            issue,
            prNumber: openPr.number,
            headSha: openPr.headRefOid ?? null,
            meta,
            recordedAt
          })
        );
      }

      // Issue #578: failing checks on the OPEN PR's current head SHA. At most
      // one `fetchFailedChecks` call per invocation, memoised by (PR, head
      // SHA) via the shared cache. Logs/models are NEVER touched here.
      if (
        options.fetchChecks !== false &&
        currentHeadSha !== null &&
        gateway &&
        typeof gateway.fetchFailedChecks === 'function'
      ) {
        const failedChecks = await fetchFailedChecksCached(
          gateway,
          openPr.number,
          currentHeadSha,
          cwd,
          options.ciCache ?? createCiCheckFetchCache()
        );
        fresh.push(
          ...buildFailedCheckEvidence(
            failedChecks,
            currentHeadSha,
            issue,
            openPr.number,
            recordedAt
          )
        );
      }
    }

    // Combine persisted (issue-matched) with fresh; fresh wins the same
    // source+key pair.
    const combined = new Map<string, TriageEvidence>();
    for (const evidence of normalizePersistedEvidence(persistedEvidence)) {
      if (evidence.issue === issue) {
        combined.set(`${evidence.source}:${evidence.key}`, evidence);
      }
    }
    for (const evidence of fresh) {
      combined.set(`${evidence.source}:${evidence.key}`, evidence);
    }

    const detected = [...combined.values()].filter((evidence) =>
      isCurrentEvidence(evidence, issue, openPr, currentHeadSha)
    );
    const actionable = detected.filter(
      (evidence) => !dispositionCoversEvidence(disposition, evidence)
    );

    if (actionable.length === 0) {
      return null;
    }

    return {
      prNumber: openPr?.number ?? null,
      evidence: actionable,
      detected,
      commentCount: actionable.filter((evidence) => evidence.source === 'pr-comment').length,
      payload: actionable.map((evidence) => evidence.summary).join('\n'),
      headSha: currentHeadSha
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
