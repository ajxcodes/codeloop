/**
 * codeloop - ONE canonical GitHubGateway double (issue #544 / AC2)
 *
 * Retires `GitHubGatewayDouble` / `GitHubGatewayDouble`. Recording is always on:
 * every port method records into `calls[method]`, and the returned values are
 * configurable per suite via `options.*` (stub maps instead of closure
 * families). Lenient methods return the configured values or defaults;
 * `fetchIssueStrict` mirrors the fail-closed contract (throws
 * GitHubContextError when no issue is configured).
 *
 * Issue #557 extends it into a small STATEFUL double that can carry a whole
 * cross-repo migration lifecycle in ONE instance: created issues, copied
 * comments, closed sources and destination lookups all persist across calls,
 * so a resume can be exercised against the same object.
 */

import type {
  VcsPlatformGateway,
  VcsGatewayOptions,
  VcsComment,
  CreateIssueOptions,
  CreatedIssue
} from '../../../src/ports';

interface CreatedIssueRecord {
  number: number;
  url: string;
  title: string;
  body: string;
  labels: string[];
  milestone: string | null;
}

interface FakeVcsGatewayOptions {
  /** `getCurrentRepo()` body. Default 'ajxcodes/agyloop'. */
  currentRepo?: string | null;
  /** `fetchIssue()`/`fetchIssueStrict()` body. Default a minimal OPEN issue. */
  issue?: Record<string, unknown> | null;
  strictIssue?: Record<string, unknown>;
  /** `gh issue view` fails even with a configured issue (fail-closed fixtures). */
  strictFails?: Error | boolean;
  /** Per-issue source data for the migration suites (issue #557). */
  issuesByNumber?: Record<number, Record<string, unknown>>;
  /** Issue numbers whose `fetchIssueStrict` throws (issue #557). */
  strictFailsFor?: number[];
  /** head branch/issue -> PR data map for findPullRequest. */
  pullRequests?: Record<string, Record<string, unknown>> | null;
  createdPullRequest?: Record<string, unknown>;
  labels?: string[];
  /** Destination label vocabulary for `migrate-issue` (issue #557). */
  destinationLabels?: string[];
  /** Destination milestone titles for `migrate-issue` (issue #557). */
  destinationMilestones?: string[];
  labelExistsMap?: Record<string, boolean>;
  comments?(): Record<string, unknown>[];
  reviewComments?: Record<string, unknown>[];
  reviewThreads?: Record<string, unknown>[];
  /** Post-failure mode: every write THROWS (write-guard fixtures). */
  throwsOnWrite?: Error;
  /** Per-PR check statuses for `fetchCheckStatus` (issue #575). */
  checkStatuses?: Record<number, Array<Record<string, unknown>>>;
  /** When set, `fetchCheckStatus` throws this error (issue #575). */
  checkStatusError?: Error;
  /** Per-PR failed checks for `fetchFailedChecks` (issue #578). */
  failedChecks?: Record<number, Array<Record<string, unknown>>>;
  /** When set, `fetchFailedChecks` throws this error (issue #578). */
  failedCheckError?: Error;
  /** Per-check-id failed logs for `fetchCheckLog` (issue #578). */
  checkLogs?: Record<string, string>;
  /** When set, `fetchCheckLog` throws this error (issue #578). */
  checkLogError?: Error;
  /** Omit BOTH CI methods, like `tea`/Gitea (issue #578). */
  missingCiSupport?: boolean;
  /** Phase orchestration state (issue #593). */
  milestoneSummaries?: Array<{ number: number; title: string }>;
  listMilestoneIssuesMap?: Record<string, Array<Record<string, unknown>>>;
  pullRequestList?: Array<Record<string, unknown>>;
  pullRequestsByNumber?: Record<number, Record<string, unknown>>;
  mergeError?: Error;
  mergeCommitSha?: string;
  missingPhaseCapability?:
    | 'listPullRequests'
    | 'fetchPullRequestByNumber'
    | 'mergePullRequest'
    | 'fetchCheckStatus'
    | 'fetchFailedChecks'
    | 'fetchCheckLog'
    | 'listMilestoneSummaries'
    | 'listMilestoneIssues';
  /** `migrate-issue` destination issues found by marker (issue #557). */
  destinationIssues?: Array<{ number: number; body: string }>;
  /** Per-issue comments used as a fallback source (issue #557). */
  issueComments?: Record<string, VcsComment[]>;
  /** Number assigned to the first created issue. Default 101. */
  createdIssueNumber?: number;
  /** URL of a created issue; computed from the repo when omitted. */
  createdIssueUrl?: string;
  /** The capability the double must NOT provide (issue #557). */
  missingCapability?:
    | 'createIssue'
    | 'findIssueByBodyMarker'
    | 'listLabels'
    | 'listMilestones'
    | 'listIssueComments';
  /**
   * Throw on the Nth call of a write method, then behave normally — the
   * partial-migration fixture (issue #557).
   */
  writeFailures?: Partial<Record<'createIssue' | 'commentOnIssue' | 'closeIssue', number>>;
}

const { GitHubContextError } = require('../../../dist/domain');

class FakeGitHubGateway implements VcsPlatformGateway {
  public calls: Record<string, unknown[]> = {
    getCurrentRepo: [],
    fetchIssue: [],
    fetchIssueStrict: [],
    findPullRequest: [],
    createPullRequest: [],
    applyLabels: [],
    labelExists: [],
    createLabel: [],
    commentOnIssue: [],
    closeIssue: [],
    fetchPullRequestComments: [],
    listReviewThreads: [],
    createIssue: [],
    findIssueByBodyMarker: [],
    listLabels: [],
    listMilestones: [],
    listIssueComments: [],
    fetchCheckStatus: [],
    fetchFailedChecks: [],
    fetchCheckLog: [],
    listMilestoneSummaries: [],
    listMilestoneIssues: [],
    listPullRequests: [],
    fetchPullRequestByNumber: [],
    mergePullRequest: []
  };

  public currentRepo: string | null;
  public issueData: Record<string, unknown> | null;
  public strictIssueData: Record<string, unknown> | undefined;
  public strictFails: Error | boolean;
  public issuesByNumber: Record<number, Record<string, unknown>>;
  public strictFailsFor: number[];
  public pullRequests: Record<string, Record<string, unknown>> | null;
  public createdPullRequest: Record<string, unknown> | undefined;
  public appliedLabels: Array<{ number: unknown; labels: string[] }> = [];
  public labelExistsMap: Record<string, boolean>;
  public postedComments: Array<{ number: unknown; comment: string }> = [];
  public closedIssues: unknown[] = [];
  public createdLabels: string[] = [];
  public reviewComments: Record<string, unknown>[];
  public reviewThreads: Record<string, unknown>[];
  public throwsOnWrite: Error | undefined;
  public checkStatuses: Record<number, Array<Record<string, unknown>>>;
  public checkStatusError: Error | undefined;
  public failedChecks: Record<number, Array<Record<string, unknown>>>;
  public failedCheckError: Error | undefined;
  public checkLogs: Record<string, string>;
  public checkLogError: Error | undefined;
  public milestoneSummaries: Array<{ number: number; title: string }>;
  public listMilestoneIssuesMap: Record<string, Array<Record<string, unknown>>>;
  public pullRequestList: Array<Record<string, unknown>>;
  public pullRequestsByNumber: Record<number, Record<string, unknown>>;
  public mergedCalls: Array<Record<string, unknown>> = [];
  private readonly mergeError: Error | undefined;
  private readonly mergeCommitSha: string;

  /** Destination label vocabulary (issue #557). */
  public labels: string[] = [];
  /** Destination milestone titles (issue #557). */
  public milestones: string[] = [];
  /** Destination issues found by body marker (issue #557). */
  public destinationIssues: Array<{ number: number; body: string }> = [];
  /** Fallback per-issue comments, keyed by issue number (issue #557). */
  public issueComments: Record<string, VcsComment[]> = {};
  /** The next number a created issue receives (issue #557). */
  public createdIssueNumber: number;
  /** The URL a created issue reports; computed when omitted (issue #557). */
  public createdIssueUrl: string | undefined;
  /** Every issue created in this lifecycle, in order (issue #557). */
  public createdIssues: CreatedIssueRecord[] = [];
  /** A capability the double deliberately lacks (issue #557). */
  public missingCapability: string | undefined;

  private readonly writeFailures: Partial<
    Record<'createIssue' | 'commentOnIssue' | 'closeIssue', number>
  >;
  private readonly writeAttempts: Record<string, number> = {};
  private readonly commentsByRepo: Record<string, VcsComment[]> = {};
  private readonly issueStates: Record<string, string> = {};

  constructor(options: FakeVcsGatewayOptions = {}) {
    this.currentRepo = options.currentRepo === undefined ? 'ajxcodes/agyloop' : options.currentRepo;
    this.issueData =
      options.issue === undefined
        ? ({ repo: 'ajxcodes/agyloop', number: 999, title: 'test issue', body: 'body', state: 'OPEN' } as Record<string, unknown>)
        : options.issue;
    this.strictIssueData = options.strictIssue;
    this.strictFails = options.strictFails ?? false;
    this.issuesByNumber = options.issuesByNumber ?? {};
    this.strictFailsFor = options.strictFailsFor ?? [];
    this.pullRequests = options.pullRequests ?? null;
    this.createdPullRequest = options.createdPullRequest;
    this.appliedLabels = [];
    this.labelExistsMap = options.labelExistsMap ?? {};
    this.postedComments = [];
    this.closedIssues = [];
    this.createdLabels = [];
    this.reviewComments = options.reviewComments ?? [];
    this.reviewThreads = options.reviewThreads ?? [];
    this.throwsOnWrite = options.throwsOnWrite;
    this.checkStatuses = options.checkStatuses ?? {};
    this.checkStatusError = options.checkStatusError;
    this.failedChecks = options.failedChecks ?? {};
    this.failedCheckError = options.failedCheckError;
    this.checkLogs = options.checkLogs ?? {};
    this.checkLogError = options.checkLogError;
    this.milestoneSummaries = options.milestoneSummaries ?? [];
    this.listMilestoneIssuesMap = options.listMilestoneIssuesMap ?? {};
    this.pullRequestList = options.pullRequestList ?? [];
    this.pullRequestsByNumber = options.pullRequestsByNumber ?? {};
    this.mergeError = options.mergeError;
    this.mergeCommitSha = options.mergeCommitSha ?? 'merge-sha-593';

    this.labels = options.destinationLabels ?? options.labels ?? [];
    this.milestones = options.destinationMilestones ?? [];
    this.destinationIssues = options.destinationIssues ?? [];
    this.issueComments = options.issueComments ?? {};
    this.createdIssueNumber = options.createdIssueNumber ?? 101;
    this.createdIssueUrl = options.createdIssueUrl;
    this.missingCapability = options.missingCapability;
    this.writeFailures = options.writeFailures ?? {};

    if (this.missingCapability) {
      (this as unknown as Record<string, unknown>)[this.missingCapability] = undefined;
    }
    if (options.missingPhaseCapability) {
      (this as unknown as Record<string, unknown>)[options.missingPhaseCapability] = undefined;
    }
    if (options.missingCiSupport) {
      (this as unknown as Record<string, unknown>).fetchFailedChecks = undefined;
      (this as unknown as Record<string, unknown>).fetchCheckLog = undefined;
    }
  }

  private repoIssueKey(repo: string | undefined, issueNumber: number): string {
    return `${repo ?? this.currentRepo ?? ''}:${issueNumber}`;
  }

  private maybeFailWrite(name: 'createIssue' | 'commentOnIssue' | 'closeIssue'): void {
    const attempts = (this.writeAttempts[name] ?? 0) + 1;
    this.writeAttempts[name] = attempts;
    if (this.writeFailures[name] === attempts) {
      throw new Error(`${name} failed (simulated failure ${attempts})`);
    }
  }

  public async getCurrentRepo(): Promise<string | null> {
    this.calls.getCurrentRepo.push([]);
    return this.currentRepo;
  }

  public async fetchIssue(issueNumber: number): Promise<any> {
    this.calls.fetchIssue.push([issueNumber]);
    if (this.issueData === null) return null;
    return { ...this.issueData, number: issueNumber } as never;
  }

  public async fetchIssueStrict(issueNumber: number, options?: VcsGatewayOptions): Promise<never> {
    this.calls.fetchIssueStrict.push([issueNumber, options]);
    if (this.strictFails || this.strictFailsFor.includes(issueNumber)) {
      const error = this.strictFails instanceof Error ? this.strictFails : new Error('gh issue view failed');
      throw error;
    }
    const configured = this.issuesByNumber[issueNumber];
    const source = configured ?? this.strictIssueData ?? this.issueData;
    if (!source) {
      throw new GitHubContextError('no recognisable OPEN/CLOSED state');
    }
    const state =
      this.issueStates[this.repoIssueKey(options && options.repo, issueNumber)] ?? source.state;
    if (state !== 'OPEN' && state !== 'CLOSED') {
      throw new GitHubContextError('no recognisable OPEN/CLOSED state');
    }
    return { ...source, state, number: issueNumber } as never;
  }

  public async findPullRequest(options: never): Promise<any> {
    this.calls.findPullRequest.push([options]);
    if (!this.pullRequests) return null;
    const byIssue = String((options as Record<string, unknown>).issueNumber ?? '');
    const byHead = String((options as Record<string, unknown>).headBranch ?? '');
    return (this.pullRequests[byIssue] ?? this.pullRequests[byHead] ?? null) as never;
  }

  public async createPullRequest(options: never): Promise<any> {
    this.calls.createPullRequest.push([options]);
    if (this.throwsOnWrite) throw this.throwsOnWrite;
    const opt = options as Record<string, unknown>;
    const pr = this.createdPullRequest ?? {
      number: 101,
      url: 'https://github.com/ajxcodes/agyloop/pull/101',
      state: 'OPEN',
      title: opt.title ?? '',
      headBranch: opt.headBranch ?? '',
      baseBranch: opt.baseBranch ?? ''
    };
    return pr as never;
  }

  public async applyLabels(targetNumber: number, labels: readonly string[], _options?: never): Promise<void> {
    this.calls.applyLabels.push([targetNumber, labels]);
    if (this.throwsOnWrite) throw this.throwsOnWrite;
    this.appliedLabels.push({ number: targetNumber, labels: [...labels] });
  }

  public async labelExists(name: string, _options?: never): Promise<boolean> {
    this.calls.labelExists.push([name]);
    if (this.throwsOnWrite) throw this.throwsOnWrite;
    return this.labelExistsMap[name] ?? true;
  }

  public async createLabel(name: string, _options?: never): Promise<void> {
    this.calls.createLabel.push([name]);
    if (this.throwsOnWrite) throw this.throwsOnWrite;
    this.createdLabels.push(name);
  }

  public async commentOnIssue(issueNumber: number, comment: string, options?: VcsGatewayOptions): Promise<void> {
    this.calls.commentOnIssue.push([issueNumber, comment, options]);
    if (this.throwsOnWrite) throw this.throwsOnWrite;
    this.maybeFailWrite('commentOnIssue');
    this.postedComments.push({ number: issueNumber, comment });
    const key = this.repoIssueKey(options && options.repo, issueNumber);
    const list = this.commentsByRepo[key] ?? (this.commentsByRepo[key] = []);
    list.push({ author: 'codeloop', body: comment, createdAt: '2026-12-01T00:00:00Z' });
  }

  public async closeIssue(issueNumber: number, options?: VcsGatewayOptions): Promise<void> {
    this.calls.closeIssue.push([issueNumber, options]);
    if (this.throwsOnWrite) throw this.throwsOnWrite;
    this.maybeFailWrite('closeIssue');
    this.closedIssues.push(issueNumber);
    this.issueStates[this.repoIssueKey(options && options.repo, issueNumber)] = 'CLOSED';
    const configured = this.issuesByNumber[issueNumber];
    if (configured) configured.state = 'CLOSED';
  }

  public async fetchCheckStatus(prNumber: number, options?: any): Promise<any[]> {
    this.calls.fetchCheckStatus.push([prNumber, options]);
    if (this.checkStatusError) throw this.checkStatusError;
    return [...(this.checkStatuses[prNumber] ?? [])];
  }

  public async fetchFailedChecks(prNumber: number, options?: any): Promise<any[]> {
    this.calls.fetchFailedChecks.push([prNumber, options]);
    if (this.failedCheckError) throw this.failedCheckError;
    const configured = this.failedChecks[prNumber] ?? [];
    return configured.map((check) => ({ ...check }));
  }

  public async fetchCheckLog(check: any, options?: any): Promise<any> {
    this.calls.fetchCheckLog.push([check, options]);
    if (this.checkLogError) throw this.checkLogError;
    const key = String(check && check.id);
    const log = this.checkLogs[key];
    if (log === undefined || log === null) return null;
    return {
      log,
      truncated: false,
      bytes: Buffer.byteLength(log, 'utf8')
    };
  }

  public async fetchPullRequestComments(prNumber: number, _options?: never): Promise<any> {
    this.calls.fetchPullRequestComments.push([prNumber]);
    return this.reviewComments as never;
  }

  public async listReviewThreads(prNumber: number, _options?: never): Promise<any> {
    this.calls.listReviewThreads.push([prNumber]);
    return this.reviewThreads as never;
  }

  public async createIssue(options: CreateIssueOptions): Promise<CreatedIssue> {
    this.calls.createIssue.push([options]);
    if (this.throwsOnWrite) throw this.throwsOnWrite;
    this.maybeFailWrite('createIssue');
    const number = this.createdIssueNumber;
    const url =
      this.createdIssueUrl ?? `https://github.com/${options.repo ?? 'unknown'}/issues/${number}`;
    const labels = [...(options.labels ?? [])];
    const milestone = options.milestone ?? null;
    this.createdIssues.push({
      number,
      url,
      title: options.title,
      body: options.body,
      labels,
      milestone
    });
    this.destinationIssues.push({ number, body: options.body });
    const key = this.repoIssueKey(options.repo, number);
    this.commentsByRepo[key] = this.commentsByRepo[key] ?? [];
    return { number, url };
  }

  public async findIssueByBodyMarker(marker: string, options?: VcsGatewayOptions): Promise<number | null> {
    this.calls.findIssueByBodyMarker.push([marker, options]);
    for (const issue of [...this.destinationIssues, ...this.createdIssues]) {
      // Anchored to the first line, matching the real adapter (#557 review):
      // `Migrated from repo#1` must not match a body for `repo#10`/`repo#161`.
      if (
        typeof issue.body === 'string' &&
        (issue.body === marker || issue.body.startsWith(`${marker}\n`))
      ) {
        return issue.number;
      }
    }
    return null;
  }

  public async listLabels(_options?: VcsGatewayOptions): Promise<readonly string[]> {
    this.calls.listLabels.push([_options]);
    return [...this.labels];
  }

  public async listMilestones(_options?: VcsGatewayOptions): Promise<readonly string[]> {
    this.calls.listMilestones.push([_options]);
    return [...this.milestones];
  }

  public async listIssueComments(
    issueNumber: number,
    options?: VcsGatewayOptions
  ): Promise<readonly VcsComment[]> {
    this.calls.listIssueComments.push([issueNumber, options]);
    const key = this.repoIssueKey(options && options.repo, issueNumber);
    if (this.commentsByRepo[key]) return [...this.commentsByRepo[key]];
    const fallback = this.issueComments[String(issueNumber)];
    return fallback ? [...fallback] : [];
  }

  public async listMilestoneSummaries(
    _options?: VcsGatewayOptions
  ): Promise<readonly { number: number; title: string }[]> {
    this.calls.listMilestoneSummaries.push([_options]);
    return [...this.milestoneSummaries];
  }

  public async listMilestoneIssues(
    milestoneTitle: string,
    _options?: VcsGatewayOptions
  ): Promise<readonly any[]> {
    this.calls.listMilestoneIssues.push([milestoneTitle, _options]);
    return [...(this.listMilestoneIssuesMap[milestoneTitle] ?? [])];
  }

  public async listPullRequests(options: any): Promise<readonly any[]> {
    this.calls.listPullRequests.push([options]);
    return [...this.pullRequestList];
  }

  public async fetchPullRequestByNumber(prNumber: number, options?: VcsGatewayOptions): Promise<any> {
    this.calls.fetchPullRequestByNumber.push([prNumber, options]);
    const fromMap = this.pullRequestsByNumber[prNumber];
    if (fromMap) return { ...fromMap };
    const fromList = this.pullRequestList.find((pr) => pr.number === prNumber);
    return fromList ? { ...fromList } : null;
  }

  public async mergePullRequest(options: any): Promise<any> {
    this.calls.mergePullRequest.push([options]);
    if (this.throwsOnWrite) throw this.throwsOnWrite;
    if (this.mergeError) throw this.mergeError;
    this.mergedCalls.push(options);
    const target = this.pullRequestsByNumber[options.prNumber] ??
      this.pullRequestList.find((pr) => pr.number === options.prNumber);
    if (target) {
      target.state = 'MERGED';
      target.merged = true;
      target.mergeCommitSha = this.mergeCommitSha;
    }
    const pullRequest = target
      ? { ...target }
      : {
          number: options.prNumber,
          title: `PR #${options.prNumber}`,
          state: 'MERGED',
          baseRefName: '',
          headRefName: '',
          headRefOid: options.expectedHeadOid,
          url: `https://github.com/ajxcodes/agyloop/pull/${options.prNumber}`,
          merged: true,
          labels: [],
          mergeCommitSha: this.mergeCommitSha
        };
    return { merged: true, mergeCommitSha: this.mergeCommitSha, pullRequest };
  }
}

function createFakeGitHubGateway(options?: FakeVcsGatewayOptions): FakeGitHubGateway {
  return new FakeGitHubGateway(options ?? {});
}

module.exports = { FakeGitHubGateway, createFakeGitHubGateway };
