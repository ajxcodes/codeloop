/**
 * codeloop - Review spec criteria and recorded spec hash (issue #610, TR-7 / TR-8)
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const {
  StateMachine,
  STAGE_DISCOVERY,
  STAGE_PLAN,
  STAGE_APPROVAL,
  STAGE_IMPLEMENT,
  STAGE_QUALITY_GATE,
  STAGE_REVIEW,
  parseInterviewAnswers,
  renderInterviewSpec
} = require('../../dist/domain');
const { RunReviewUseCase, hashSpecContent } = require('../../dist/application');
const { DEFAULT_CONFIG, ProcessCommandExecutor } = require('../../dist/infrastructure');

class MemoryStateRepo {
  snapshot: any;
  saves = 0;
  constructor(snapshot: any) {
    this.snapshot = snapshot;
  }
  async load() {
    return this.snapshot;
  }
  async save(snapshot: any) {
    this.snapshot = snapshot;
    this.saves += 1;
  }
  async reset() {
    this.snapshot = null;
  }
  getStateFilePath() {
    return '/mock/state.json';
  }
}

const CONFIG_REPO = {
  loadConfig: () => DEFAULT_CONFIG,
  resolveModel: (role: string) => ({
    role,
    configured: 'inherit',
    tier: 'inherit',
    apiModel: 'inherit'
  })
};

const ANSWERS = {
  acceptanceCriteria: ['SC1 criterion'],
  nonGoals: ['none'],
  constraints: ['preserve boundaries'],
  risks: ['regression'],
  definitionOfDone: ['SC2 criterion']
};

let root: string;
let planPath: string;

function git(args: string[]) {
  return spawnSync('git', args, { cwd: root, encoding: 'utf8' });
}

function brief() {
  const sm = StateMachine.createInitial({ issue: 610 });
  sm.transition(STAGE_DISCOVERY);
  sm.transition(STAGE_PLAN);
  sm.transition(STAGE_APPROVAL);
  sm.transition(STAGE_IMPLEMENT);
  sm.transition(STAGE_QUALITY_GATE);
  sm.transition(STAGE_REVIEW);
  sm.setPlanPath(planPath);
  sm.setBaseBranch('main');
  return sm.toSnapshot();
}

function makeUseCase() {
  const repo = new MemoryStateRepo(brief());
  const useCase = new RunReviewUseCase(
    repo,
    CONFIG_REPO,
    {
      resolvePlanFile: (opts: any) => ({ planPath: opts.planPath ?? planPath, summaryPath: null }),
      readPlanDocument: (file: string) => fs.readFileSync(file, 'utf8'),
      resolveSpecPath: (opts: any) => {
        const target = path.dirname(opts.planPath ?? planPath);
        return { planDir: target, path: path.join(target, 'spec.md') };
      },
      updateSummaryLog: () => true
    },
    undefined,
    undefined,
    new ProcessCommandExecutor()
  );
  return { useCase, repo };
}

function writeSpecAndPlan(
  options: { mode?: 'interview' | 'yolo'; hashOverride?: string; omitHash?: boolean } = {}
) {
  const { mode = 'interview', hashOverride, omitHash = false } = options;
  const spec = renderInterviewSpec({
    issue: 610,
    title: 'Spec review feature',
    answers: parseInterviewAnswers(ANSWERS),
    mode
  });
  fs.writeFileSync(path.join(root, 'spec.md'), spec);
  const hash = hashSpecContent(spec);
  const hashLine = omitHash
    ? ''
    : `- **Spec Hash:** ${hashOverride ?? hash}\n`;
  fs.writeFileSync(
    planPath,
    [
      '# [Implementation] - Spec review feature',
      '',
      '## 1. Context & Objectives',
      '- **Acceptance Criteria:**',
      '- **Out of Scope:**',
      hashLine,
      '',
      '## 2. Architectural Design & Impact',
      '- **Component Breakdown:** review',
      ''
    ].join('\n')
  );
  return { spec, hash };
}

function verdictOutput(lines: readonly string[]) {
  return [
    'REVIEW_STATUS: APPROVED',
    'REVIEW_SUMMARY: ok',
    'UNFULFILLED_AC:',
    '- None',
    'REMEDIATION_GUIDANCE:',
    '- None',
    'AC_EVIDENCE:',
    ...lines
  ].join('\n');
}

describe('Review spec criteria and recorded spec hash (issue #610)', () => {
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-review-spec-'));
    git(['init', '-q', '-b', 'main']);
    git(['config', 'user.email', 'smoke@example.test']);
    git(['config', 'user.name', 'Smoke Test']);
    fs.writeFileSync(path.join(root, 'base.txt'), 'base\n');
    git(['add', '-A']);
    git(['commit', '-qm', 'init']);
    planPath = path.join(root, 'implementation_plan.md');
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(root, 'src', 'b.ts'), 'export const b = 2;\n');
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('reviewer prompt includes spec criteria and an unmet spec criterion is named in the verdict', async () => {
    writeSpecAndPlan();
    const { useCase } = makeUseCase();

    // SC2 unverifiable -> escalation names SC2.
    const escalated = await useCase.execute({
      issue: 610,
      workspaceDir: root,
      planPath,
      baseRef: 'HEAD',
      reviewOutput: verdictOutput([
        '- SC1: met — `src/a.ts`',
        '- SC2: unverifiable — `src/b.ts`'
      ])
    });
    assert.ok(escalated.taskPrompt.includes('### Spec Criteria (spec.md):'));
    assert.ok(escalated.taskPrompt.includes('SC1'));
    assert.ok(escalated.taskPrompt.includes('SC2'));
    assert.ok(escalated.taskPrompt.includes('UNFULFILLED_AC'));
    assert.strictEqual(escalated.verdict.status, 'CHANGES_REQUESTED');
    assert.ok(
      escalated.verdict.unfulfilledCriteria.some((criterion: string) => criterion.includes('[spec.md] SC2')),
      JSON.stringify(escalated.verdict.unfulfilledCriteria)
    );
    assert.ok(
      escalated.verdict.remediationGuidance.some((line: string) => line.includes('SC2')),
      JSON.stringify(escalated.verdict.remediationGuidance)
    );
    assert.ok(
      !escalated.verdict.unfulfilledCriteria.some((criterion: string) => criterion.includes('hash mismatch'))
    );

    // Omitting SC2 from AC_EVIDENCE also escalates and names SC2.
    const omittedRun = makeUseCase();
    const omitted = await omittedRun.useCase.execute({
      issue: 610,
      workspaceDir: root,
      planPath,
      baseRef: 'HEAD',
      reviewOutput: verdictOutput(['- SC1: met — `src/a.ts`'])
    });
    assert.strictEqual(omitted.verdict.status, 'CHANGES_REQUESTED');
    assert.ok(omitted.verdict.unfulfilledCriteria.some((criterion: string) => criterion.includes('[spec.md] SC2')));

    // Every SC met -> verdict stays APPROVED.
    const approvingRun = makeUseCase();
    const approved = await approvingRun.useCase.execute({
      issue: 610,
      workspaceDir: root,
      planPath,
      baseRef: 'HEAD',
      reviewOutput: verdictOutput([
        '- SC1: met — `src/a.ts`',
        '- SC2: met — `src/b.ts`'
      ])
    });
    assert.strictEqual(approved.verdict.status, 'APPROVED', JSON.stringify(approved.verdict.unfulfilledCriteria));
    assert.ok(!approved.verdict.unfulfilledCriteria.some((criterion: string) => criterion.includes('[spec.md]')));
  });

  test('review refuses a plan whose recorded spec hash differs from spec.md', async () => {
    // Mismatched recorded hash.
    writeSpecAndPlan({ hashOverride: 'b'.repeat(64) });
    const mismatchRun = makeUseCase();
    const mismatch = await mismatchRun.useCase.execute({
      issue: 610,
      workspaceDir: root,
      planPath,
      baseRef: 'HEAD',
      reviewOutput: verdictOutput([
        '- SC1: met — `src/a.ts`',
        '- SC2: met — `src/b.ts`'
      ])
    });
    assert.notStrictEqual(mismatch.verdict.status, 'APPROVED');
    assert.ok(
      mismatch.verdict.unfulfilledCriteria.some((criterion: string) => criterion.includes('hash mismatch')),
      JSON.stringify(mismatch.verdict.unfulfilledCriteria)
    );
    assert.ok(
      mismatch.verdict.summary.includes('hash mismatch') ||
        mismatch.verdict.unfulfilledCriteria.some((criterion: string) => criterion.includes('hash mismatch'))
    );

    // Missing recorded hash line while spec.md exists.
    writeSpecAndPlan({ omitHash: true });
    const missingRun = makeUseCase();
    const missing = await missingRun.useCase.execute({
      issue: 610,
      workspaceDir: root,
      planPath,
      baseRef: 'HEAD',
      reviewOutput: verdictOutput([
        '- SC1: met — `src/a.ts`',
        '- SC2: met — `src/b.ts`'
      ])
    });
    assert.notStrictEqual(missing.verdict.status, 'APPROVED');
    assert.ok(
      missing.verdict.unfulfilledCriteria.some((criterion: string) => criterion.includes('hash mismatch'))
    );

    // Matching hash proceeds with spec criteria included and no mismatch criterion.
    writeSpecAndPlan();
    const matchingRun = makeUseCase();
    const matching = await matchingRun.useCase.execute({
      issue: 610,
      workspaceDir: root,
      planPath,
      baseRef: 'HEAD',
      reviewOutput: verdictOutput([
        '- SC1: met — `src/a.ts`',
        '- SC2: met — `src/b.ts`'
      ])
    });
    assert.ok(matching.taskPrompt.includes('### Spec Criteria (spec.md):'));
    assert.ok(!matching.verdict.unfulfilledCriteria.some((criterion: string) => criterion.includes('hash mismatch')));
  });
});
