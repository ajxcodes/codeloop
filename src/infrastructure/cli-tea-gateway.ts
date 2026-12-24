/**
 * codeloop - CliTeaGateway Infrastructure Adapter
 *
 * Implements VcsPlatformGateway by invoking the Gitea `tea` CLI with argv-only
 * child-process calls, so free text never reaches a shell parser.
 */

import { execFileSync } from 'child_process';
import * as path from 'path';
import * as fs from 'fs';
import {
  VcsPlatformGateway,
  VcsGatewayOptions,
  VcsIssueData,
  VcsIssueMilestone,
  VcsComment,
  VcsPullRequestData,
  CreateIssueOptions,
  CreatedIssue,
  CreateLabelOptions,
  CreatePullRequestOptions,
  FindPullRequestOptions,
  ListPullRequestsOptions
} from '../ports';
import {
  VcsContextError,
  DEFAULT_RELEASE_LABEL_COLOR,
  prAssertsIssueDelivery
} from '../domain';

type RawRecord = Record<string, unknown>;

/** The bounded timeout for one `tea` invocation. */
export const TEA_TIMEOUT_MS = 15000 as const;

const TEA_MAX_BUFFER_BYTES = 10 * 1024 * 1024;

function isRecord(value: unknown): value is RawRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function parseRepoFromUrl(rawUrl: string): string | null {
  const url = (rawUrl || '').trim();
  if (!url) return null;
  for (const pattern of [
    /^(?:https?:\/\/|ssh:\/\/)(?:[^@/]+@)?[^/]+\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i,
    /^[^@:]+@[^:]+:([^/]+)\/([^/]+?)(?:\.git)?\/?$/i
  ]) {
    const match = url.match(pattern);
    if (match) return `${match[1]}/${match[2]}`;
  }
  return null;
}

function stringLabels(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const labels: string[] = [];
  for (const entry of value) {
    if (typeof entry === 'string') {
      if (entry.length > 0) labels.push(entry);
    } else if (isRecord(entry) && typeof entry.name === 'string' && entry.name.length > 0) {
      labels.push(entry.name);
    }
  }
  return labels;
}

function normalizeMilestone(value: unknown): VcsIssueMilestone | undefined {
  if (typeof value === 'string' && value.trim().length > 0) return { title: value };
  if (isRecord(value) && typeof value.title === 'string' && value.title.trim().length > 0) {
    return { title: value.title };
  }
  return undefined;
}

function commentAuthor(comment: RawRecord): string {
  const user = comment.user;
  if (isRecord(user)) {
    const login = nonEmptyString(user.login);
    if (login) return login;
    const username = nonEmptyString(user.username);
    if (username) return username;
  }
  const author = comment.author;
  if (typeof author === 'string' && author.trim().length > 0) return author;
  if (isRecord(author)) {
    const login = nonEmptyString(author.login);
    if (login) return login;
    const username = nonEmptyString(author.username);
    if (username) return username;
  }
  const username = nonEmptyString(comment.username);
  if (username) return username;
  return 'unknown';
}

function normalizeComment(value: unknown): VcsComment {
  if (!isRecord(value)) return { author: 'unknown', body: '' };
  const body =
    typeof value.body === 'string'
      ? value.body
      : typeof value.description === 'string'
        ? value.description
        : '';
  const created = value.created ?? value.created_at ?? value.createdAt;
  const createdAt = typeof created === 'string' && created.length > 0 ? created : undefined;
  return {
    author: commentAuthor(value),
    body,
    ...(createdAt ? { createdAt } : {})
  };
}

function issueNumberFrom(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return parseInt(value.trim(), 10);
  return undefined;
}

export class CliTeaGateway implements VcsPlatformGateway {
  public readonly platform = 'gitea' as const;

  /**
   * Executes `tea` with an argv array (no shell involved), so arguments are passed verbatim.
   */
  public runTeaArgs(args: readonly string[], options: { cwd?: string } = {}): string {
    const cwd = options.cwd || process.cwd();
    try {
      return execFileSync('tea', [...args], {
        cwd,
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env },
        timeout: TEA_TIMEOUT_MS,
        maxBuffer: TEA_MAX_BUFFER_BYTES
      }).trim();
    } catch (err: unknown) {
      throw new VcsContextError(
        `runTeaArgs: ${args.slice(0, 2).join(' ')}`.trim(),
        { args: [...args], cwd },
        err
      );
    }
  }

  public getCurrentRepo(cwd: string = process.cwd()): string | null {
    // 1. Try git remote get-url origin
    try {
      const remoteUrl = execFileSync('git', ['remote', 'get-url', 'origin'], {
        cwd,
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe']
      }).trim();
      const repo = parseRepoFromUrl(remoteUrl);
      if (repo) return repo;
    } catch {
      // Remote fetch failed, fall through to package.json
    }

    // 2. Try package.json repository field
    const pkgPath = path.join(cwd, 'package.json');
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as RawRecord;
        const repository = pkg.repository;
        const repoUrl =
          typeof repository === 'string'
            ? repository
            : isRecord(repository) && typeof repository.url === 'string'
              ? repository.url
              : undefined;
        if (repoUrl) {
          const repo = parseRepoFromUrl(repoUrl);
          if (repo) return repo;
        }
      } catch {
        // Ignore read/parse error
      }
    }

    return null;
  }

  private resolveRepo(options: VcsGatewayOptions): string | null {
    return options.repo || this.getCurrentRepo(options.cwd);
  }

  private requireRepo(operation: string, options: VcsGatewayOptions): string {
    const repo = this.resolveRepo(options);
    if (!repo) {
      throw new VcsContextError(
        operation,
        { cwd: options.cwd },
        new Error(`${operation}: repository could not be resolved`)
      );
    }
    return repo;
  }

  private issueReadArgs(issueNumber: number, repo: string | null): string[] {
    return [
      'issues',
      String(issueNumber),
      ...(repo ? ['--repo', repo] : []),
      '--output',
      'json',
      '--fields',
      'index,title,body,state,labels,milestone,comments',
      '--comments'
    ];
  }

  private buildIssueData(raw: RawRecord, issueNumber: number, repo: string | null): VcsIssueData {
    const number = issueNumberFrom(raw.index ?? raw.number) ?? issueNumber;
    const title = typeof raw.title === 'string' ? raw.title : '';
    const body =
      typeof raw.body === 'string'
        ? raw.body
        : typeof raw.description === 'string'
          ? raw.description
          : '';
    const state = nonEmptyString(raw.state)?.toUpperCase();
    const comments = Array.isArray(raw.comments) ? raw.comments.map(normalizeComment) : [];
    const milestone = normalizeMilestone(raw.milestone);
    return {
      repo: repo || 'unknown',
      number,
      title,
      body,
      ...(state !== undefined ? { state } : {}),
      labels: stringLabels(raw.labels),
      comments,
      ...(milestone ? { milestone } : {})
    };
  }

  private mapPullRequest(raw: RawRecord): VcsPullRequestData {
    const number = issueNumberFrom(raw.index ?? raw.number) ?? 0;
    const title = typeof raw.title === 'string' ? raw.title : '';
    const body =
      typeof raw.body === 'string'
        ? raw.body
        : typeof raw.description === 'string'
          ? raw.description
          : '';
    const base = nonEmptyString(raw.base) ?? nonEmptyString(raw.baseRefName) ?? '';
    const head = nonEmptyString(raw.head) ?? nonEmptyString(raw.headRefName) ?? '';
    const headSha = nonEmptyString(raw.headSha) ?? nonEmptyString(raw.headRefOid) ?? nonEmptyString(raw.head_sha);
    const merged = Boolean(
      raw.merged === true ||
        raw.merged === 'true' ||
        nonEmptyString(raw.merged_at) ||
        nonEmptyString(raw.mergedAt) ||
        nonEmptyString(raw.state)?.toUpperCase() === 'MERGED'
    );
    const rawState = nonEmptyString(raw.state)?.toUpperCase();
    const state = merged ? 'MERGED' : rawState || 'OPEN';
    const url = nonEmptyString(raw.url) ?? nonEmptyString(raw.html_url) ?? '';
    return {
      number,
      title,
      body,
      state,
      baseRefName: base,
      headRefName: head,
      ...(headSha ? { headRefOid: headSha } : {}),
      url,
      merged,
      labels: stringLabels(raw.labels)
    };
  }

  private parseJsonOrThrow(operation: string, raw: string, cwd?: string): unknown {
    try {
      return JSON.parse(raw);
    } catch (err: unknown) {
      throw new VcsContextError(operation, { cwd }, err);
    }
  }

  private parseJsonArrayOrThrow(operation: string, raw: string, cwd?: string): unknown[] {
    const parsed = this.parseJsonOrThrow(operation, raw, cwd);
    if (!Array.isArray(parsed)) {
      throw new VcsContextError(
        operation,
        { cwd },
        new Error(`${operation}: tea did not return a JSON array`)
      );
    }
    return parsed;
  }

  public fetchIssue(
    issueNumber: number,
    options: VcsGatewayOptions = {}
  ): VcsIssueData | null {
    let repo: string | null = options.repo || null;
    try {
      if (!Number.isInteger(issueNumber) || issueNumber <= 0) {
        throw new Error(`invalid issue number: ${issueNumber}`);
      }
      repo = options.repo || this.getCurrentRepo(options.cwd);
      const raw = this.runTeaArgs(this.issueReadArgs(issueNumber, repo), { cwd: options.cwd });
      const parsed = this.parseJsonOrThrow('fetchIssue', raw, options.cwd);
      const record = Array.isArray(parsed) ? parsed[0] : parsed;
      if (!isRecord(record)) {
        throw new Error('malformed issue payload');
      }
      return this.buildIssueData(record, issueNumber, repo);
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

  public fetchIssueStrict(
    issueNumber: number,
    options: VcsGatewayOptions = {}
  ): VcsIssueData {
    try {
      if (!Number.isInteger(issueNumber) || issueNumber <= 0) {
        throw new Error(`invalid issue number: ${issueNumber}`);
      }
      const repo = this.resolveRepo(options);
      const raw = this.runTeaArgs(this.issueReadArgs(issueNumber, repo), { cwd: options.cwd });
      const parsed = JSON.parse(raw) as unknown;
      const record = Array.isArray(parsed) ? parsed[0] : parsed;
      if (!isRecord(record)) {
        throw new Error('malformed issue payload');
      }
      const issue = this.buildIssueData(record, issueNumber, repo);
      if (issue.state !== 'OPEN' && issue.state !== 'CLOSED') {
        throw new Error(
          `issue state was not measured (got ${issue.state === undefined ? 'nothing' : `'${issue.state}'`})`
        );
      }
      return issue;
    } catch (err: unknown) {
      throw new VcsContextError(
        `fetchIssueStrict #${issueNumber}`,
        { issueNumber, cwd: options.cwd },
        err
      );
    }
  }

  public applyLabels(
    targetNumber: number,
    labels: readonly string[],
    options: VcsGatewayOptions = {}
  ): void {
    if (!Number.isInteger(targetNumber) || targetNumber <= 0) return;
    if (!labels || labels.length === 0) return;
    const repo = this.resolveRepo(options);
    const args: string[] = [
      'issues',
      'edit',
      String(targetNumber),
      ...(repo ? ['--repo', repo] : []),
      ...labels.flatMap((label) => ['--add-labels', label])
    ];
    this.runTeaArgs(args, { cwd: options.cwd });
  }

  public commentOnIssue(
    issueNumber: number,
    comment: string,
    options: VcsGatewayOptions = {}
  ): void {
    if (!Number.isInteger(issueNumber) || issueNumber <= 0 || !comment) return;
    const repo = this.resolveRepo(options);
    const args: string[] = [
      'comments',
      'add',
      String(issueNumber),
      ...(repo ? ['--repo', repo] : []),
      '--description',
      comment
    ];
    this.runTeaArgs(args, { cwd: options.cwd });
  }

  public closeIssue(issueNumber: number, options: VcsGatewayOptions = {}): void {
    if (!Number.isInteger(issueNumber) || issueNumber <= 0) return;
    const repo = this.resolveRepo(options);
    const args: string[] = [
      'issues',
      'close',
      String(issueNumber),
      ...(repo ? ['--repo', repo] : [])
    ];
    this.runTeaArgs(args, { cwd: options.cwd });
  }

  public createIssue(options: CreateIssueOptions): CreatedIssue {
    const repo = this.requireRepo('createIssue', options);
    const args: string[] = [
      'issues',
      'create',
      '--repo',
      repo,
      '--title',
      options.title,
      '--description',
      options.body,
      ...(options.labels ?? []).flatMap((label) => ['--labels', label]),
      ...(options.milestone ? ['--milestone', options.milestone] : [])
    ];
    const output = this.runTeaArgs(args, { cwd: options.cwd });
    const match = output.match(/\/issues\/(\d+)/);
    if (!match) {
      throw new VcsContextError(
        'createIssue',
        { cwd: options.cwd, output },
        new Error('createIssue: tea did not print an issue URL')
      );
    }
    return { number: parseInt(match[1], 10), url: output.trim() };
  }

  public findIssueByBodyMarker(
    marker: string,
    options: VcsGatewayOptions = {}
  ): number | null {
    const repo = this.requireRepo('findIssueByBodyMarker', options);
    const raw = this.runTeaArgs(
      [
        'issues',
        'list',
        '--repo',
        repo,
        '--state',
        'all',
        '--output',
        'json',
        '--fields',
        'index,body,kind',
        '--limit',
        '100'
      ],
      { cwd: options.cwd }
    );
    const entries = this.parseJsonArrayOrThrow('findIssueByBodyMarker', raw, options.cwd);
    for (const entry of entries) {
      if (!isRecord(entry)) continue;
      if (entry.kind === 'pull' || entry.pull_request !== undefined || entry.pullRequest !== undefined) {
        continue;
      }
      const number = issueNumberFrom(entry.index ?? entry.number);
      if (
        number !== undefined &&
        typeof entry.body === 'string' &&
        (entry.body === marker || entry.body.startsWith(`${marker}\n`))
      ) {
        return number;
      }
    }
    return null;
  }

  public listLabels(options: VcsGatewayOptions = {}): readonly string[] {
    const repo = this.requireRepo('listLabels', options);
    const raw = this.runTeaArgs(
      ['labels', 'list', '--repo', repo, '--output', 'json', '--limit', '200'],
      { cwd: options.cwd }
    );
    const entries = this.parseJsonArrayOrThrow('listLabels', raw, options.cwd);
    const labels: string[] = [];
    for (const entry of entries) {
      if (typeof entry === 'string') {
        if (entry.length > 0) labels.push(entry);
      } else if (isRecord(entry) && typeof entry.name === 'string' && entry.name.length > 0) {
        labels.push(entry.name);
      } else {
        throw new VcsContextError(
          'listLabels',
          { cwd: options.cwd },
          new Error('listLabels: malformed label entry')
        );
      }
    }
    return labels;
  }

  public labelExists(name: string, options: VcsGatewayOptions = {}): boolean {
    return this.listLabels(options).includes(name);
  }

  public createLabel(name: string, options: CreateLabelOptions = {}): void {
    const repo = this.requireRepo('createLabel', options);
    const raw = this.runTeaArgs(
      ['labels', 'list', '--repo', repo, '--output', 'json', '--limit', '200'],
      { cwd: options.cwd }
    );
    const entries = this.parseJsonArrayOrThrow('createLabel', raw, options.cwd);
    let existingId: string | number | undefined;
    for (const entry of entries) {
      if (isRecord(entry) && entry.name === name && (typeof entry.id === 'string' || typeof entry.id === 'number')) {
        existingId = entry.id;
        break;
      }
    }
    const color = options.color || DEFAULT_RELEASE_LABEL_COLOR;
    const description = options.description || `SemVer release label (${name})`;
    const args: string[] =
      existingId !== undefined
        ? [
            'labels',
            'update',
            '--id',
            String(existingId),
            '--repo',
            repo,
            '--name',
            name,
            '--color',
            color,
            '--description',
            description
          ]
        : [
            'labels',
            'create',
            '--repo',
            repo,
            '--name',
            name,
            '--color',
            color,
            '--description',
            description
          ];
    this.runTeaArgs(args, { cwd: options.cwd });
  }

  public listIssueComments(
    issueNumber: number,
    options: VcsGatewayOptions = {}
  ): readonly VcsComment[] {
    const repo = this.requireRepo('listIssueComments', options);
    const raw = this.runTeaArgs(
      [
        'comments',
        'list',
        String(issueNumber),
        '--repo',
        repo,
        '--output',
        'json',
        '--limit',
        '100'
      ],
      { cwd: options.cwd }
    );
    const parsed = this.parseJsonOrThrow('listIssueComments', raw, options.cwd);
    const entries = Array.isArray(parsed) ? parsed : isRecord(parsed) ? [parsed] : null;
    if (!entries) {
      throw new VcsContextError(
        'listIssueComments',
        { cwd: options.cwd },
        new Error('listIssueComments: tea did not return a JSON array')
      );
    }
    return entries.map(normalizeComment);
  }

  public listMilestones(options: VcsGatewayOptions = {}): readonly string[] {
    const repo = this.requireRepo('listMilestones', options);
    const raw = this.runTeaArgs(
      ['milestones', 'list', '--repo', repo, '--output', 'json', '--limit', '100'],
      { cwd: options.cwd }
    );
    const entries = this.parseJsonArrayOrThrow('listMilestones', raw, options.cwd);
    const titles: string[] = [];
    for (const entry of entries) {
      if (typeof entry === 'string') {
        if (entry.length > 0) titles.push(entry);
      } else if (isRecord(entry) && typeof entry.title === 'string' && entry.title.length > 0) {
        titles.push(entry.title);
      }
    }
    return titles;
  }

  public findPullRequest(options: FindPullRequestOptions): VcsPullRequestData | null {
    const repo = this.requireRepo('findPullRequest', options);
    const state = options.state || 'all';
    const raw = this.runTeaArgs(
      [
        'pulls',
        'list',
        '--repo',
        repo,
        '--state',
        state,
        '--output',
        'json',
        '--fields',
        'index,title,body,state,base,head,headSha,url,labels,merged',
        '--limit',
        '100'
      ],
      { cwd: options.cwd }
    );
    const parsed = this.parseJsonOrThrow('findPullRequest', raw, options.cwd);
    const entries = Array.isArray(parsed) ? parsed : isRecord(parsed) ? [parsed] : null;
    if (!entries) {
      throw new VcsContextError(
        'findPullRequest',
        { cwd: options.cwd },
        new Error('findPullRequest: tea did not return a JSON array')
      );
    }
    let pullRequests = entries.filter(isRecord).map((entry) => this.mapPullRequest(entry));
    if (options.headBranch) {
      pullRequests = pullRequests.filter((pr) => pr.headRefName === options.headBranch);
    }

    if (options.issueNumber) {
      const numStr = String(options.issueNumber);
      const branchPattern = new RegExp(
        `^(?:task|fix|feature|issue|bugfix)?[-_/]?${numStr}(?:[-_/]|$)`,
        'i'
      );
      let found = pullRequests.find((pr) => prAssertsIssueDelivery(pr, numStr));
      if (!found) {
        found = pullRequests.find((pr) => branchPattern.test(pr.headRefName || ''));
      }
      if (!found) {
        const titlePattern = new RegExp(`(^|\\s|[\\[(])#${numStr}([\\])\\s,.:;]|$)`, 'i');
        const branchIssuePattern = /^(?:task|fix|feature|issue|bugfix)?[-_/]?(\d+)(?:[-_/]|$)/i;
        found = pullRequests.find((pr) => {
          const head = pr.headRefName || '';
          const title = pr.title || '';
          if (!titlePattern.test(title)) return false;
          const branchIssueMatch = head.match(branchIssuePattern);
          if (branchIssueMatch && branchIssueMatch[1] !== numStr) return false;
          return true;
        });
      }
      return found || null;
    }

    return pullRequests.length > 0 ? pullRequests[0] : null;
  }

  public createPullRequest(options: CreatePullRequestOptions): VcsPullRequestData {
    const repo = this.requireRepo('createPullRequest', options);
    const args: string[] = [
      'pulls',
      'create',
      '--repo',
      repo,
      '--base',
      options.baseBranch,
      '--head',
      options.headBranch,
      '--title',
      options.title,
      '--description',
      options.body,
      ...(options.draft ? ['--draft'] : []),
      ...(options.labels ?? []).flatMap((label) => ['--labels', label])
    ];
    const output = this.runTeaArgs(args, { cwd: options.cwd });
    const match = output.match(/\/pulls\/(\d+)/);
    if (!match) {
      throw new VcsContextError(
        'createPullRequest',
        { cwd: options.cwd, output },
        new Error('createPullRequest: tea did not print a pull request URL')
      );
    }
    return {
      number: parseInt(match[1], 10),
      title: options.title,
      state: 'OPEN',
      baseRefName: options.baseBranch,
      headRefName: options.headBranch,
      url: output.trim(),
      merged: false,
      labels: options.labels || []
    };
  }

  public listPullRequests(options: ListPullRequestsOptions): readonly VcsPullRequestData[] {
    const repo = this.requireRepo('listPullRequests', options);
    const state = options.state || 'all';
    const raw = this.runTeaArgs(
      [
        'pulls',
        'list',
        '--repo',
        repo,
        '--state',
        state,
        '--output',
        'json',
        '--fields',
        'index,title,body,state,base,head,headSha,url,labels,merged',
        '--limit',
        '100'
      ],
      { cwd: options.cwd }
    );
    const entries = this.parseJsonArrayOrThrow('listPullRequests', raw, options.cwd);
    let pullRequests = entries.filter(isRecord).map((entry) => this.mapPullRequest(entry));
    if (options.headBranch) {
      pullRequests = pullRequests.filter((pr) => pr.headRefName === options.headBranch);
    }
    if (options.baseBranch) {
      pullRequests = pullRequests.filter((pr) => pr.baseRefName === options.baseBranch);
    }
    return pullRequests;
  }

  public fetchPullRequestByNumber(
    prNumber: number,
    options: VcsGatewayOptions = {}
  ): VcsPullRequestData | null {
    if (!Number.isInteger(prNumber) || prNumber <= 0) return null;
    const repo = this.requireRepo('fetchPullRequestByNumber', options);
    const raw = this.runTeaArgs(
      [
        'pulls',
        String(prNumber),
        '--repo',
        repo,
        '--output',
        'json',
        '--fields',
        'index,title,body,state,base,head,headSha,url,labels,merged'
      ],
      { cwd: options.cwd }
    );
    if (!raw) return null;
    const parsed = this.parseJsonOrThrow('fetchPullRequestByNumber', raw, options.cwd);
    const record = Array.isArray(parsed) ? parsed[0] : parsed;
    if (record === null || record === undefined) return null;
    if (!isRecord(record)) {
      throw new VcsContextError(
        'fetchPullRequestByNumber',
        { cwd: options.cwd },
        new Error('fetchPullRequestByNumber: malformed pull request payload')
      );
    }
    return this.mapPullRequest(record);
  }
}
