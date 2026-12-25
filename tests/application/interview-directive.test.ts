/**
 * codeloop - INTERVIEW next directive (issue #610, TR-5)
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  StateMachine,
  STAGE_INTERVIEW,
  STAGE_PLAN,
  parseInterviewAnswers,
  renderInterviewSpec,
  buildSpecAssumptions
} = require('../../dist/domain');
const { GetNextActionUseCase } = require('../../dist/application');
const { FileConfigRepository, FilePlanGenerator } = require('../../dist/infrastructure');

class StateRepoDouble {
  snapshot: any;
  constructor(snapshot: any) {
    this.snapshot = snapshot;
  }
  async load() {
    return this.snapshot;
  }
  async save(snapshot: any) {
    this.snapshot = snapshot;
  }
  async reset() {
    this.snapshot = null;
  }
  getStateFilePath() {
    return '/fake/tasks/610.json';
  }
}

function makeWorkspace(): { dir: string; planDir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-interview-directive-'));
  const planDir = path.join(dir, 'artifacts', 'plans', '610-interview');
  fs.mkdirSync(planDir, { recursive: true });
  fs.writeFileSync(
    path.join(planDir, 'implementation_plan.md'),
    '# [Implementation] - Interview\n\n## 1. Context & Objectives\n- **Acceptance Criteria:**\n'
  );
  return { dir, planDir };
}

function seedAtInterview(planDir: string) {
  const sm = StateMachine.createInitial({ mode: 'standard', issue: 610 });
  sm.setPlanDir(planDir);
  sm.transition(STAGE_INTERVIEW);
  return sm.toSnapshot();
}

const ANSWER_OBJECT = {
  acceptanceCriteria: ['INTERVIEW returns a human gate until answered'],
  nonGoals: ['interactive prompting'],
  constraints: ['no new subagent role'],
  risks: ['ordering regression'],
  definitionOfDone: ['tests and smoke checks pass']
};

describe('interview next directive (issue #610)', () => {
  function build(planDir: string) {
    const repo = new StateRepoDouble(seedAtInterview(planDir));
    return {
      repo,
      useCase: new GetNextActionUseCase(
        repo,
        new FileConfigRepository(),
        new FilePlanGenerator()
      )
    };
  }

  test('next returns a human_gate at INTERVIEW until spec answers are recorded', async () => {
    // No spec yet -> human gate naming all five categories and the answer command.
    {
      const { dir, planDir } = makeWorkspace();
      try {
        const { useCase } = build(planDir);
        const next = await useCase.execute({ issue: 610, workspaceDir: dir });
        assert.strictEqual(next.actionType, 'human_gate');
        assert.strictEqual(next.currentStage, STAGE_INTERVIEW);
        assert.strictEqual(next.nextStage, STAGE_PLAN);
        for (const category of [
          'acceptance-criteria',
          'non-goals',
          'constraints',
          'risks',
          'definition-of-done'
        ]) {
          assert.ok(next.description.includes(category), `description must list ${category}`);
        }
        assert.ok(next.description.includes('codeloop interview'));
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    // Partial/blank spec is still a human gate.
    {
      const { dir, planDir } = makeWorkspace();
      try {
        const partial = [
          '# [Spec] - Partial',
          '',
          '## Answers',
          '### acceptance-criteria',
          '- one criterion',
          '',
          '## Criteria',
          '- **SC1:** one criterion',
          ''
        ].join('\n');
        fs.writeFileSync(path.join(planDir, 'spec.md'), partial);
        const { useCase } = build(planDir);
        const next = await useCase.execute({ issue: 610, workspaceDir: dir });
        assert.strictEqual(next.actionType, 'human_gate');
        assert.strictEqual(next.currentStage, STAGE_INTERVIEW);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    // Complete answered spec -> advance to PLAN with a transition command.
    {
      const { dir, planDir } = makeWorkspace();
      try {
        const spec = renderInterviewSpec({
          issue: 610,
          title: 'Interview',
          answers: parseInterviewAnswers(ANSWER_OBJECT),
          mode: 'interview'
        });
        fs.writeFileSync(path.join(planDir, 'spec.md'), spec);
        const { useCase } = build(planDir);
        const next = await useCase.execute({ issue: 610, workspaceDir: dir });
        assert.strictEqual(next.actionType, 'advance');
        assert.strictEqual(next.nextStage, STAGE_PLAN);
        assert.ok(
          `${next.description} ${next.humanSummary}`.includes('codeloop transition PLAN'),
          `advance must name the transition command: ${next.description}`
        );
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    // Complete yolo ASSUMPTIONS spec also advances.
    {
      const { dir, planDir } = makeWorkspace();
      try {
        const spec = renderInterviewSpec({
          issue: 610,
          title: 'Interview',
          answers: buildSpecAssumptions({ issue: 610, title: 'Interview' }),
          mode: 'yolo'
        });
        fs.writeFileSync(path.join(planDir, 'spec.md'), spec);
        const { useCase } = build(planDir);
        const next = await useCase.execute({ issue: 610, workspaceDir: dir });
        assert.strictEqual(next.actionType, 'advance');
        assert.strictEqual(next.nextStage, STAGE_PLAN);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });
});
