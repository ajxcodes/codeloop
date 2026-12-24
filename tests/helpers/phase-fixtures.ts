/**
 * codeloop - reusable phase fixtures (issue #593)
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function makePhaseDefinition(overrides: Record<string, any> = {}): Record<string, any> {
  const base: Record<string, any> = {
    schemaVersion: 1,
    id: 'phase-593',
    title: 'Phase 593 Smoke',
    collectorBranch: 'phase/593-smoke',
    baseBranch: 'main',
    milestone: { title: 'Phase 593: Smoke' },
    label: 'phase:593',
    umbrellaIssue: 590,
    excludedIssues: [],
    issues: [
      { number: 593, rationale: 'smoke issue', mode: 'auto', risks: [] }
    ],
    mergePolicy: { method: 'merge', allowNoChecks: false },
    waitPolicy: {
      checkTimeoutSeconds: 900,
      checkIntervalSeconds: 30,
      noChecksGraceSeconds: 30,
      commentGraceSeconds: 30,
      maxTriageRounds: 3,
      maxReviewRounds: 3
    },
    release: {
      targetVersion: '0.1.0',
      baseBranch: 'main',
      expectedSemVerLabel: 'release:patch',
      tagPolicy: 'optional',
      tagPrefix: 'v',
      tagWaitTimeoutSeconds: 900,
      versionSource: { kind: 'json', file: 'package.json', field: 'version' }
    },
    postRelease: {
      checks: [
        {
          id: 'smoke-checklist',
          title: 'Smoke checklist',
          type: 'checklist',
          items: ['Confirm smoke'],
          readOnly: true
        }
      ]
    },
    standingRules: ['Keep the workspace clean.'],
    stopConditions: ['Stop on ambiguous state.'],
    reporting: { updateUmbrella: true, redactPatterns: [] }
  };
  return { ...base, ...overrides };
}

function seedPhaseDefinition(dir: string, definition: Record<string, any> = makePhaseDefinition()): string {
  const rel = path.join('.codeloop', 'phases', `${definition.id}.json`);
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, JSON.stringify(definition, null, 2) + '\n');
  return rel;
}

function phaseWorkspaceHash(dir: string): string {
  return crypto
    .createHash('sha256')
    .update(fs.realpathSync(dir))
    .digest('hex')
    .slice(0, 12);
}

function phaseCheckpointPath(dir: string, phaseId: string): string {
  return path.join(dir, '.agyloop', 'phases', `${phaseWorkspaceHash(dir)}-${phaseId}.json`);
}

function buildPhaseCheckpoint(
  definition: Record<string, any>,
  overrides: Record<string, any> = {}
): Record<string, any> {
  const nested = (name: string): Record<string, any> => {
    if (overrides[name] === undefined) return {};
    if (name === 'release') return overrides.release;
    if (name === 'postRelease') return overrides.postRelease;
    if (name === 'stop') return overrides.stop;
    if (name === 'reporting') return overrides.reporting;
    return overrides[name];
  };
  const base: Record<string, any> = {
    schemaVersion: 1,
    phaseId: definition.id,
    definitionPath: `.codeloop/phases/${definition.id}.json`,
    collectorBranch: definition.collectorBranch,
    baseBranch: definition.baseBranch,
    currentStep: 'ISSUE',
    currentIssueIndex: 0,
    issues: (definition.issues || []).map((issue: any) => ({
      issue: issue.number,
      status: 'PENDING',
      prNumber: null,
      prUrl: null,
      headSha: null,
      baseBranch: null,
      headBranch: null,
      mergeCommit: null,
      checksResult: null,
      checksStartedAt: null,
      checksDetail: null,
      triageRounds: 0,
      reviewRounds: 0,
      stopReason: null
    })),
    release: {
      status: 'PENDING',
      prNumber: null,
      prUrl: null,
      headSha: null,
      mergeCommit: null,
      label: definition.release.expectedSemVerLabel,
      targetVersion: definition.release.targetVersion,
      tagName: null,
      tagSha: null,
      verifiedVersion: null,
      verificationEvidence: null,
      tagObservedAt: null,
      checksStartedAt: null,
      stopReason: null
    },
    postRelease: {
      status: 'PENDING',
      checks: (definition.postRelease?.checks || []).map((check: any) => ({
        id: check.id,
        status: 'pending',
        reason: null,
        evidence: null,
        recordedAt: null
      }))
    },
    stop: null,
    reporting: {
      lastProgressIssue: null,
      lastProgressMergeCommit: null,
      finalSummaryPosted: false
    },
    startedAt: '2026-12-23T00:00:00.000Z',
    updatedAt: '2026-12-23T00:00:00.000Z'
  };
  if (overrides.currentStep !== undefined) base.currentStep = overrides.currentStep;
  if (overrides.currentIssueIndex !== undefined) base.currentIssueIndex = overrides.currentIssueIndex;
  if (overrides.issues !== undefined) {
    base.issues = overrides.issues.map((patch: any, index: number) => ({
      ...base.issues[index],
      ...patch
    }));
  }
  if (overrides.release) base.release = { ...base.release, ...overrides.release };
  if (overrides.postRelease) base.postRelease = { ...base.postRelease, ...overrides.postRelease };
  if (overrides.stop !== undefined) base.stop = overrides.stop;
  if (overrides.reporting) base.reporting = { ...base.reporting, ...overrides.reporting };
  if (overrides.startedAt !== undefined) base.startedAt = overrides.startedAt;
  if (overrides.updatedAt !== undefined) base.updatedAt = overrides.updatedAt;
  if (overrides.definitionPath !== undefined) base.definitionPath = overrides.definitionPath;
  return base;
}

function seedPhaseCheckpoint(
  dir: string,
  definition: Record<string, any> = makePhaseDefinition(),
  overrides: Record<string, any> = {}
): string {
  const cpPath = phaseCheckpointPath(dir, definition.id);
  fs.mkdirSync(path.dirname(cpPath), { recursive: true });
  fs.writeFileSync(cpPath, JSON.stringify(buildPhaseCheckpoint(definition, overrides), null, 2) + '\n');
  return cpPath;
}

function readPhaseCheckpoint(dir: string, phaseId: string): Record<string, any> {
  return JSON.parse(fs.readFileSync(phaseCheckpointPath(dir, phaseId), 'utf8'));
}

module.exports = {
  makePhaseDefinition,
  seedPhaseDefinition,
  phaseWorkspaceHash,
  phaseCheckpointPath,
  buildPhaseCheckpoint,
  seedPhaseCheckpoint,
  readPhaseCheckpoint
};
