/**
 * codeloop - GitHubGateway Port Interface
 *
 * Inversion of control interface for discovering repository and issue context via GitHub CLI.
 */

export interface GitHubComment {
  readonly author: string;
  readonly body: string;
  readonly createdAt?: string;
}

import { PRCategory } from '../domain';

/**
 * The categories a PR review comment can be classified into. The values live in
 * the domain so the classifier and the port contract cannot drift apart.
 */
export type PRCommentCategory = PRCategory;

/**
 * The GitHub surface a PR comment was fetched from.
 *
 * - `conversation`: a PR conversation comment (`issues/{n}/comments`)
 * - `review`: a submitted PR review body (`pulls/{n}/reviews`)
 * - `inline`: an inline diff review comment (`pulls/{n}/comments`)
 */
export type PRCommentSurface = 'conversation' | 'review' | 'inline';

export interface PullRequestReviewComment {
  /**
   * REST database id. GitHub assigns every comment row its own database id, so
   * the ids observed in the wild do not overlap across surfaces — but the API
   * does not document that guarantee, so an id is only ever used within its own
   * surface: inline ids are matched against review threads, conversation ids
   * identify the comment a dismissal reply answers.
   */
  readonly id?: number;
  /**
   * Which GitHub surface the comment came from. Absent means `inline`, the
   * historical meaning of `id`.
   */
  readonly surface?: PRCommentSurface;
  readonly author: string;
  readonly body: string;
  readonly path?: string;
  readonly line?: number;
  readonly state?: string;
  readonly createdAt?: string;
  readonly category?: PRCommentCategory;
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
export interface ReviewThread {
  readonly id: string;
  readonly commentIds: readonly number[];
  /** True when the thread is already resolved (closed), whatever answered it. */
  readonly isResolved: boolean;
}

/**
 * @deprecated Use {@link ReviewThread}. The name survives for compatibility;
 * a thread now carries its resolution state.
 */
export type UnresolvedReviewThread = ReviewThread;

export interface GitHubIssueMilestone {
  readonly title: string;
}

export interface GitHubIssueData {
  readonly repo: string;
  readonly number: number;
  readonly title: string;
  readonly body: string;
  /**
   * `'OPEN' | 'CLOSED'`. NEVER synthesised: an absent state means the state was
   * not measured (#328). A caller that authorizes a write must use
   * {@link GitHubGateway.fetchIssueStrict}, which refuses such a payload.
   */
  readonly state?: string;
  readonly labels: readonly string[];
  readonly comments: readonly GitHubComment[];
  readonly milestone?: GitHubIssueMilestone;
  /**
   * Set only when a LENIENT read failed; the rest of this object is synthetic.
   */
  readonly error?: string;
}

export interface GitHubPullRequestData {
  readonly number: number;
  readonly title: string;
  /** PR description; the only place a GitHub closing keyword (`Closes #n`) is asserted. */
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
export interface GitHubMilestoneSummary {
  readonly number: number;
  readonly title: string;
}

export interface ListPullRequestsOptions extends GitHubGatewayOptions {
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
  readonly pullRequest: GitHubPullRequestData;
}

export interface GitHubGatewayOptions {
  readonly repo?: string;
  readonly cwd?: string;
}

/** A single check status reported by `gh pr checks` (issue #575). */
export interface GitHubCheckStatus {
  readonly name: string;
  readonly state: string;
  readonly bucket: string;
  readonly link?: string | null;
  readonly completedAt?: string | null;
}

export interface GitHubCheckStatusOptions extends GitHubGatewayOptions {
  readonly requiredOnly?: boolean;
}

export interface FindPullRequestOptions extends GitHubGatewayOptions {
  readonly issueNumber?: number | string;
  readonly headBranch?: string;
  readonly baseBranch?: string;
  readonly state?: string;
}

export interface CreatePullRequestOptions extends GitHubGatewayOptions {
  readonly title: string;
  readonly body: string;
  readonly baseBranch: string;
  readonly headBranch: string;
  readonly labels?: readonly string[];
  readonly draft?: boolean;
}

export interface CreateLabelOptions extends GitHubGatewayOptions {
  readonly color?: string;
  readonly description?: string;
}

/** Options for creating a new issue (issue #557). */
export interface CreateIssueOptions extends GitHubGatewayOptions {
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

export interface GitHubGateway {
  /**
   * Resolves the active GitHub repository slug ('owner/repo') from git remotes or manifest.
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
    options?: GitHubGatewayOptions
  ): Promise<GitHubIssueData | null> | GitHubIssueData | null;

  /**
   * FAIL-CLOSED read, for decisions that write to GitHub (#328).
   *
   * Returns the issue when `gh issue view` succeeded AND reported exactly
   * 'OPEN' or 'CLOSED'; THROWS `GitHubContextError` otherwise (non-zero exit,
   * malformed JSON, missing/unrecognised state, invalid number).
   *
   * Optional, matching this port's convention for capabilities. `SyncUseCase`
   * REFUSES to write when it is absent rather than falling back to the lenient
   * read.
   */
  fetchIssueStrict?(
    issueNumber: number,
    options?: GitHubGatewayOptions
  ): Promise<GitHubIssueData> | GitHubIssueData;

  /**
   * Searches for a pull request by head branch or associated issue number.
   */
  findPullRequest?(
    options: FindPullRequestOptions
  ): Promise<GitHubPullRequestData | null> | GitHubPullRequestData | null;

  /**
   * Opens a pull request on GitHub via gh CLI.
   */
  createPullRequest?(
    options: CreatePullRequestOptions
  ): Promise<GitHubPullRequestData> | GitHubPullRequestData;

  /**
   * Applies labels to an issue or pull request.
   */
  applyLabels?(
    targetNumber: number,
    labels: readonly string[],
    options?: GitHubGatewayOptions
  ): Promise<void> | void;

  /**
   * Reports whether a label exists in the repository (issue #502).
   *
   * Optional, matching this port's convention for capabilities. A caller that
   * must guarantee a label before writing treats ABSENCE as "cannot verify"
   * and refuses — it never assumes the label exists.
   */
  labelExists?(name: string, options?: GitHubGatewayOptions): Promise<boolean> | boolean;

  /**
   * Creates a label, or updates its colour/description when it already exists
   * (`gh label create --force`, issue #502).
   */
  createLabel?(name: string, options?: CreateLabelOptions): Promise<void> | void;

  /**
   * Posts a comment on an issue or pull request.
   */
  commentOnIssue?(
    issueNumber: number,
    comment: string,
    options?: GitHubGatewayOptions
  ): Promise<void> | void;

  /**
   * Closes an issue on GitHub.
   */
  closeIssue?(
    issueNumber: number,
    options?: GitHubGatewayOptions
  ): Promise<void> | void;

  /**
   * Fetches review comments and reviews for a pull request.
   */
  fetchPullRequestComments?(
    prNumber: number,
    options?: GitHubGatewayOptions
  ): Promise<PullRequestReviewComment[]> | PullRequestReviewComment[];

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
    options?: GitHubGatewayOptions
  ): Promise<ReviewThread[]> | ReviewThread[];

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
    options?: GitHubGatewayOptions
  ): Promise<UnresolvedReviewThread[]> | UnresolvedReviewThread[];

  /**
   * Posts a reply on a review thread (by GraphQL node ID).
   */
  replyToThread?(
    threadId: string,
    body: string,
    options?: GitHubGatewayOptions
  ): Promise<void> | void;

  /**
   * Resolves a review thread via GraphQL `resolveReviewThread`.
   */
  resolveReviewThread?(
    threadId: string,
    options?: GitHubGatewayOptions
  ): Promise<void> | void;

  /**
   * Posts a reply on the PR conversation surface, answering one conversation
   * comment. GitHub has no "resolve" affordance for conversation comments, so
   * a dismissal answers them with a comment instead.
   */
  replyToConversationComment?(
    prNumber: number,
    commentId: number,
    body: string,
    options?: GitHubGatewayOptions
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
    options?: GitHubGatewayOptions
  ): Promise<number | null> | number | null;

  /** Lists the repository's label names verbatim (issue #557). */
  listLabels?(options?: GitHubGatewayOptions): Promise<readonly string[]> | readonly string[];

  /** Lists the repository's milestone titles (issue #557). */
  listMilestones?(
    options?: GitHubGatewayOptions
  ): Promise<readonly string[]> | readonly string[];

  /**
   * Fetches the PR's check statuses (`gh pr checks`, issue #575).
   *
   * Optional, matching this port's capability convention. Callers treat an
   * absent method as a transient failure rather than assuming no checks.
   */
  fetchCheckStatus?(
    prNumber: number,
    options?: GitHubCheckStatusOptions
  ): Promise<readonly GitHubCheckStatus[]> | readonly GitHubCheckStatus[];

  /** Lists an issue's comments with author and original date (issue #557). */
  listIssueComments?(
    issueNumber: number,
    options?: GitHubGatewayOptions
  ): Promise<readonly GitHubComment[]> | readonly GitHubComment[];

  /** First-class phase orchestration capabilities (issue #593). */
  listMilestoneSummaries?(
    options?: GitHubGatewayOptions
  ): Promise<readonly GitHubMilestoneSummary[]> | readonly GitHubMilestoneSummary[];

  listMilestoneIssues?(
    milestoneTitle: string,
    options?: GitHubGatewayOptions
  ): Promise<readonly GitHubIssueData[]> | readonly GitHubIssueData[];

  listPullRequests?(
    options: ListPullRequestsOptions
  ): Promise<readonly GitHubPullRequestData[]> | readonly GitHubPullRequestData[];

  fetchPullRequestByNumber?(
    prNumber: number,
    options?: GitHubGatewayOptions
  ): Promise<GitHubPullRequestData | null> | GitHubPullRequestData | null;

  mergePullRequest?(
    options: MergePullRequestOptions
  ): Promise<MergePullRequestResult> | MergePullRequestResult;
}

/**
 * Pure formatting function to transform structured GitHub issue data into markdown prompt context.
 */
export function formatIssueForPrompt(issueData: GitHubIssueData | null): string {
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
