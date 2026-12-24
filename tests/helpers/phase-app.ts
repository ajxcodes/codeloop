/**
 * codeloop - application/infrastructure phase test environment (issue #593)
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  PhaseDefinition,
  PhaseCheckpoint
} = require('../../dist/domain');
const {
  FilePhaseDefinitionRepository,
  FilePhaseCheckpointRepository
} = require('../../dist/infrastructure');
const { FakeGitHubGateway } = require('./fakes/github-gateway.ts');
const {
  makePhaseDefinition,
  seedPhaseDefinition,
  seedPhaseCheckpoint
} = require('./phase-fixtures.ts');

class FakePhaseGitGateway {
  dir: string;
  calls: { ensure: any[]; ff: any[]; fetchBase: any[]; tag: any[] };
  branches: string[];
  current: string;
  ancestors: Set<string>;
  refs: Record<string, string>;
  files: Record<string, string>;
  tags: Record<string, unknown>;
  ffResult: { ok: boolean; reason?: string };
  tagState: { localSha: string | null; remoteSha: string | null };
  tagStates: Record<string, { localSha: string | null; remoteSha: string | null }>;
  dirtyWorktree: boolean;
  mergedCollector: boolean;

  constructor(dir: string) {
    this.dir = dir;
    this.calls = { ensure: [], ff: [], fetchBase: [], tag: [] };
    this.branches = ['main'];
    this.current = 'main';
    this.ancestors = new Set<string>();
    this.refs = {};
    this.files = {};
    this.tags = {};
    this.ffResult = { ok: true };
    this.tagState = { localSha: null, remoteSha: null };
    this.tagStates = {};
    this.dirtyWorktree = false;
    this.mergedCollector = false;
  }

  async resolveWorkspaceRoot() {
    return this.dir;
  }
  async currentBranch() {
    return this.current;
  }
  async listBranches() {
    return [...this.branches];
  }
  async isAncestor(a: string, b: string) {
    if (a === b) return true;
    if (this.ancestors.has(`${a}->${b}`)) return true;
    if (this.mergedCollector && a === 'collector-merged') return true;
    return false;
  }
  async ensureCollectorBranch(input: any) {
    this.calls.ensure.push(input);
    if (this.dirtyWorktree) {
      const { PhaseOrchestrationError } = require('../../dist/domain');
      throw new PhaseOrchestrationError('dirty_worktree', 'Working tree is dirty.');
    }
    if (this.mergedCollector) {
      const { PhaseOrchestrationError } = require('../../dist/domain');
      throw new PhaseOrchestrationError('collector_already_merged', 'Collector already merged.');
    }
    const exists = this.branches.includes(input.collectorBranch);
    if (input.dryRun) {
      return { action: exists ? 'would-checkout' : 'would-create', branch: input.collectorBranch };
    }
    if (!exists) this.branches.push(input.collectorBranch);
    this.current = input.collectorBranch;
    return { action: exists ? 'checked-out' : 'created', branch: input.collectorBranch };
  }
  async fastForwardCollector(input: any) {
    this.calls.ff.push(input);
    return this.ffResult;
  }
  async resolveRef(ref: string) {
    if (Object.prototype.hasOwnProperty.call(this.refs, ref)) return this.refs[ref];
    return null;
  }
  async showFileAtRef(ref: string, filePath: string) {
    const key = `${ref}:${filePath}`;
    if (Object.prototype.hasOwnProperty.call(this.files, key)) return this.files[key];
    if (Object.prototype.hasOwnProperty.call(this.files, filePath)) return this.files[filePath];
    return null;
  }
  async resolveTagState(input: any) {
    this.calls.tag.push(input);
    if (Object.prototype.hasOwnProperty.call(this.tagStates, input.tag)) {
      return this.tagStates[input.tag];
    }
    return { ...this.tagState };
  }
  async fetchBaseBranch(baseBranch: string) {
    this.calls.fetchBase.push(baseBranch);
  }
}

function makeStateSnapshot(issue: number, stage: string, overrides: Record<string, any> = {}) {
  return {
    version: '1.0.0',
    currentStage: stage,
    mode: 'standard',
    issue,
    baseBranch: 'main',
    worktree: {
      taskId: String(issue),
      worktreePath: `.worktrees/${issue}`,
      branch: `task/${issue}-smoke`,
      baseBranch: 'phase/593-smoke'
    },
    history: [{ stage, timestamp: '2026-12-23T00:00:00.000Z' }],
    createdAt: '2026-12-23T00:00:00.000Z',
    updatedAt: '2026-12-23T00:00:00.000Z',
    ...overrides
  };
}

function makePhaseDirective(overrides: Record<string, any> = {}) {
  return {
    currentStage: 'IMPLEMENT',
    nextStage: 'IMPLEMENT',
    actionType: 'subagent',
    title: 'Issue directive',
    description: 'Issue directive description',
    humanSummary: 'Issue directive human summary',
    role: 'implementer',
    invocationPayload: { Subagents: [{ TypeName: 'self', Role: 'implementer', Model: 'inherit', Workspace: 'share', Prompt: 'p' }] },
    dryRun: false,
    wouldWrite: [],
    ...overrides
  };
}

class FakePhaseIssueReader {
  snapshots: Record<number, any>;
  directives: Record<number, any>;
  directiveFn: ((issue: number, options: any) => any) | null;
  calls: { readSnapshot: number[]; getDirective: any[] };

  constructor() {
    this.snapshots = {};
    this.directives = {};
    this.directiveFn = null;
    this.calls = { readSnapshot: [], getDirective: [] };
  }
  async readSnapshot(issue: number) {
    this.calls.readSnapshot.push(issue);
    if (Object.prototype.hasOwnProperty.call(this.snapshots, issue)) {
      return this.snapshots[issue];
    }
    return null;
  }
  async getDirective(issue: number, options: any) {
    this.calls.getDirective.push([issue, options]);
    if (this.directiveFn) return this.directiveFn(issue, options);
    if (Object.prototype.hasOwnProperty.call(this.directives, issue)) {
      const d = this.directives[issue];
      return typeof d === 'function' ? d(issue, options) : d;
    }
    const snapshot = this.snapshots[issue];
    return makePhaseDirective({
      currentStage: snapshot ? snapshot.currentStage : 'PLAN',
      nextStage: snapshot ? snapshot.currentStage : 'PLAN',
      actionType: snapshot && snapshot.currentStage === 'COMPLETED' ? 'completed' : 'subagent',
      dryRun: options && options.dryRun === true
    });
  }
}

function defaultPhaseIssues(definition: Record<string, any>) {
  const issues: Record<number, any> = {};
  for (const entry of definition.issues) {
    issues[entry.number] = {
      repo: 'ajxcodes/agyloop',
      number: entry.number,
      title: `Work for #${entry.number}`,
      body: 'issue body',
      state: 'OPEN',
      labels: [definition.label],
      comments: [],
      milestone: { title: definition.milestone.title ?? (definition.milestone.number ? `Phase ${definition.milestone.number}` : 'Milestone') }
    };
  }
  issues[definition.umbrellaIssue] = {
    repo: 'ajxcodes/agyloop',
    number: definition.umbrellaIssue,
    title: 'Tracking umbrella',
    body: 'umbrella',
    state: 'OPEN',
    labels: [definition.label],
    comments: [],
    milestone: { title: definition.milestone.title }
  };
  for (const n of definition.excludedIssues ?? []) {
    issues[n] = {
      repo: 'ajxcodes/agyloop',
      number: n,
      title: 'Excluded',
      body: 'excluded',
      state: 'OPEN',
      labels: [],
      comments: [],
      milestone: { title: definition.milestone.title }
    };
  }
  return issues;
}

function buildDefaultGithub(definition: Record<string, any>, overrides: Record<string, any> = {}) {
  const issuesByNumber = overrides.issuesByNumber ?? defaultPhaseIssues(definition);
  const milestoneTitle = definition.milestone.title ?? '';
  return new FakeGitHubGateway({
    milestoneSummaries: overrides.milestoneSummaries ?? [
      { number: definition.milestone.number ?? 1, title: milestoneTitle }
    ],
    issuesByNumber,
    listMilestoneIssuesMap: overrides.listMilestoneIssuesMap ?? {
      [milestoneTitle]: Object.values(issuesByNumber)
    },
    ...overrides
  });
}

function createPhaseEnvironment(options: Record<string, any> = {}) {
  const dir = options.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-phase-'));
  const raw = options.definition ?? makePhaseDefinition(options.definitionOverrides ?? {});
  seedPhaseDefinition(dir, raw);
  const definition = PhaseDefinition.parse(raw);
  const defRepo = new FilePhaseDefinitionRepository();
  const checkpointRepo = new FilePhaseCheckpointRepository({ workspaceDir: dir });
  if (options.seedCheckpoint) {
    seedPhaseCheckpoint(dir, raw, options.checkpointOverrides ?? {});
  }
  const git = new FakePhaseGitGateway(dir);
  if (options.git) Object.assign(git, options.git);
  const github = buildDefaultGithub(raw, options.github ?? {});
  const issueReader = new FakePhaseIssueReader();
  if (options.issueReader) {
    for (const [key, value] of Object.entries(options.issueReader)) {
      if (key === 'snapshots' || key === 'directives') {
        Object.assign(issueReader[key], value);
      } else {
        (issueReader as any)[key] = value;
      }
    }
  }
  const cleanup = () => {
    if (!options.keepDir) fs.rmSync(dir, { recursive: true, force: true });
  };
  return {
    dir,
    raw,
    definition,
    definitionPath: `.codeloop/phases/${raw.id}.json`,
    defRepo,
    checkpointRepo,
    git,
    github,
    issueReader,
    cleanup
  };
}

function readCheckpointFile(dir: string, phaseId: string) {
  const { phaseCheckpointPath } = require('./phase-fixtures.ts');
  return JSON.parse(fs.readFileSync(phaseCheckpointPath(dir, phaseId), 'utf8'));
}

module.exports = {
  FakePhaseGitGateway,
  FakePhaseIssueReader,
  makeStateSnapshot,
  makePhaseDirective,
  defaultPhaseIssues,
  buildDefaultGithub,
  createPhaseEnvironment,
  readCheckpointFile
};
