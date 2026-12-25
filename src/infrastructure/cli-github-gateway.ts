/**
 * codeloop - CliGitHubGateway Infrastructure Adapter
 *
 * Implements GitHubGateway by invoking the GitHub CLI (`gh`).
 * Strictly prefixes all invocations with `env GITHUB_TOKEN=''` to use the authenticated local keyring.
 */

import { execSync, execFileSync, spawnSync } from 'child_process';
import * as path from 'path';
import * as fs from 'fs';
import {
  VcsPlatformGateway,
  GitHubGatewayOptions,
  GitHubIssueData,
  GitHubComment,
  CreateIssueOptions,
  CreatedIssue,
  PRCommentCategory,
  PullRequestReviewComment,
  ReviewThread,
  UnresolvedReviewThread,
  GitHubPullRequestData,
  FindPullRequestOptions,
  CreatePullRequestOptions,
  CreateLabelOptions,
  GitHubCheckStatus,
  GitHubCheckStatusOptions,
  VcsFailedCheck,
  VcsCheckLog,
  GitHubMilestoneSummary,
  ListPullRequestsOptions,
  MergePullRequestOptions,
  MergePullRequestResult,
  formatIssueForPrompt
} from '../ports';
import {
  GitHubContextError,
  prAssertsIssueDelivery,
  PR_CATEGORY_ERROR,
  PR_CATEGORY_QUESTION,
  PR_CATEGORY_GENERAL,
  PR_SEVERITY_CATEGORY_MAPPING,
  PR_MARKER_QUESTION,
  PR_MARKER_NIT,
  PR_MARKDOWN_MARKER_TEMPLATE,
  PR_BRACKET_MARKER_TEMPLATE,
  REGEX_PR_FEEDBACK_HEADER,
  SEVERITY_CRITICAL,
  SEVERITY_ERROR,
  SEVERITY_WARNING,
  SEVERITY_SUGGESTION,
  SEVERITY_INFO,
  SEVERITY_ICON_CRITICAL,
  SEVERITY_ICON_WARNING,
  SEVERITY_ICON_SUGGESTION,
  SEVERITY_ICON_INFO,
  ReviewSeverity,
  DISMISS_CONVERSATION_REPLY_REFERENCE,
  DISMISS_CONVERSATION_PERMALINK_TEMPLATE,
  DEFAULT_RELEASE_LABEL_COLOR,
  DEFAULT_CI_LOG_MAX_BYTES,
  isFailingCiConclusion,
  truncate,
  shellQuote
} from '../domain';

/**
 * The severity classification of a single PR comment.
 */
/** The bounded timeout for a `gh pr checks` read (issue #575). */
export const GH_CHECK_TIMEOUT_MS = 15000 as const;

/** Bounded CI log read limits (issue #578). */
export const GH_LOG_TIMEOUT_MS = 30000 as const;
export const GH_LOG_MAX_BUFFER_BYTES = 1024 * 1024;
export const GH_API_MAX_BUFFER_BYTES = 2 * 1024 * 1024;

/** Extracts a workflow run id from a GitHub Actions/details URL. */
function deriveRunIdFromUrl(url: string | null | undefined): number | null {
  if (typeof url !== 'string' || url.length === 0) return null;
  for (const pattern of [/\/actions\/runs\/(\d+)/, /\/runs\/(\d+)/, /\/job\/(\d+)/]) {
    const match = url.match(pattern);
    if (match) {
      const parsed = Number(match[1]);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }
  return null;
}

/**
 * Reads a PR's check buckets via `gh pr checks --json ...` (issue #575).
 *
 * `gh` exits non-zero when checks fail, so a parseable JSON array is accepted
 * regardless of exit code; an unparseable payload, spawn error or timeout
 * raises `GitHubContextError` naming `fetchCheckStatus` (never hangs).
 */
export interface PrCommentClassification {
  readonly category: PRCommentCategory;
  readonly severity: ReviewSeverity;
}

/**
 * Builds the markdown bold form of a marker: `**CRITICAL**`.
 */
function markdownMarker(marker: string): string {
  return PR_MARKDOWN_MARKER_TEMPLATE.replace('{marker}', marker.toLowerCase());
}

/**
 * Builds the legacy bracket form of a marker: `[error]`.
 */
function bracketMarker(marker: string): string {
  return PR_BRACKET_MARKER_TEMPLATE.replace('{marker}', marker.toLowerCase());
}

/**
 * The markers that may LEAD a comment's headline, most severe first.
 *
 * The markdown form the review bots emit (`**CRITICAL**`) and the legacy
 * bracket form (`[critical]`) are both honoured, but only at the head of the
 * headline — see {@link leadingMarkerOf}.
 */
const LEADING_MARKERS: readonly string[] = Object.freeze([
  SEVERITY_CRITICAL,
  SEVERITY_ERROR,
  SEVERITY_WARNING,
  SEVERITY_SUGGESTION,
  PR_MARKER_NIT,
  PR_MARKER_QUESTION,
  SEVERITY_INFO
]);

/**
 * The severity icons a headline may lead with.
 */
const LEADING_SEVERITY_ICONS: readonly string[] = Object.freeze([
  SEVERITY_ICON_CRITICAL,
  SEVERITY_ICON_WARNING,
  SEVERITY_ICON_SUGGESTION,
  SEVERITY_ICON_INFO
]);

/**
 * The headline of a comment — the line a reader recognises it by.
 *
 * The review bot's `**Review feedback on ...**` line is a HEADER, not the
 * headline: the finding itself follows on the next line, and that is where
 * the severity marker sits (`ℹ️ **INFO**: ...`).
 */
function headlineOf(body: string): string {
  const withoutHeader = (body || '').replace(REGEX_PR_FEEDBACK_HEADER, '');
  for (const line of withoutHeader.split('\n')) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return '';
}

/**
 * Strips a leading severity icon (`ℹ️`, `💡`, …) from a headline.
 */
function stripLeadingSeverityIcon(headline: string): string {
  for (const icon of LEADING_SEVERITY_ICONS) {
    if (headline.startsWith(icon)) {
      return headline.slice(icon.length).trimStart();
    }
  }
  return headline;
}

/**
 * The marker a comment LEADS with, or null when it leads with none.
 *
 * The marker is anchored to the START of the headline (after an optional
 * severity icon). A body that merely QUOTES a marker — a run summary that
 * lists the markers it saw, a dismissal reply that quotes the feedback it
 * answers, prose that mentions "the `**error**` path" — is not classified by
 * the quoted marker: the marker says what the comment is ABOUT, and only the
 * leading one does.
 */
function leadingMarkerOf(headline: string): string | null {
  const candidate = stripLeadingSeverityIcon(headline).toLowerCase();
  for (const marker of LEADING_MARKERS) {
    if (
      candidate.startsWith(markdownMarker(marker)) ||
      candidate.startsWith(bracketMarker(marker))
    ) {
      return marker;
    }
  }
  return null;
}

/**
 * The classification a leading marker implies.
 *
 * The CATEGORY is derived from the SEVERITY through the domain's mapping, so
 * the two can never disagree: a critical/error finding is ERROR, a
 * warning/suggestion is SUGGESTION, an informational one is INFO.
 *
 * Two categories sit outside the mapping on purpose: QUESTION (a comment that
 * IS a question) and GENERAL (a comment with no marker at all).
 */
function classificationOfMarker(marker: string): PrCommentClassification {
  switch (marker) {
    case SEVERITY_CRITICAL:
      return {
        category: PR_SEVERITY_CATEGORY_MAPPING[SEVERITY_CRITICAL],
        severity: SEVERITY_CRITICAL
      };
    case SEVERITY_ERROR:
      return { category: PR_SEVERITY_CATEGORY_MAPPING[SEVERITY_ERROR], severity: SEVERITY_ERROR };
    case SEVERITY_WARNING:
      return {
        category: PR_SEVERITY_CATEGORY_MAPPING[SEVERITY_WARNING],
        severity: SEVERITY_WARNING
      };
    case SEVERITY_SUGGESTION:
      return {
        category: PR_SEVERITY_CATEGORY_MAPPING[SEVERITY_SUGGESTION],
        severity: SEVERITY_SUGGESTION
      };
    case PR_MARKER_NIT:
      return {
        category: PR_SEVERITY_CATEGORY_MAPPING[SEVERITY_SUGGESTION],
        severity: SEVERITY_SUGGESTION
      };
    case PR_MARKER_QUESTION:
      return { category: PR_CATEGORY_QUESTION, severity: SEVERITY_INFO };
    case SEVERITY_INFO:
      return { category: PR_SEVERITY_CATEGORY_MAPPING[SEVERITY_INFO], severity: SEVERITY_INFO };
    default:
      return { category: PR_CATEGORY_GENERAL, severity: SEVERITY_INFO };
  }
}

/**
 * Classifies a PR review comment by severity.
 *
 * The review bots emit markdown markers (`ℹ️ **INFO**`, `💡 **SUGGESTION**`,
 * `**CRITICAL**`, `**ERROR**`, `**WARNING**`); the legacy bracket forms
 * (`[error]`, `[critical]`, ...) are still honoured. A `CHANGES_REQUESTED`
 * review is a blocking verdict regardless of its body.
 *
 * The marker is read from the LEADING position of the comment's headline —
 * the same anchoring the emoji form has always used. A marker quoted
 * anywhere else in the body classifies nothing: a run summary that lists the
 * markers it saw is not a suggestion, and prose that mentions "the
 * `**error**` path" is not an error.
 *
 * A bare `?` in prose is NOT a question marker: only an explicit question
 * marker, or a comment whose headline is itself a question, is a question.
 */
export function classifyPrCommentSeverity(
  body: string,
  reviewState?: string
): PrCommentClassification {
  const text = body || '';

  if ((reviewState || '').toUpperCase() === 'CHANGES_REQUESTED') {
    return { category: PR_CATEGORY_ERROR, severity: SEVERITY_ERROR };
  }

  const headline = headlineOf(text);

  // The leading marker of the headline decides the severity.
  const marker = leadingMarkerOf(headline);
  if (marker) {
    return classificationOfMarker(marker);
  }

  // A headline that is only a severity icon carries that icon's severity.
  if (headline.startsWith(SEVERITY_ICON_CRITICAL)) {
    return {
      category: PR_SEVERITY_CATEGORY_MAPPING[SEVERITY_CRITICAL],
      severity: SEVERITY_CRITICAL
    };
  }
  if (headline.startsWith(SEVERITY_ICON_WARNING)) {
    return {
      category: PR_SEVERITY_CATEGORY_MAPPING[SEVERITY_WARNING],
      severity: SEVERITY_WARNING
    };
  }
  if (headline.startsWith(SEVERITY_ICON_SUGGESTION)) {
    return {
      category: PR_SEVERITY_CATEGORY_MAPPING[SEVERITY_SUGGESTION],
      severity: SEVERITY_SUGGESTION
    };
  }
  if (headline.startsWith(SEVERITY_ICON_INFO)) {
    return { category: PR_SEVERITY_CATEGORY_MAPPING[SEVERITY_INFO], severity: SEVERITY_INFO };
  }

  // A comment is a question when it IS a question — not when its prose merely
  // contains a question mark.
  if (headline.endsWith('?')) {
    return { category: PR_CATEGORY_QUESTION, severity: SEVERITY_INFO };
  }

  // Nothing was detected: the comment carries no review marker at all.
  return { category: PR_CATEGORY_GENERAL, severity: SEVERITY_INFO };
}

/**
 * The maximum number of characters a SINGLE argv element may contribute to an
 * error message before it is truncated.
 */
const MAX_ERROR_ARG_CHARS = 200;

/**
 * The maximum number of characters the whole rendered argv may contribute to an
 * error message before it is truncated.
 */
const MAX_ERROR_ARGV_CHARS = 600;

/**
 * Renders an argv for an error message.
 *
 * The argv is the only diagnosis the argv path has: `runGh` embeds the whole
 * command in its error, so the argv path must carry enough of it to stay
 * diagnosable — without letting an arbitrarily long comment body flood the
 * message.
 */
function formatArgvForError(args: readonly string[]): string {
  const rendered = args
    .map((arg) => (arg.length > MAX_ERROR_ARG_CHARS ? `${arg.slice(0, MAX_ERROR_ARG_CHARS)}…` : arg))
    .join(' ');
  return rendered.length > MAX_ERROR_ARGV_CHARS
    ? `${rendered.slice(0, MAX_ERROR_ARGV_CHARS)}…`
    : rendered;
}

/**
 * True when `execFileSync` failed because stdout exceeded its maxBuffer.
 */
function isBufferOverflowError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  return code === 'ENOBUFS' || code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
}

/**
 * Parses the payload of a paginated `gh api` call.
 *
 * `gh api --paginate` returns every page of a REST list endpoint. Depending on
 * the `gh` version the pages arrive either merged into a single JSON array or
 * as consecutive JSON arrays, so both shapes are accepted and merged.
 */
export function parsePaginatedJsonArray(raw: string): unknown[] {
  const text = (raw || '').trim();
  if (!text) return [];

  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    // Fall through: the payload is a sequence of JSON arrays.
  }

  const merged: unknown[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '[') {
      if (depth === 0) start = i;
      depth++;
      continue;
    }
    if (ch === ']') {
      depth--;
      if (depth === 0 && start >= 0) {
        try {
          const page = JSON.parse(text.slice(start, i + 1));
          if (Array.isArray(page)) merged.push(...page);
        } catch {
          // A page that is not valid JSON contributes nothing.
        }
        start = -1;
      }
    }
  }

  return merged;
}

/**
 * Builds the server-side `--jq` filter for the migration marker lookup.
 *
 * Only non-PR entries whose body is exactly the marker or starts with the
 * marker followed by a newline are selected, and only `{number, body}` travels
 * back over the wire. `JSON.stringify` produces a valid jq string literal, so
 * arbitrary marker text cannot break out of the program.
 */
export function buildIssueMarkerJqFilter(marker: string): string {
  const exact = JSON.stringify(marker);
  const withNewline = JSON.stringify(`${marker}\n`);
  return (
    `[.[] | select(.pull_request == null) ` +
    `| select(((.body // "") == ${exact}) or ((.body // "") | startswith(${withNewline}))) ` +
    `| {number, body}]`
  );
}

export class CliGitHubGateway implements VcsPlatformGateway {
  public readonly platform = 'github' as const;

  /**
   * Executes a `gh` command prefixed with `env GITHUB_TOKEN=''`.
   */
  public runGh(commandArgs: string, options: { cwd?: string } = {}): string {
    const cwd = options.cwd || process.cwd();
    const cmd = `env GITHUB_TOKEN='' gh ${commandArgs}`;

    try {
      return execSync(cmd, {
        cwd,
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          GITHUB_TOKEN: ''
        }
      }).trim();
    } catch (err: unknown) {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const errorMessage = err instanceof Error ? err.message : String(err);
      throw new GitHubContextError(`runGh: ${commandArgs}`, { commandArgs, cwd }, err);
    }
  }

  /**
   * Executes `gh` with an argv array (no shell involved), so arguments are passed verbatim.
   */
  public runGhArgs(args: readonly string[], options: { cwd?: string } = {}): string {
    const cwd = options.cwd || process.cwd();
    try {
      return execFileSync('gh', [...args], {
        cwd,
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
        maxBuffer: GH_API_MAX_BUFFER_BYTES,
        env: { ...process.env, GITHUB_TOKEN: '' }
      }).trim();
    } catch (err: unknown) {
      if (isBufferOverflowError(err)) {
        throw new GitHubContextError(
          `runGhArgs: ${formatArgvForError(args)} (gh output exceeded the ${GH_API_MAX_BUFFER_BYTES}-byte buffer)`,
          { cwd, maxBufferBytes: GH_API_MAX_BUFFER_BYTES },
          err
        );
      }
      throw new GitHubContextError(`runGhArgs: ${formatArgvForError(args)}`, { cwd }, err);
    }
  }

  public getCurrentRepo(cwd: string = process.cwd()): string | null {
    // 1. Try git remote get-url origin
    try {
      const remoteUrl = execSync('git remote get-url origin', {
        cwd,
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe']
      }).trim();

      const match = remoteUrl.match(/github\.com[:/]([^/]+)\/([^/.]+)(?:\.git)?$/);
      if (match) {
        return `${match[1]}/${match[2]}`;
      }
    } catch {
      // Remote fetch failed, fall through to package.json
    }

    // 2. Try package.json repository field
    const pkgPath = path.join(cwd, 'package.json');
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        const repoUrl =
          typeof pkg.repository === 'string'
            ? pkg.repository
            : pkg.repository && pkg.repository.url;
        if (repoUrl) {
          const match = repoUrl.match(/github\.com[:/]([^/]+)\/([^/.]+)(?:\.git)?$/);
          if (match) {
            return `${match[1]}/${match[2]}`;
          }
        }
      } catch {
        // Ignore read/parse error
      }
    }

    return null;
  }

  /**
   * Parses a `gh issue view` payload.
   *
   * The state is copied from the payload ONLY: a payload that omits it yields
   * `state === undefined`, never a fabricated `'OPEN'`/`'UNKNOWN'` (#328).
   */
  private buildIssueData(
    rawJson: string,
    issueNumber: number,
    repo: string | null
  ): GitHubIssueData {
    interface RawGhIssue {
      number?: number;
      title?: string;
      body?: string;
      state?: string;
      labels?: Array<{ name?: string } | string>;
      comments?: Array<{ author?: { login?: string }; body?: string; createdAt?: string }>;
      milestone?: { title?: string } | null;
    }

    const parsed = JSON.parse(rawJson) as RawGhIssue;
    const labels = (parsed.labels || []).map((l) => (typeof l === 'string' ? l : l.name || ''));
    const comments: GitHubComment[] = (parsed.comments || []).map((c) => ({
      author: (c.author && c.author.login) || 'unknown',
      body: c.body || '',
      createdAt: c.createdAt
    }));
    const state =
      typeof parsed.state === 'string' && parsed.state.trim().length > 0
        ? parsed.state.trim().toUpperCase()
        : undefined;

    return {
      repo: repo || 'unknown',
      number: parsed.number || issueNumber,
      title: parsed.title || '',
      body: parsed.body || '',
      state,
      labels,
      comments,
      milestone: parsed.milestone?.title ? { title: parsed.milestone.title } : undefined
    };
  }

  /**
   * LENIENT read: prompt/context building only. On failure this returns a
   * synthetic object carrying `error` and NO state — it must never authorize a
   * write (#328).
   */
  public fetchIssue(
    issueNumber: number,
    options: GitHubGatewayOptions = {}
  ): GitHubIssueData | null {
    if (!issueNumber || issueNumber <= 0) {
      return null;
    }

    const repo = options.repo || this.getCurrentRepo(options.cwd);
    const repoFlag = repo ? `--repo ${shellQuote(repo)}` : '';

    try {
      const rawJson = this.runGh(
        `issue view ${issueNumber} ${repoFlag} --json number,title,body,state,labels,milestone,comments`,
        { cwd: options.cwd }
      );

      return this.buildIssueData(rawJson, issueNumber, repo);
    } catch (err: unknown) {
      return {
        repo: repo || 'unknown',
        number: issueNumber,
        title: '',
        body: '',
        labels: [],
        comments: [],
        error: err instanceof Error ? err.message : String(err)
      };
    }
  }

  /**
   * FAIL-CLOSED read (#328, INV-1): the ONLY issue read that may authorize a
   * write to GitHub.
   *
   * It throws unless `gh issue view` succeeded AND reported exactly 'OPEN' or
   * 'CLOSED'. `sync` therefore cannot close an issue it failed to read.
   */
  public fetchIssueStrict(
    issueNumber: number,
    options: GitHubGatewayOptions = {}
  ): GitHubIssueData {
    try {
      if (!Number.isInteger(issueNumber) || issueNumber <= 0) {
        throw new Error(`invalid issue number: ${issueNumber}`);
      }

      const repo = options.repo || this.getCurrentRepo(options.cwd);
      const repoFlag = repo ? `--repo ${shellQuote(repo)}` : '';

      const rawJson = this.runGh(
        `issue view ${issueNumber} ${repoFlag} --json number,title,body,state,labels,milestone,comments`,
        { cwd: options.cwd }
      );

      const issue = this.buildIssueData(rawJson, issueNumber, repo);
      if (issue.state !== 'OPEN' && issue.state !== 'CLOSED') {
        throw new Error(
          `issue state was not measured (got ${issue.state === undefined ? 'nothing' : `'${issue.state}'`})`
        );
      }

      return issue;
    } catch (err: unknown) {
      throw new GitHubContextError(
        `fetchIssueStrict #${issueNumber}`,
        { issueNumber, cwd: options.cwd },
        err
      );
    }
  }

  public findPullRequest(options: FindPullRequestOptions): GitHubPullRequestData | null {
    const repo = options.repo || this.getCurrentRepo(options.cwd);
    const state = options.state || 'all';

    try {
      const jsonFields =
        'number,title,body,state,baseRefName,headRefName,headRefOid,url,mergedAt,labels,mergeStateStatus,mergeable';

      const args: string[] = ['pr', 'list'];
      if (repo) args.push('--repo', repo);

      if (options.headBranch) {
        args.push('--head', options.headBranch);
        args.push('--state', state);
        args.push('--json', jsonFields);
        args.push('--limit', '1');
      } else if (options.issueNumber) {
        args.push('--search', String(options.issueNumber));
        args.push('--state', state);
        args.push('--json', jsonFields);
        args.push('--limit', '10');
      } else {
        return null;
      }

      const raw = this.runGhArgs(args, { cwd: options.cwd });
      interface RawGhPr {
        number?: number;
        title?: string;
        body?: string;
        state?: string;
        baseRefName?: string;
        headRefName?: string;
        headRefOid?: string;
        url?: string;
        mergedAt?: string | null;
        labels?: Array<{ name?: string } | string>;
        mergeStateStatus?: string;
        mergeable?: string;
      }

      const parsed = JSON.parse(raw) as RawGhPr[];
      if (!parsed || parsed.length === 0) {
        return null;
      }

      let pr: RawGhPr | undefined;
      if (options.issueNumber) {
        const numStr = String(options.issueNumber);
        const branchPattern = new RegExp(
          `^(?:task|fix|feature|issue|bugfix)?[-_/]?${numStr}(?:[-_/]|$)`,
          'i'
        );

        // 1. (#226) A PR whose BODY asserts delivery of this issue is authoritative:
        // if several PRs mention the issue, this is the one that delivered it.
        pr = parsed.find((p) => prAssertsIssueDelivery(p, numStr));

        // 2. Prefer head branch matching over title matching
        if (!pr) {
          pr = parsed.find((p) => branchPattern.test(p.headRefName || ''));
        }

        // 3. Fallback to title matching if no head branch match found
        if (!pr) {
          const titlePattern = new RegExp(`(^|\\s|[\\[(])#${numStr}([\\])\\s,.:;]|$)`, 'i');
          const branchIssuePattern = /^(?:task|fix|feature|issue|bugfix)?[-_/]?(\d+)(?:[-_/]|$)/i;

          pr = parsed.find((p) => {
            const head = p.headRefName || '';
            const title = p.title || '';

            if (!titlePattern.test(title)) {
              return false;
            }

            // Reject title matches if head branch explicitly points to a different issue number
            const branchIssueMatch = head.match(branchIssuePattern);
            if (branchIssueMatch && branchIssueMatch[1] !== numStr) {
              return false;
            }

            return true;
          });
        }

        if (!pr) {
          return null;
        }
      } else {
        pr = parsed[0];
      }

      const prLabels = (pr.labels || []).map((l) => (typeof l === 'string' ? l : l.name || ''));
      const isMerged = Boolean(pr.mergedAt || (pr.state || '').toUpperCase() === 'MERGED');

      return {
        number: pr.number || 0,
        title: pr.title || '',
        body: pr.body || '',
        state: isMerged ? 'MERGED' : (pr.state || 'OPEN').toUpperCase(),
        baseRefName: pr.baseRefName || '',
        headRefName: pr.headRefName || '',
        ...(pr.headRefOid ? { headRefOid: pr.headRefOid } : {}),
        url: pr.url || '',
        merged: isMerged,
        labels: prLabels,
        mergeStateStatus: pr.mergeStateStatus,
        mergeable: pr.mergeable
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      const lower = msg.toLowerCase();
      // Distinguish critical auth, credential, and network/repo failures from simply "no pull requests found"
      if (
        lower.includes('authentication') ||
        lower.includes('bad credentials') ||
        lower.includes('could not resolve to a repository') ||
        lower.includes('permission to') ||
        (lower.includes('graphql') && !lower.includes('deprecated'))
      ) {
        throw new GitHubContextError(`GitHub CLI failure in findPullRequest: ${msg}`);
      }
      return null;
    }
  }

  /**
   * Lists the review threads of a pull request, RESOLVED ones included.
   *
   * The resolution state is NOT the cross-run memory of the inline surface: a
   * thread can be resolved without anybody having answered it (the review bot
   * auto-resolves the threads it creates). The caller reads the dismissal
   * marker off the thread's comments instead.
   */
  public listReviewThreads(
    prNumber: number,
    options: GitHubGatewayOptions = {}
  ): ReviewThread[] {
    const repo = options.repo || this.getCurrentRepo(options.cwd);
    if (!repo || !prNumber || prNumber <= 0) return [];
    const [owner, name] = repo.split('/');
    const query = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100){nodes{id isResolved comments(first:100){nodes{databaseId}}}}}}}`;
    const raw = this.runGhArgs(
      ['api', 'graphql', '-f', `query=${query}`, '-F', `owner=${owner}`, '-F', `name=${name}`, '-F', `number=${prNumber}`],
      { cwd: options.cwd }
    );
    const parsed = JSON.parse(raw);
    const nodes: Array<{ id: string; isResolved: boolean; comments?: { nodes?: Array<{ databaseId?: number }> } }> =
      parsed?.data?.repository?.pullRequest?.reviewThreads?.nodes || [];
    return nodes.map((n) => ({
      id: n.id,
      isResolved: Boolean(n.isResolved),
      commentIds: (n.comments?.nodes || [])
        .map((c) => c.databaseId)
        .filter((x): x is number => typeof x === 'number')
    }));
  }

  public listUnresolvedReviewThreads(
    prNumber: number,
    options: GitHubGatewayOptions = {}
  ): UnresolvedReviewThread[] {
    return this.listReviewThreads(prNumber, options).filter((t) => !t.isResolved);
  }

  public replyToThread(
    threadId: string,
    body: string,
    options: GitHubGatewayOptions = {}
  ): void {
    const query = `mutation($threadId:ID!,$body:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$threadId,body:$body}){comment{id}}}`;
    this.runGhArgs(
      ['api', 'graphql', '-f', `query=${query}`, '-f', `threadId=${threadId}`, '-f', `body=${body}`],
      { cwd: options.cwd }
    );
  }

  public resolveReviewThread(
    threadId: string,
    options: GitHubGatewayOptions = {}
  ): void {
    const query = `mutation($threadId:ID!){resolveReviewThread(input:{threadId:$threadId}){thread{id isResolved}}}`;
    this.runGhArgs(
      ['api', 'graphql', '-f', `query=${query}`, '-f', `threadId=${threadId}`],
      { cwd: options.cwd }
    );
  }

  public replyToConversationComment(
    prNumber: number,
    commentId: number,
    body: string,
    options: GitHubGatewayOptions = {}
  ): void {
    const repo = options.repo || this.getCurrentRepo(options.cwd);
    if (!repo || !prNumber || prNumber <= 0) return;

    // GitHub has no threaded reply for PR conversation comments: the dismissal
    // is posted as a conversation comment that references the one it answers.
    // The reference is what gives a LATER run the cross-run memory: it can
    // read the id of the comment that was already answered off the PR.
    const permalink = DISMISS_CONVERSATION_PERMALINK_TEMPLATE.replace(
      '{repo}',
      repo
    )
      .replace('{prNumber}', String(prNumber))
      .replace('{commentId}', String(commentId));
    const payload = `${body}\n\n${DISMISS_CONVERSATION_REPLY_REFERENCE.replace('{permalink}', permalink)}`;

    this.runGhArgs(
      [
        'api',
        '--method',
        'POST',
        `repos/${repo}/issues/${prNumber}/comments`,
        '-f',
        `body=${payload}`
      ],
      { cwd: options.cwd }
    );
  }

  public fetchPullRequestComments(
    prNumber: number,
    options: GitHubGatewayOptions = {}
  ): PullRequestReviewComment[] {
    if (!prNumber || prNumber <= 0) {
      return [];
    }

    const repo = options.repo || this.getCurrentRepo(options.cwd);
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const repoFlag = repo ? `--repo ${shellQuote(repo)}` : '';

    try {
      const repoPath = repo || this.getCurrentRepo(options.cwd);
      if (!repoPath) return [];

      // `--paginate` is mandatory: without it every surface is truncated at the
      // first page (30 records), so the triage silently misses most of the PR's
      // feedback — including a `CHANGES_REQUESTED` review verdict.
      const issueCommentsRaw = this.runGh(
        `api ${shellQuote(`repos/${repoPath}/issues/${prNumber}/comments`)} --paginate`,
        { cwd: options.cwd }
      );
      const reviewsRaw = this.runGh(
        `api ${shellQuote(`repos/${repoPath}/pulls/${prNumber}/reviews`)} --paginate`,
        { cwd: options.cwd }
      );
      const reviewCommentsRaw = this.runGh(
        `api ${shellQuote(`repos/${repoPath}/pulls/${prNumber}/comments`)} --paginate`,
        { cwd: options.cwd }
      );

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const parsedComments = parsePaginatedJsonArray(issueCommentsRaw) as Array<any>;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const parsedReviews = parsePaginatedJsonArray(reviewsRaw) as Array<any>;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const parsedReviewComments = parsePaginatedJsonArray(reviewCommentsRaw) as Array<any>;

      const results: PullRequestReviewComment[] = [];

      for (const c of parsedComments) {
        if (c.body && c.body.trim()) {
          const cat = classifyPrCommentSeverity(c.body);
          results.push({
            id: typeof c.id === 'number' ? c.id : undefined,
            surface: 'conversation',
            author: (c.user && c.user.login) || 'unknown',
            body: c.body,
            createdAt: c.created_at,
            category: cat.category,
            severity: cat.severity
          });
        }
      }

      for (const r of parsedReviews) {
        if (r.body && r.body.trim()) {
          const cat = classifyPrCommentSeverity(r.body, r.state);
          results.push({
            id: typeof r.id === 'number' ? r.id : undefined,
            surface: 'review',
            author: (r.user && r.user.login) || 'unknown',
            body: r.body,
            state: r.state,
            createdAt: r.submitted_at || r.created_at,
            category: cat.category,
            severity: cat.severity
          });
        }
      }

      for (const rc of parsedReviewComments) {
        if (rc.body && rc.body.trim()) {
          const parentReview = parsedReviews.find(r => r.id === rc.pull_request_review_id);
          const reviewState = parentReview ? parentReview.state : undefined;

          const cat = classifyPrCommentSeverity(rc.body, reviewState);
          results.push({
            id: rc.id,
            surface: 'inline',
            author: (rc.user && rc.user.login) || 'unknown',
            body: rc.body,
            path: rc.path,
            line: rc.line,
            state: reviewState,
            createdAt: rc.created_at,
            category: cat.category,
            severity: cat.severity
          });
        }
      }

      return results;
    } catch {
      return [];
    }
  }

  /**
   * True when `name` exists verbatim in the repository's label vocabulary
   * (issue #502). `gh label list --search` matches names AND descriptions, so
   * the comparison is exact; an empty result set prints nothing (exit 0), which
   * is "absent", not a parse error.
   */
  public labelExists(name: string, options: GitHubGatewayOptions = {}): boolean {
    const repo = options.repo || this.getCurrentRepo(options.cwd);
    const args: string[] = ['label', 'list'];
    if (repo) args.push('--repo', repo);
    args.push('--search', name);
    args.push('--json', 'name');
    args.push('--limit', '100');

    const raw = this.runGhArgs(args, { cwd: options.cwd });
    if (!raw) return false;

    let parsed: Array<{ name?: string }>;
    try {
      parsed = JSON.parse(raw) as Array<{ name?: string }>;
    } catch (err: unknown) {
      throw new GitHubContextError(`labelExists: ${name}`, { cwd: options.cwd }, err);
    }
    if (!Array.isArray(parsed)) {
      throw new GitHubContextError(
        `labelExists: ${name}`,
        { cwd: options.cwd },
        new Error('gh label list did not return a JSON array')
      );
    }
    return parsed.some((entry) => entry && entry.name === name);
  }

  /**
   * Provisions `name` (issue #502). `--force` makes the call idempotent: an
   * existing label has its colour/description refreshed instead of failing.
   */
  public createLabel(name: string, options: CreateLabelOptions = {}): void {
    const repo = options.repo || this.getCurrentRepo(options.cwd);
    const args: string[] = ['label', 'create', name];
    if (repo) args.push('--repo', repo);
    args.push('--color', options.color || DEFAULT_RELEASE_LABEL_COLOR);
    args.push('--description', options.description || `SemVer release label (${name})`);
    args.push('--force');

    this.runGhArgs(args, { cwd: options.cwd });
  }

  /**
   * Opens a pull request.
   *
   * The title, the body and the branch names are passed to `gh` as ARGV
   * elements — a PR title is free text and must never reach a shell parser.
   */
  public createPullRequest(options: CreatePullRequestOptions): GitHubPullRequestData {
    const repo = options.repo || this.getCurrentRepo(options.cwd);

    const args: string[] = ['pr', 'create'];
    if (repo) args.push('--repo', repo);
    args.push('--base', options.baseBranch);
    args.push('--head', options.headBranch);
    args.push('--title', options.title);
    args.push('--body', options.body);
    if (options.draft) args.push('--draft');
    if (options.labels && options.labels.length > 0) args.push('--label', options.labels.join(','));

    const url = this.runGhArgs(args, { cwd: options.cwd });

    // Parse PR number from created URL if available (e.g. .../pull/42)
    const match = url.match(/\/pull\/(\d+)/);
    const prNumber = match ? parseInt(match[1], 10) : 0;

    return {
      number: prNumber,
      title: options.title,
      state: 'OPEN',
      baseRefName: options.baseBranch,
      headRefName: options.headBranch,
      url,
      merged: false,
      labels: options.labels || []
    };
  }

  /**
   * Adds labels to an issue or pull request.
   *
   * Each label is passed to `gh` as its own ARGV element, so a label that
   * carries shell metacharacters is a LABEL, never a command.
   */
  public applyLabels(
    targetNumber: number,
    labels: readonly string[],
    options: GitHubGatewayOptions = {}
  ): void {
    if (!labels || labels.length === 0 || !targetNumber) return;
    const repo = options.repo || this.getCurrentRepo(options.cwd);

    const args: string[] = ['issue', 'edit', String(targetNumber)];
    if (repo) args.push('--repo', repo);
    for (const label of labels) args.push('--add-label', label);

    this.runGhArgs(args, { cwd: options.cwd });
  }

  /**
   * Posts a comment on an issue.
   *
   * The body is passed to `gh` as an ARGV element and never interpolated into a
   * shell string: a body that carries backticks, `$(…)`, `;`, `&&` or `|` must
   * reach GitHub VERBATIM, and must never be executed by a shell.
   */
  public commentOnIssue(
    issueNumber: number,
    comment: string,
    options: GitHubGatewayOptions = {}
  ): void {
    if (!issueNumber || !comment) return;
    const repo = options.repo || this.getCurrentRepo(options.cwd);

    const args: string[] = ['issue', 'comment', String(issueNumber)];
    if (repo) args.push('--repo', repo);
    args.push('--body', comment);

    this.runGhArgs(args, { cwd: options.cwd });
  }

  public closeIssue(
    issueNumber: number,
    options: GitHubGatewayOptions = {}
  ): void {
    if (!issueNumber) return;
    const repo = options.repo || this.getCurrentRepo(options.cwd);
    const repoFlag = repo ? `--repo ${shellQuote(repo)}` : '';

    this.runGh(`issue close ${issueNumber} ${repoFlag}`, { cwd: options.cwd });
  }

  /**
   * Creates an issue (issue #557).
   *
   * The title, the body, every label and the milestone travel as ARGV
   * elements: a migrated body is free text and must never reach a shell
   * parser.
   */
  public createIssue(options: CreateIssueOptions): CreatedIssue {
    const repo = options.repo || this.getCurrentRepo(options.cwd);
    if (!repo) {
      throw new GitHubContextError('createIssue: repository could not be resolved', {
        cwd: options.cwd
      });
    }

    const args: string[] = [
      'issue',
      'create',
      '--repo',
      repo,
      '--title',
      options.title,
      '--body',
      options.body
    ];
    for (const label of options.labels ?? []) {
      args.push('--label', label);
    }
    if (options.milestone) {
      args.push('--milestone', options.milestone);
    }

    const output = this.runGhArgs(args, { cwd: options.cwd });
    const match = output.match(/\/issues\/(\d+)\s*$/);
    if (!match) {
      throw new GitHubContextError('createIssue: gh did not print an issue URL', {
        cwd: options.cwd,
        output
      });
    }
    return { number: parseInt(match[1], 10), url: output.trim() };
  }

  /**
   * Locates a destination issue whose body STARTS with `marker` (issue #557).
   *
   * The marker is the idempotency key, so the match is ANCHORED to the first
   * line: `Migrated from repo#1` must never match a body for `repo#10` or
   * `repo#161`. A substring match would resume the wrong issue, copy comments
   * onto it and post the back-link to it.
   *
   * Pull requests share the issues endpoint, so entries with a
   * `pull_request` key are skipped — a PR body is never a migrated issue.
   */
  public findIssueByBodyMarker(
    marker: string,
    options: GitHubGatewayOptions = {}
  ): number | null {
    const repo = options.repo || this.getCurrentRepo(options.cwd);
    if (!repo) {
      throw new GitHubContextError('findIssueByBodyMarker: repository could not be resolved', {
        cwd: options.cwd
      });
    }

    const raw = this.runGhArgs(
      [
        'api',
        `repos/${repo}/issues?state=all&per_page=100`,
        '--paginate',
        '--jq',
        buildIssueMarkerJqFilter(marker)
      ],
      { cwd: options.cwd }
    );
    const entries = parsePaginatedJsonArray(raw) as Array<{
      number?: number;
      body?: string;
      pull_request?: unknown;
    }>;
    for (const entry of entries) {
      if (!entry || entry.pull_request) continue;
      if (
        typeof entry.number === 'number' &&
        typeof entry.body === 'string' &&
        (entry.body === marker || entry.body.startsWith(`${marker}\n`))
      ) {
        return entry.number;
      }
    }
    return null;
  }

  /**
   * Lists the repository's label names verbatim (issue #557).
   *
   * The migration filter compares EXACT names against this vocabulary, so it
   * never guesses whether a label exists.
   */
  public listLabels(options: GitHubGatewayOptions = {}): readonly string[] {
    const repo = options.repo || this.getCurrentRepo(options.cwd);
    if (!repo) {
      throw new GitHubContextError('listLabels: repository could not be resolved', {
        cwd: options.cwd
      });
    }

    const raw = this.runGhArgs(
      ['label', 'list', '--repo', repo, '--limit', '200', '--json', 'name'],
      { cwd: options.cwd }
    );
    const parsed = JSON.parse(raw) as Array<{ name?: string }>;
    if (!Array.isArray(parsed)) {
      throw new GitHubContextError('listLabels: gh label list did not return a JSON array', {
        cwd: options.cwd
      });
    }
    return parsed
      .map((entry) => (entry && typeof entry.name === 'string' ? entry.name : ''))
      .filter((name) => name.length > 0);
  }

  /** Lists the repository's milestone titles (issue #557). */
  public listMilestones(options: GitHubGatewayOptions = {}): readonly string[] {
    const repo = options.repo || this.getCurrentRepo(options.cwd);
    if (!repo) {
      throw new GitHubContextError('listMilestones: repository could not be resolved', {
        cwd: options.cwd
      });
    }

    const raw = this.runGhArgs(
      ['api', `repos/${repo}/milestones?state=all&per_page=100`, '--paginate'],
      { cwd: options.cwd }
    );
    const entries = parsePaginatedJsonArray(raw) as Array<{ title?: string }>;
    return entries
      .map((entry) => (entry && typeof entry.title === 'string' ? entry.title : ''))
      .filter((title) => title.length > 0);
  }

  /**
   * Lists an issue's comments with their author login and original date
   * (issue #557) — the attribution a copied comment records.
   */
  public listIssueComments(
    issueNumber: number,
    options: GitHubGatewayOptions = {}
  ): readonly GitHubComment[] {
    const repo = options.repo || this.getCurrentRepo(options.cwd);
    if (!repo) {
      throw new GitHubContextError('listIssueComments: repository could not be resolved', {
        cwd: options.cwd
      });
    }

    const raw = this.runGhArgs(
      ['api', `repos/${repo}/issues/${issueNumber}/comments?per_page=100`, '--paginate'],
      { cwd: options.cwd }
    );
    const entries = parsePaginatedJsonArray(raw) as Array<{
      user?: { login?: string };
      body?: string;
      created_at?: string;
    }>;
    return entries.map((entry) => ({
      author: (entry && entry.user && entry.user.login) || 'unknown',
      body: (entry && entry.body) || '',
      createdAt: entry && entry.created_at
    }));
  }

  /**
   * Reads the check statuses for a pull request (issue #575).
   */
  public fetchCheckStatus(
    prNumber: number,
    options: GitHubCheckStatusOptions = {}
  ): GitHubCheckStatus[] {
    if (!Number.isInteger(prNumber) || prNumber <= 0) {
      return [];
    }
    const args: string[] = [
      'pr',
      'checks',
      String(prNumber),
      '--json',
      'bucket,name,state,link,completedAt'
    ];
    if (options.requiredOnly === true) {
      args.push('--required');
    }
    const result = spawnSync('gh', args, {
      cwd: options.cwd,
      encoding: 'utf8',
      timeout: GH_CHECK_TIMEOUT_MS,
      env: { ...process.env, GITHUB_TOKEN: '' }
    });
    if (result.error) {
      throw new GitHubContextError(
        `fetchCheckStatus #${prNumber}`,
        { prNumber, cwd: options.cwd },
        result.error
      );
    }
    const stdout = (result.stdout || '').trim();
    if (stdout.length > 0) {
      try {
        const parsed = JSON.parse(stdout);
        if (Array.isArray(parsed)) {
          return parsed
            .filter((entry) => entry && typeof entry === 'object')
            .map((entry) => ({
              name: typeof entry.name === 'string' ? entry.name : '',
              state: typeof entry.state === 'string' ? entry.state : '',
              bucket: typeof entry.bucket === 'string' ? entry.bucket.toLowerCase() : '',
              ...(typeof entry.link === 'string' ? { link: entry.link } : {}),
              ...(typeof entry.completedAt === 'string'
                ? { completedAt: entry.completedAt }
                : {})
            }));
        }
      } catch {
        // Fall through to the named error below.
      }
    }
    const detail =
      (result.stderr || '').trim() ||
      (result.status !== null ? `gh pr checks exited ${result.status}` : 'gh pr checks failed');
    throw new GitHubContextError(
      `fetchCheckStatus #${prNumber}`,
      { prNumber, cwd: options.cwd },
      new Error(detail)
    );
  }

  /**
   * Reads the failing checks on the PR's CURRENT head SHA (issue #578).
   *
   * `gh pr view` measures the head SHA; the REST check-runs endpoint for that
   * SHA is filtered to completed checks with `failure`, `timed_out` or
   * `action_required`. Legacy commit statuses are merged best-effort. Every
   * invocation is argv-only and bounded.
   */
  public fetchFailedChecks(
    prNumber: number,
    options: GitHubGatewayOptions = {}
  ): VcsFailedCheck[] {
    if (!Number.isInteger(prNumber) || prNumber <= 0) {
      return [];
    }
    const cwd = options.cwd;
    const repo = options.repo || this.getCurrentRepo(cwd);
    if (!repo) {
      throw new GitHubContextError(
        `fetchFailedChecks #${prNumber}: repository could not be resolved`,
        { prNumber, cwd }
      );
    }

    const prResult = spawnSync(
      'gh',
      ['pr', 'view', String(prNumber), '--repo', repo, '--json', 'headRefOid'],
      {
        cwd,
        encoding: 'utf8',
        timeout: GH_CHECK_TIMEOUT_MS,
        maxBuffer: GH_API_MAX_BUFFER_BYTES,
        env: { ...process.env, GITHUB_TOKEN: '' }
      }
    );
    if (prResult.error) {
      throw new GitHubContextError(
        `fetchFailedChecks #${prNumber} head lookup`,
        { prNumber, cwd },
        prResult.error
      );
    }
    const prStdout = typeof prResult.stdout === 'string' ? prResult.stdout.trim() : '';
    let headSha = '';
    try {
      const parsedPr = JSON.parse(prStdout) as { headRefOid?: unknown };
      if (parsedPr && typeof parsedPr.headRefOid === 'string') {
        headSha = parsedPr.headRefOid.trim();
      }
    } catch {
      // Fall through to the named context error below.
    }
    if (!headSha) {
      throw new GitHubContextError(
        `fetchFailedChecks #${prNumber}: headRefOid missing or unparseable`,
        { prNumber, cwd, status: prResult.status }
      );
    }

    const runsResult = spawnSync(
      'gh',
      ['api', `repos/${repo}/commits/${headSha}/check-runs?per_page=100`],
      {
        cwd,
        encoding: 'utf8',
        timeout: GH_CHECK_TIMEOUT_MS,
        maxBuffer: GH_API_MAX_BUFFER_BYTES,
        env: { ...process.env, GITHUB_TOKEN: '' }
      }
    );
    if (runsResult.error) {
      throw new GitHubContextError(
        `fetchFailedChecks #${prNumber} check-runs`,
        { prNumber, cwd, headSha },
        runsResult.error
      );
    }
    const runsStdout = typeof runsResult.stdout === 'string' ? runsResult.stdout.trim() : '';
    let rawRuns: unknown[];
    try {
      const parsed = JSON.parse(runsStdout) as { check_runs?: unknown };
      if (!parsed || !Array.isArray(parsed.check_runs)) {
        throw new Error('gh api check-runs did not return a check_runs array');
      }
      rawRuns = parsed.check_runs;
    } catch (err: unknown) {
      throw new GitHubContextError(
        `fetchFailedChecks #${prNumber} check-runs parse`,
        { prNumber, cwd, headSha },
        err
      );
    }

    const checks: VcsFailedCheck[] = [];
    for (const raw of rawRuns) {
      if (!raw || typeof raw !== 'object') continue;
      const run = raw as Record<string, unknown>;
      const status = typeof run.status === 'string' ? run.status.trim().toLowerCase() : '';
      const conclusion =
        typeof run.conclusion === 'string' ? run.conclusion.trim().toLowerCase() : '';
      if (!isFailingCiConclusion(status, conclusion)) continue;

      const detailsUrl =
        typeof run.details_url === 'string' && run.details_url.trim().length > 0
          ? run.details_url.trim()
          : null;
      const htmlUrl =
        typeof run.html_url === 'string' && run.html_url.trim().length > 0
          ? run.html_url.trim()
          : null;
      const url = detailsUrl ?? htmlUrl;
      const name =
        typeof run.name === 'string' && run.name.trim().length > 0
          ? run.name.trim()
          : '(unnamed)';
      const checkRunId =
        typeof run.id === 'number' && Number.isFinite(run.id) ? run.id : undefined;
      const id =
        checkRunId !== undefined
          ? String(checkRunId)
          : name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') ||
            'check';
      checks.push({
        id,
        ...(checkRunId !== undefined ? { checkRunId } : {}),
        runId: deriveRunIdFromUrl(url),
        name,
        url,
        status: 'completed',
        conclusion,
        headSha
      });
    }

    // Best-effort legacy commit statuses: a failure here never drops check-runs.
    try {
      const statusResult = spawnSync(
        'gh',
        ['api', `repos/${repo}/commits/${headSha}/status`],
        {
          cwd,
          encoding: 'utf8',
          timeout: GH_CHECK_TIMEOUT_MS,
          maxBuffer: GH_API_MAX_BUFFER_BYTES,
          env: { ...process.env, GITHUB_TOKEN: '' }
        }
      );
      if (!statusResult.error) {
        const statusStdout =
          typeof statusResult.stdout === 'string' ? statusResult.stdout.trim() : '';
        if (statusStdout.length > 0) {
          const parsed = JSON.parse(statusStdout) as { statuses?: unknown };
          const statuses = Array.isArray(parsed?.statuses) ? parsed.statuses : [];
          const seen = new Set(checks.map((check) => check.id));
          for (const raw of statuses) {
            if (!raw || typeof raw !== 'object') continue;
            const entry = raw as Record<string, unknown>;
            const state =
              typeof entry.state === 'string' ? entry.state.trim().toLowerCase() : '';
            if (state !== 'failure' && state !== 'error') continue;
            const context =
              typeof entry.context === 'string' && entry.context.trim().length > 0
                ? entry.context.trim()
                : '(unnamed)';
            const slug =
              context
                .toLowerCase()
                .replace(/[^a-z0-9]+/g, '-')
                .replace(/^-+|-+$/g, '') || 'status';
            const id = `status-${slug}`;
            if (seen.has(id)) continue;
            seen.add(id);
            const url =
              typeof entry.target_url === 'string' && entry.target_url.trim().length > 0
                ? entry.target_url.trim()
                : null;
            checks.push({
              id,
              runId: deriveRunIdFromUrl(url),
              name: context,
              url,
              status: 'completed',
              conclusion: 'failure',
              headSha
            });
          }
        }
      }
    } catch {
      // Legacy commit statuses are best-effort only.
    }

    return checks;
  }

  /**
   * Fetches a bounded failed Actions log for one check (issue #578).
   *
   * The workflow run id comes from `check.runId` or the check URL. Output is
   * capped at `DEFAULT_CI_LOG_MAX_BYTES` characters.
   */
  public fetchCheckLog(
    check: VcsFailedCheck,
    options: GitHubGatewayOptions = {}
  ): VcsCheckLog | null {
    let runId: string | null =
      typeof check.runId === 'number' && Number.isFinite(check.runId) && check.runId > 0
        ? String(check.runId)
        : null;
    if (!runId) {
      const derived = deriveRunIdFromUrl(check.url);
      if (derived !== null) runId = String(derived);
    }
    if (!runId) return null;

    const result = spawnSync('gh', ['run', 'view', runId, '--log-failed'], {
      cwd: options.cwd,
      encoding: 'utf8',
      timeout: GH_LOG_TIMEOUT_MS,
      maxBuffer: GH_LOG_MAX_BUFFER_BYTES,
      env: { ...process.env, GITHUB_TOKEN: '' }
    });
    if (result.error) {
      throw new GitHubContextError(
        `fetchCheckLog run ${runId}`,
        { checkId: check.id, cwd: options.cwd },
        result.error
      );
    }
    const raw = typeof result.stdout === 'string' ? result.stdout : '';
    if (raw.trim().length === 0) {
      return null;
    }
    const truncated = raw.length > DEFAULT_CI_LOG_MAX_BYTES;
    const capped = truncate(raw, { max: DEFAULT_CI_LOG_MAX_BYTES, trim: false });
    const log =
      capped.length > DEFAULT_CI_LOG_MAX_BYTES
        ? capped.slice(0, DEFAULT_CI_LOG_MAX_BYTES)
        : capped;
    return {
      log,
      truncated,
      bytes: Buffer.byteLength(log, 'utf8')
    };
  }

  /** Lists milestone summaries (number + title) for phase orchestration (issue #593). */
  public listMilestoneSummaries(
    options: GitHubGatewayOptions = {}
  ): readonly GitHubMilestoneSummary[] {
    const repo = options.repo || this.getCurrentRepo(options.cwd);
    if (!repo) {
      throw new GitHubContextError('listMilestoneSummaries: repository could not be resolved', {
        cwd: options.cwd
      });
    }
    const raw = this.runGhArgs(
      ['api', `repos/${repo}/milestones?state=all&per_page=100`, '--paginate'],
      { cwd: options.cwd }
    );
    const entries = parsePaginatedJsonArray(raw) as Array<{ number?: number; title?: string }>;
    return entries
      .filter(
        (entry) =>
          entry &&
          typeof entry.number === 'number' &&
          typeof entry.title === 'string' &&
          entry.title.length > 0
      )
      .map((entry) => ({ number: entry.number as number, title: entry.title as string }));
  }

  /** Lists every issue in a milestone (issue #593). */
  public listMilestoneIssues(
    milestoneTitle: string,
    options: GitHubGatewayOptions = {}
  ): readonly GitHubIssueData[] {
    const repo = options.repo || this.getCurrentRepo(options.cwd);
    if (!repo) {
      throw new GitHubContextError('listMilestoneIssues: repository could not be resolved', {
        cwd: options.cwd
      });
    }
    const raw = this.runGhArgs(
      [
        'issue',
        'list',
        '--repo',
        repo,
        '--milestone',
        milestoneTitle,
        '--state',
        'all',
        '--limit',
        '1000',
        '--json',
        'number,title,body,state,labels,milestone,comments'
      ],
      { cwd: options.cwd }
    );
    const parsed = JSON.parse(raw) as Array<{
      number?: number;
      title?: string;
      body?: string;
      state?: string;
      labels?: Array<{ name?: string } | string>;
      milestone?: { title?: string } | null;
      comments?: Array<{ author?: { login?: string }; body?: string; createdAt?: string }>;
    }>;
    if (!Array.isArray(parsed)) {
      throw new GitHubContextError('listMilestoneIssues: gh issue list did not return a JSON array', {
        cwd: options.cwd
      });
    }
    return parsed.map((entry) => ({
      repo,
      number: typeof entry.number === 'number' ? entry.number : 0,
      title: entry.title || '',
      body: entry.body || '',
      ...(typeof entry.state === 'string' && entry.state.trim().length > 0
        ? { state: entry.state.trim().toUpperCase() }
        : {}),
      labels: (entry.labels || [])
        .map((label) => (typeof label === 'string' ? label : label.name || ''))
        .filter((label) => label.length > 0),
      comments: (entry.comments || []).map((comment) => ({
        author: (comment.author && comment.author.login) || 'unknown',
        body: comment.body || '',
        createdAt: comment.createdAt
      })),
      ...(entry.milestone?.title ? { milestone: { title: entry.milestone.title } } : {})
    }));
  }

  private mapRawPullRequest(pr: {
    number?: number;
    title?: string;
    body?: string;
    state?: string;
    baseRefName?: string;
    headRefName?: string;
    headRefOid?: string;
    url?: string;
    mergedAt?: string | null;
    labels?: Array<{ name?: string } | string>;
    mergeStateStatus?: string;
    mergeable?: string;
    mergeCommit?: { oid?: string } | null;
  }): GitHubPullRequestData {
    const labels = (pr.labels || []).map((l) => (typeof l === 'string' ? l : l.name || ''));
    const isMerged = Boolean(pr.mergedAt || (pr.state || '').toUpperCase() === 'MERGED');
    const mergeCommitSha =
      pr.mergeCommit && typeof pr.mergeCommit.oid === 'string' && pr.mergeCommit.oid.trim().length > 0
        ? pr.mergeCommit.oid.trim()
        : undefined;
    return {
      number: pr.number || 0,
      title: pr.title || '',
      body: pr.body || '',
      state: isMerged ? 'MERGED' : (pr.state || 'OPEN').toUpperCase(),
      baseRefName: pr.baseRefName || '',
      headRefName: pr.headRefName || '',
      ...(pr.headRefOid ? { headRefOid: pr.headRefOid } : {}),
      url: pr.url || '',
      merged: isMerged,
      labels,
      ...(pr.mergeStateStatus ? { mergeStateStatus: pr.mergeStateStatus } : {}),
      ...(pr.mergeable ? { mergeable: pr.mergeable } : {}),
      ...(mergeCommitSha ? { mergeCommitSha } : {})
    };
  }

  /** Lists PR candidates, preserving ambiguity for the caller to refuse (issue #593). */
  public listPullRequests(
    options: ListPullRequestsOptions
  ): readonly GitHubPullRequestData[] {
    const repo = options.repo || this.getCurrentRepo(options.cwd);
    if (!repo) {
      throw new GitHubContextError('listPullRequests: repository could not be resolved', {
        cwd: options.cwd
      });
    }
    const args: string[] = [
      'pr',
      'list',
      '--repo',
      repo,
      '--state',
      options.state || 'all',
      '--limit',
      '100',
      '--json',
      'number,title,body,state,baseRefName,headRefName,headRefOid,url,mergedAt,labels,mergeStateStatus,mergeable,mergeCommit'
    ];
    if (options.headBranch) args.push('--head', options.headBranch);
    const raw = this.runGhArgs(args, { cwd: options.cwd });
    const parsed = JSON.parse(raw) as Array<Parameters<CliGitHubGateway['mapRawPullRequest']>[0]>;
    if (!Array.isArray(parsed)) {
      throw new GitHubContextError('listPullRequests: gh pr list did not return a JSON array', {
        cwd: options.cwd
      });
    }
    const mapped = parsed.map((pr) => this.mapRawPullRequest(pr));
    return options.baseBranch
      ? mapped.filter((pr) => pr.baseRefName === options.baseBranch)
      : mapped;
  }

  /** Fetches one PR by number including its merge commit SHA (issue #593). */
  public fetchPullRequestByNumber(
    prNumber: number,
    options: GitHubGatewayOptions = {}
  ): GitHubPullRequestData | null {
    if (!Number.isInteger(prNumber) || prNumber <= 0) return null;
    const repo = options.repo || this.getCurrentRepo(options.cwd);
    if (!repo) {
      throw new GitHubContextError('fetchPullRequestByNumber: repository could not be resolved', {
        cwd: options.cwd
      });
    }
    const raw = this.runGhArgs(
      [
        'pr',
        'view',
        String(prNumber),
        '--repo',
        repo,
        '--json',
        'number,title,body,state,baseRefName,headRefName,headRefOid,url,mergedAt,labels,mergeStateStatus,mergeable,mergeCommit'
      ],
      { cwd: options.cwd }
    );
    const parsed = JSON.parse(raw) as Parameters<CliGitHubGateway['mapRawPullRequest']>[0] | null;
    if (!parsed) return null;
    return this.mapRawPullRequest(parsed);
  }

  /** Merges a PR at the expected head SHA with the configured method (issue #593). */
  public mergePullRequest(options: MergePullRequestOptions): MergePullRequestResult {
    if (!options || !Number.isInteger(options.prNumber) || options.prNumber <= 0) {
      throw new GitHubContextError('mergePullRequest: invalid prNumber', { options });
    }
    if (!['merge', 'squash', 'rebase'].includes(options.method)) {
      throw new GitHubContextError('mergePullRequest: invalid merge method', { options });
    }
    if (typeof options.expectedHeadOid !== 'string' || options.expectedHeadOid.trim().length === 0) {
      throw new GitHubContextError('mergePullRequest: expectedHeadOid is required', { options });
    }
    const repo = options.repo || this.getCurrentRepo(options.cwd);
    if (!repo) {
      throw new GitHubContextError('mergePullRequest: repository could not be resolved', {
        cwd: options.cwd
      });
    }
    const methodFlag =
      options.method === 'squash' ? '--squash' : options.method === 'rebase' ? '--rebase' : '--merge';
    this.runGhArgs(
      [
        'pr',
        'merge',
        String(options.prNumber),
        '--repo',
        repo,
        methodFlag,
        '--match-head-commit',
        options.expectedHeadOid
      ],
      { cwd: options.cwd }
    );
    const pullRequest = this.fetchPullRequestByNumber(options.prNumber, { cwd: options.cwd, repo });
    if (!pullRequest) {
      throw new GitHubContextError('mergePullRequest: merged PR could not be re-read', {
        prNumber: options.prNumber
      });
    }
    const mergeCommitSha =
      pullRequest.mergeCommitSha && pullRequest.mergeCommitSha.length > 0
        ? pullRequest.mergeCommitSha
        : null;
    if (!mergeCommitSha) {
      throw new GitHubContextError('mergePullRequest: merge commit SHA was not reported by gh', {
        prNumber: options.prNumber
      });
    }
    if (pullRequest.state !== 'MERGED') {
      throw new GitHubContextError(
        `mergePullRequest: PR #${options.prNumber} reported state '${pullRequest.state}' after merge`,
        { prNumber: options.prNumber }
      );
    }
    return { merged: true, mergeCommitSha, pullRequest };
  }

  public static formatIssueForPrompt(issueData: GitHubIssueData | null): string {
    return formatIssueForPrompt(issueData);
  }
}
