/**
 * codeloop - VcsPlatformGateway Port Interface
 *
 * Inversion of control interface for discovering repository, issue and
 * pull-request context across version-control hosting platforms.
 */

export type VcsPlatformKind = 'github' | 'gitea';

export interface VcsComment {
  readonly author: string;
  readonly body: string;
  readonly createdAt?: string;
}

import { PRCategory } from '../domain';

/**
 * The categories a PR review comment can be classified into. The values live in
 * the domain so the classifier and the port contract cannot drift apart.
 */
export type VcsCommentCategory = PRCategory;

/**
 * The hosting surface a PR comment was fetched from.
 *
 * - `conversation`: a PR conversation comment (`issues/{n}/comments`)
 * - `review`: a submitted PR review body (`pulls/{n}/reviews`)
 * - `inline`: an inline diff review comment (`pulls/{n}/comments`)
 */
export type VcsCommentSurface = 'conversation' | 'review' | 'inline';

export interface VcsPullRequestComment {
  /**
   * REST database id. Every comment row carries its own database id, so the
   * ids observed in the wild do not overlap across surfaces — but the API
   * does not document that guarantee, so an id is only ever used within its own
   * surface: inline ids are matched against review threads, conversation ids
   * identify the comment a dismissal reply answers.
   */
  readonly id?: number;
  /**
   * Which surface the comment came from. Absent means `inline`, the
   * historical meaning of `id`.
   */
  readonly surface?: VcsCommentSurface;
  readonly author: string;
  readonly body: string;
  readonly path?: string;
  readonly line?: number;
  readonly state?: string;
  readonly createdAt?: string;
  readonly category?: VcsCommentCategory;
  readonly severity?: string;
}

/**
 * A review thread of a pull request.
 *
 * The resolution state is NOT the cross-run memory of the inline surface: the
 * review bot auto-resolves the threads it creates, so a resolved thread can
 * be completely unanswered. The cross-run memory is the dismissal MARKER in
 * the thread — the caller reads it off the thread's comments.
 */
export interface VcsReviewThread {
  readonly id: string;
  readonly commentIds: readonly number[];
  /** True when the thread is already resolved (closed), whatever answered it. */
  readonly isResolved: boolean;
}

export interface VcsIssueMilestone {
  readonly title: string;
}

export interface VcsIssueData {
  readonly repo: string;
  readonly number: number;
  readonly title: string;
  readonly body: string;
  /**
   * `'OPEN' | 'CLOSED'`. NEVER synthesised: an absent state means the state was
   * not measured (#328). A caller that authorizes a write must use
   * {@link VcsPlatformGateway.fetchIssueStrict}, which refuses such a payload.
   */
  readonly state?: string;
  readonly labels: readonly string[];
  readonly comments: readonly VcsComment[];
  readonly milestone?: VcsIssueMilestone;
  /**
   * Set only when a LENIENT read failed; the rest of this object is synthetic.
   */
  readonly error?: string;
}

export interface VcsPullRequestData {
  readonly number: number;
  readonly title: string;
  /** PR description; the only place a closing keyword (`Closes #n`) is asserted. */
  readonly body?: string;
  readonly state: string; // 'OPEN' | 'MERGED' | 'CLOSED'
  readonly baseRefName: string;
  readonly headRefName: string;
  /** The current head commit SHA, when the gateway measured it (issue #573). */
  readonly headRefOid?: string;
  readonly url: string;
  readonly merged: boolean;
  readonly labels: readonly string[];
  readonly mergeStateStatus?: string;
  readonly mergeable?: string;
  /** The merge commit SHA, when measured (issue #593). */
  readonly mergeCommitSha?: string;
}

/** A milestone summary resolved by title and number (issue #593). */
export interface VcsMilestoneSummary {
  readonly number: number;
  readonly title: string;
}

export interface ListPullRequestsOptions extends VcsGatewayOptions {
  readonly headBranch?: string;
  readonly baseBranch?: string;
  readonly state?: string;
}

export interface MergePullRequestOptions {
  readonly prNumber: number;
  readonly method: 'merge' | 'squash' | 'rebase';
  readonly expectedHeadOid: string;
  readonly repo?: string;
  readonly cwd?: string;
}

export interface MergePullRequestResult {
  readonly merged: true;
  readonly mergeCommitSha: string;
  readonly pullRequest: VcsPullRequestData;
}

export interface VcsGatewayOptions {
  readonly repo?: string;
  readonly cwd?: string;
}

/** A single check status reported by the platform (issue #575). */
export interface VcsCheckStatus {
  readonly name: string;
  readonly state: string;
  readonly bucket: string;
  readonly link?: string | null;
  readonly completedAt?: string | null;
}

export interface VcsCheckStatusOptions extends VcsGatewayOptions {
  readonly requiredOnly?: boolean;
}

/** A failed check run or legacy commit status on the PR's current head (issue #578). */
export interface VcsFailedCheck {
  readonly id: string;
  readonly checkRunId?: number;
  readonly runId?: number | null;
  readonly name: string;
  readonly url?: string | null;
  readonly status: string;
  readonly conclusion: string;
  readonly headSha: string;
}

/** A bounded failed-check log payload (issue #578). */
export interface VcsCheckLog {
  readonly log: string;
  readonly truncated: boolean;
  readonly bytes: number;
}

export interface FindPullRequestOptions extends VcsGatewayOptions {
  readonly issueNumber?: number | string;
  readonly headBranch?: string;
  readonly baseBranch?: string;
  readonly state?: string;
}

export interface CreatePullRequestOptions extends VcsGatewayOptions {
  readonly title: string;
  readonly body: string;
  readonly baseBranch: string;
  readonly headBranch: string;
  readonly labels?: readonly string[];
  readonly draft?: boolean;
}

export interface CreateLabelOptions extends VcsGatewayOptions {
  readonly color?: string;
  readonly description?: string;
}

/** Options for creating a new issue (issue #557). */
export interface CreateIssueOptions extends VcsGatewayOptions {
  readonly title: string;
  readonly body: string;
  readonly labels?: readonly string[];
  readonly milestone?: string | null;
}

/** The identity of a freshly created issue (issue #557). */
export interface CreatedIssue {
  readonly number: number;
  readonly url: string;
}

export interface VcsPlatformGateway {
  /** The platform this adapter speaks to. */
  readonly platform?: VcsPlatformKind;

  /**
   * Resolves the active repository slug ('owner/repo') from git remotes or manifest.
   */
  getCurrentRepo(cwd?: string): Promise<string | null> | string | null;

  /**
   * LENIENT read, for prompt/context building ONLY.
   *
   * On failure it returns a synthetic object carrying `error` and NO `state`.
   * Never authorize a write from this result — use {@link fetchIssueStrict}.
   */
  fetchIssue(
    issueNumber: number,
    options?: VcsGatewayOptions
  ): Promise<VcsIssueData | null> | VcsIssueData | null;

  /**
   * FAIL-CLOSED read, for decisions that write to the tracker (#328).
   *
   * Returns the issue when the read succeeded AND reported exactly
   * 'OPEN' or 'CLOSED'; THROWS a context error otherwise (non-zero exit,
   * malformed JSON, missing/unrecognised state, invalid number).
   *
   * Optional, matching this port's convention for capabilities. `SyncUseCase`
   * REFUSES to write when it is absent rather than falling back to the lenient
   * read.
   */
  fetchIssueStrict?(
    issueNumber: number,
    options?: VcsGatewayOptions
  ): Promise<VcsIssueData> | VcsIssueData;

  /**
   * Searches for a pull request by head branch or associated issue number.
   */
  findPullRequest?(
    options: FindPullRequestOptions
  ): Promise<VcsPullRequestData | null> | VcsPullRequestData | null;

  /**
   * Opens a pull request on the platform.
   */
  createPullRequest?(
    options: CreatePullRequestOptions
  ): Promise<VcsPullRequestData> | VcsPullRequestData;

  /**
   * Applies labels to an issue or pull request.
   */
  applyLabels?(
    targetNumber: number,
    labels: readonly string[],
    options?: VcsGatewayOptions
  ): Promise<void> | void;

  /**
   * Reports whether a label exists in the repository (issue #502).
   *
   * Optional, matching this port's convention for capabilities. A caller that
   * must guarantee a label before writing treats ABSENCE as "cannot verify"
   * and refuses — it never assumes the label exists.
   */
  labelExists?(name: string, options?: VcsGatewayOptions): Promise<boolean> | boolean;

  /**
   * Creates a label, or updates its colour/description when it already exists
   * (issue #502).
   */
  createLabel?(name: string, options?: CreateLabelOptions): Promise<void> | void;

  /**
   * Posts a comment on an issue or pull request.
   */
  commentOnIssue?(
    issueNumber: number,
    comment: string,
    options?: VcsGatewayOptions
  ): Promise<void> | void;

  /**
   * Closes an issue.
   */
  closeIssue?(
    issueNumber: number,
    options?: VcsGatewayOptions
  ): Promise<void> | void;

  /**
   * Fetches review comments and reviews for a pull request.
   */
  fetchPullRequestComments?(
    prNumber: number,
    options?: VcsGatewayOptions
  ): Promise<VcsPullRequestComment[]> | VcsPullRequestComment[];

  /**
   * Lists the review threads of a pull request, RESOLVED ones included.
   *
   * The dismissal route needs the closed threads too: the threads that were
   * ANSWERED carry the tool's dismissal marker, and that marker — not the
   * resolution state — is the cross-run proof that their comments were
   * answered. A resolved thread is only CLOSED: the review bot auto-resolves
   * the threads it creates, so a resolved thread can be entirely unanswered,
   * and the route must answer those.
   */
  listReviewThreads?(
    prNumber: number,
    options?: VcsGatewayOptions
  ): Promise<VcsReviewThread[]> | VcsReviewThread[];

  /**
   * Lists unresolved review threads on a pull request, with the database ids
   * of the comments each thread contains.
   *
   * Gateways that cannot report the closed threads keep this method; the
   * dismissal route then sees only the OPEN threads, so it cannot read the
   * dismissal marker off the ones that were answered and closed.
   */
  listUnresolvedReviewThreads?(
    prNumber: number,
    options?: VcsGatewayOptions
  ): Promise<VcsReviewThread[]> | VcsReviewThread[];

  /**
   * Posts a reply on a review thread (by GraphQL node ID).
   */
  replyToThread?(
    threadId: string,
    body: string,
    options?: VcsGatewayOptions
  ): Promise<void> | void;

  /**
   * Resolves a review thread via GraphQL `resolveReviewThread`.
   */
  resolveReviewThread?(
    threadId: string,
    options?: VcsGatewayOptions
  ): Promise<void> | void;

  /**
   * Posts a reply on the PR conversation surface, answering one conversation
   * comment. Platforms with no "resolve" affordance for conversation comments
   * answer them with a comment instead.
   */
  replyToConversationComment?(
    prNumber: number,
    commentId: number,
    body: string,
    options?: VcsGatewayOptions
  ): Promise<void> | void;

  /**
   * Creates an issue and returns its number and URL (issue #557).
   *
   * Optional, matching this port's capability convention: `migrate-issue`
   * REFUSES a gateway without it instead of silently skipping the create.
   */
  createIssue?(options: CreateIssueOptions): Promise<CreatedIssue> | CreatedIssue;

  /**
   * Finds a destination issue whose body contains `marker` (issue #557).
   *
   * The migration marker is the idempotency key: one destination issue per
   * `Migrated from <source>#<n>`. Pull requests are skipped.
   */
  findIssueByBodyMarker?(
    marker: string,
    options?: VcsGatewayOptions
  ): Promise<number | null> | number | null;

  /** Lists the repository's label names verbatim (issue #557). */
  listLabels?(options?: VcsGatewayOptions): Promise<readonly string[]> | readonly string[];

  /** Lists the repository's milestone titles (issue #557). */
  listMilestones?(
    options?: VcsGatewayOptions
  ): Promise<readonly string[]> | readonly string[];

  /**
   * Fetches the PR's check statuses (issue #575).
   *
   * Optional, matching this port's capability convention. Callers treat an
   * absent method as a transient failure rather than assuming no checks.
   */
  fetchCheckStatus?(
    prNumber: number,
    options?: VcsCheckStatusOptions
  ): Promise<readonly VcsCheckStatus[]> | readonly VcsCheckStatus[];

  /**
   * Fetches the failed checks on the PR's current head SHA (issue #578).
   *
   * Optional, matching this port's capability convention: a gateway without CI
   * support (for example `tea`/Gitea) omits it and yields no CI evidence.
   */
  fetchFailedChecks?(
    prNumber: number,
    options?: VcsGatewayOptions
  ): Promise<readonly VcsFailedCheck[]> | readonly VcsFailedCheck[];

  /**
   * Fetches a bounded log for one failed check (issue #578).
   *
   * Optional: an absent method is treated as a distillation failure, never an
   * error that blocks TRIAGE.
   */
  fetchCheckLog?(
    check: VcsFailedCheck,
    options?: VcsGatewayOptions
  ): Promise<VcsCheckLog | null> | VcsCheckLog | null;

  /** Lists an issue's comments with author and original date (issue #557). */
  listIssueComments?(
    issueNumber: number,
    options?: VcsGatewayOptions
  ): Promise<readonly VcsComment[]> | readonly VcsComment[];

  /** First-class phase orchestration capabilities (issue #593). */
  listMilestoneSummaries?(
    options?: VcsGatewayOptions
  ): Promise<readonly VcsMilestoneSummary[]> | readonly VcsMilestoneSummary[];

  listMilestoneIssues?(
    milestoneTitle: string,
    options?: VcsGatewayOptions
  ): Promise<readonly VcsIssueData[]> | readonly VcsIssueData[];

  listPullRequests?(
    options: ListPullRequestsOptions
  ): Promise<readonly VcsPullRequestData[]> | readonly VcsPullRequestData[];

  fetchPullRequestByNumber?(
    prNumber: number,
    options?: VcsGatewayOptions
  ): Promise<VcsPullRequestData | null> | VcsPullRequestData | null;

  mergePullRequest?(
    options: MergePullRequestOptions
  ): Promise<MergePullRequestResult> | MergePullRequestResult;
}

/**
 * Pure formatting function to transform structured issue data into markdown prompt context.
 */
export function formatIssueForPrompt(issueData: VcsIssueData | null): string {
  if (!issueData) return '';
  if (issueData.error) {
    return `### Associated GitHub Issue: #${issueData.number} (Repository: ${issueData.repo})\n*(Warning: Unable to fetch live issue details: ${issueData.error})*\n`;
  }

  const labelBadge = issueData.labels.length > 0 ? issueData.labels.join(', ') : 'None';
  let formatted = `### Active Issue: #${issueData.number} - ${issueData.title}\n`;
  formatted += `- **Repository:** \`${issueData.repo}\`\n`;
  formatted += `- **Labels:** ${labelBadge}\n\n`;
  formatted += `#### Description:\n${issueData.body || '*(No description provided)*'}\n`;

  if (issueData.comments && issueData.comments.length > 0) {
    formatted += `\n#### Discussion & Comments (${issueData.comments.length}):\n`;
    issueData.comments.forEach((c) => {
      formatted += `> **@${c.author}** (${c.createdAt || 'recent'}):\n`;
      const quotedBody = (c.body || '').split('\n').map((line) => `> ${line}`).join('\n');
      formatted += `${quotedBody}\n\n`;
    });
  }

  return formatted.trim();
}
