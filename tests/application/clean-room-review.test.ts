/**
 * codeloop - Clean-room review enforcement tests (issue #614)
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');

const { RunReviewUseCase } = require('../../dist/application');
const { DEFAULT_CONFIG } = require('../../dist/infrastructure');
const {
  CleanRoomPolicy,
  StateMachine,
  STAGE_DISCOVERY,
  STAGE_PLAN,
  STAGE_APPROVAL,
  STAGE_IMPLEMENT,
  STAGE_QUALITY_GATE,
  STAGE_REVIEW,
  STAGE_COMMIT,
  MODE_STANDARD,
  REVIEW_SOURCE_REVIEWER_OUTPUT_ESCALATED_CLEAN_ROOM
} = require('../../dist/domain');

class StateRepositoryDouble {
  public savedSnapshot: any;
  public events: any[];

  constructor(snapshot: any) {
    this.savedSnapshot = snapshot;
    this.events = [];
  }

  async load(): Promise<any> {
    return this.savedSnapshot;
  }

  async save(snapshot: any): Promise<void> {
    this.savedSnapshot = snapshot;
  }

  async reset(): Promise<void> {
    this.savedSnapshot = null;
  }

  getStateFilePath(): string {
    return '/fake/state.json';
  }

  appendEvent(input: any): any {
    this.events.push(input);
    return { ...input, seq: this.events.length };
  }
}

class ConfigRepositoryDouble {
  loadConfig(): any {
    return DEFAULT_CONFIG;
  }

  resolveModel(role: string): any {
    return { role, configured: 'flash', tier: 'flash', apiModel: 'gemini-3.5-flash' };
  }

  mapModelToTier(): any {
    return 'flash';
  }
}

class PlanGeneratorDouble {
  resolvePlanFile(): any {
    return null;
  }

  readPlanDocument(): string {
    return '';
  }

  updateSummaryLog(): boolean {
    return true;
  }
}

function makeSnapshot({ cleanRoom = true }: { cleanRoom?: boolean } = {}) {
  const sm = StateMachine.createInitial({
    issue: 614,
    mode: MODE_STANDARD,
    baseBranch: 'main'
  });
  sm.transition(STAGE_DISCOVERY);
  sm.transition(STAGE_PLAN);
  sm.transition(STAGE_APPROVAL);
  sm.transition(STAGE_IMPLEMENT);
  sm.transition(STAGE_QUALITY_GATE);
  sm.transition(STAGE_REVIEW);
  if (cleanRoom) {
    sm.setCleanRoomPolicy(
      CleanRoomPolicy.fromLists({
        allowedInputs: ['specs/spec.md'],
        forbiddenPaths: ['reference-src/**']
      })
    );
  }
  return sm.toSnapshot();
}

function makeUseCase(snapshot: any) {
  const stateRepo = new StateRepositoryDouble(snapshot);
  const useCase = new RunReviewUseCase(
    stateRepo,
    new ConfigRepositoryDouble(),
    new PlanGeneratorDouble()
  );
  return { stateRepo, useCase };
}

const APPROVED_BLOCK = `REVIEW_STATUS: APPROVED
REVIEW_SUMMARY: Looks good.
UNFULFILLED_AC:
- None
REMEDIATION_GUIDANCE:
- None
`;

const APPROVED_WITH_VIOLATION = `${APPROVED_BLOCK}CLEAN_ROOM_VIOLATION: reference-src/parser.ts | copied into src/reimpl.ts
`;

const CHANGES_WITH_VIOLATION = `REVIEW_STATUS: CHANGES_REQUESTED
REVIEW_SUMMARY: Needs work.
UNFULFILLED_AC:
- Something is missing
REMEDIATION_GUIDANCE:
- Fix it
CLEAN_ROOM_VIOLATION: reference-src/parser.ts | copied into src/reimpl.ts
`;

describe('Clean-room review enforcement (issue #614)', () => {
  test('reviewer-reported clean-room violation forces CHANGES_REQUESTED and records CLEAN_ROOM_VIOLATION', async () => {
    const { stateRepo, useCase } = makeUseCase(makeSnapshot());
    const result = await useCase.execute({
      issue: 614,
      reviewOutput: APPROVED_WITH_VIOLATION,
      workspaceDir: '/repo'
    });

    assert.strictEqual(result.passed, false);
    assert.strictEqual(result.verdict.status, 'CHANGES_REQUESTED');
    assert.strictEqual(result.reviewerVerdict, 'APPROVED');
    assert.strictEqual(result.reviewSource, REVIEW_SOURCE_REVIEWER_OUTPUT_ESCALATED_CLEAN_ROOM);
    assert.strictEqual(result.reviewSource, 'reviewer-output+clean-room-violation-escalation');
    assert.deepStrictEqual(result.cleanRoomViolations, [
      { path: 'reference-src/parser.ts', evidence: 'copied into src/reimpl.ts' }
    ]);

    assert.ok(
      result.verdict.unfulfilledCriteria.some(
        (item: string) =>
          item.includes('CLEAN_ROOM_VIOLATION') && item.includes('reference-src/parser.ts')
      )
    );
    assert.ok(
      result.verdict.remediationGuidance.some(
        (item: string) =>
          item.includes('CLEAN_ROOM_VIOLATION') && item.includes('reference-src/parser.ts')
      )
    );

    assert.strictEqual(result.stateMachine.currentStage, STAGE_IMPLEMENT);
    const reviewEntries = result.stateMachine.history.filter(
      (entry: any) => entry.stage === STAGE_REVIEW
    );
    const metadata = reviewEntries[reviewEntries.length - 1].metadata;
    assert.strictEqual(metadata.reviewVerdict, 'CHANGES_REQUESTED');
    assert.strictEqual(metadata.reviewerVerdict, 'APPROVED');
    assert.ok(Array.isArray(metadata.cleanRoomViolations));
    assert.strictEqual(metadata.cleanRoomViolations[0].path, 'reference-src/parser.ts');

    const violationEvents = stateRepo.events.filter(
      (event: any) => event.type === 'CLEAN_ROOM_VIOLATION'
    );
    assert.strictEqual(violationEvents.length, 1);
    assert.strictEqual(violationEvents[0].payload.path, 'reference-src/parser.ts');
    assert.strictEqual(
      violationEvents[0].payload.evidence,
      'copied into src/reimpl.ts'
    );
  });

  test('clean-room review without violations and non-clean-room runs keep existing verdicts', async () => {
    // Clean-room enabled, no marker: APPROVED stays APPROVED.
    {
      const { stateRepo, useCase } = makeUseCase(makeSnapshot({ cleanRoom: true }));
      const result = await useCase.execute({
        issue: 614,
        reviewOutput: APPROVED_BLOCK,
        workspaceDir: '/repo'
      });
      assert.strictEqual(result.verdict.status, 'APPROVED');
      assert.strictEqual(result.passed, true);
      assert.deepStrictEqual(result.cleanRoomViolations, []);
      assert.strictEqual(
        stateRepo.events.filter((event: any) => event.type === 'CLEAN_ROOM_VIOLATION').length,
        0
      );
      assert.strictEqual(result.stateMachine.currentStage, STAGE_COMMIT);
    }

    // No clean-room policy, marker present: APPROVED stays APPROVED, no event.
    {
      const { stateRepo, useCase } = makeUseCase(makeSnapshot({ cleanRoom: false }));
      const result = await useCase.execute({
        issue: 614,
        reviewOutput: APPROVED_WITH_VIOLATION,
        workspaceDir: '/repo'
      });
      assert.strictEqual(result.verdict.status, 'APPROVED');
      assert.strictEqual(result.passed, true);
      assert.deepStrictEqual(result.cleanRoomViolations, []);
      assert.strictEqual(
        stateRepo.events.filter((event: any) => event.type === 'CLEAN_ROOM_VIOLATION').length,
        0
      );
    }

    // Reviewer already requested changes AND reported a violation: still recorded.
    {
      const { stateRepo, useCase } = makeUseCase(makeSnapshot({ cleanRoom: true }));
      const result = await useCase.execute({
        issue: 614,
        reviewOutput: CHANGES_WITH_VIOLATION,
        workspaceDir: '/repo'
      });
      assert.strictEqual(result.verdict.status, 'CHANGES_REQUESTED');
      assert.strictEqual(result.passed, false);
      assert.strictEqual(result.cleanRoomViolations.length, 1);
      assert.strictEqual(result.cleanRoomViolations[0].path, 'reference-src/parser.ts');
      assert.strictEqual(
        stateRepo.events.filter((event: any) => event.type === 'CLEAN_ROOM_VIOLATION').length,
        1
      );
    }
  });
});
