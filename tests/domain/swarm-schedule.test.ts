const { test, describe } = require('node:test');
const assert = require('node:assert');

const {
  computeSwarmSchedule,
  extractIssueDependencies,
  swarmRunKey,
  SWARM_RUN_KEY_MAX_LENGTH
} = require('../../dist/domain');

function baseInput(overrides: Record<string, unknown> = {}): any {
  return {
    issues: [
      { number: 612, state: 'OPEN', dependsOn: [] },
      { number: 613, state: 'OPEN', dependsOn: [] }
    ],
    completed: [],
    active: [],
    mode: 'swarm',
    maxConcurrentIssues: 2,
    maxConcurrentSubagents: 2,
    waves: [],
    serialGroups: [],
    ...overrides
  };
}

describe('swarm scheduling (issue #612)', () => {
  test('SW2: swarm scheduler respects capacity, dependency barriers, waves, and serial groups', () => {
    const decision = computeSwarmSchedule(
      baseInput({
        issues: [
          { number: 612, state: 'OPEN', dependsOn: [] },
          { number: 613, state: 'OPEN', dependsOn: [] },
          { number: 614, state: 'OPEN', dependsOn: [] }
        ]
      })
    );
    assert.deepStrictEqual(decision.ready, [612, 613]);
    assert.strictEqual(decision.ready.includes(614), false);
    assert.strictEqual(decision.effectiveCapacity, 2);
    assert.deepStrictEqual(
      decision.blocked.find((entry: any) => entry.issue === 614).reasons,
      ['capacity']
    );

    const basic = computeSwarmSchedule(baseInput());
    assert.deepStrictEqual(basic.ready, [612, 613]);

    const dependency = computeSwarmSchedule(
      baseInput({
        issues: [
          { number: 612, dependsOn: [] },
          { number: 613, dependsOn: [612] }
        ]
      })
    );
    assert.deepStrictEqual(dependency.ready, [612]);
    assert.deepStrictEqual(
      dependency.blocked.find((entry: any) => entry.issue === 613).reasons,
      ['dependency']
    );

    const waves = computeSwarmSchedule(
      baseInput({ waves: [[612], [613]] })
    );
    assert.deepStrictEqual(waves.ready, [612]);
    assert.deepStrictEqual(
      waves.blocked.find((entry: any) => entry.issue === 613).reasons,
      ['wave']
    );

    const serialGroups = computeSwarmSchedule(
      baseInput({ serialGroups: [[612, 613]] })
    );
    assert.deepStrictEqual(serialGroups.ready, [612]);
    assert.deepStrictEqual(
      serialGroups.blocked.find((entry: any) => entry.issue === 613).reasons,
      ['serial_group']
    );

    const activeSerialGroup = computeSwarmSchedule(
      baseInput({ active: [612], serialGroups: [[612, 613]] })
    );
    assert.deepStrictEqual(activeSerialGroup.ready, []);
    assert.strictEqual(activeSerialGroup.effectiveCapacity, 1);
  });

  test('serial mode forces capacity one and active subagents cap remaining capacity', () => {
    const serial = computeSwarmSchedule(baseInput({ mode: 'serial' }));
    assert.deepStrictEqual(serial.ready, [612]);
    assert.strictEqual(serial.effectiveCapacity, 1);

    const capped = computeSwarmSchedule(
      baseInput({ active: [999], maxConcurrentSubagents: 2, maxConcurrentIssues: 2 })
    );
    assert.strictEqual(capped.effectiveCapacity, 1);
    assert.deepStrictEqual(capped.ready, [612]);

    const full = computeSwarmSchedule(
      baseInput({ active: [998, 999], maxConcurrentSubagents: 2, maxConcurrentIssues: 2 })
    );
    assert.strictEqual(full.effectiveCapacity, 0);
    assert.deepStrictEqual(full.ready, []);
  });

  test('dependency parser handles Depends on, Blocked by and Requires lines', () => {
    const body = [
      'Depends on #3',
      'Blocked by: #2, #1',
      'Requires #4 and #5',
      'Depends on #1, #612'
    ].join('\n');
    assert.deepStrictEqual(extractIssueDependencies(body, 612), [1, 2, 3, 4, 5]);
    assert.deepStrictEqual(extractIssueDependencies('No dependencies here', 612), []);
  });

  test('serialized merge candidate exposes only the earliest completed issue once earlier queue issues are merged', () => {
    const bothCompleted = computeSwarmSchedule(
      baseInput({
        issues: [
          { number: 612, state: 'OPEN', dependsOn: [] },
          { number: 613, state: 'OPEN', dependsOn: [] }
        ],
        completed: [612, 613]
      })
    );
    assert.strictEqual(bothCompleted.serializedMergeCandidate, 612);
    assert.strictEqual(bothCompleted.mergeReady, true);

    const firstMerged = computeSwarmSchedule(
      baseInput({
        issues: [
          { number: 612, state: 'CLOSED', dependsOn: [] },
          { number: 613, state: 'OPEN', dependsOn: [] }
        ],
        completed: [613]
      })
    );
    assert.strictEqual(firstMerged.serializedMergeCandidate, 613);
    assert.strictEqual(firstMerged.mergeReady, true);

    const laterOnly = computeSwarmSchedule(
      baseInput({
        issues: [
          { number: 612, state: 'OPEN', dependsOn: [] },
          { number: 613, state: 'OPEN', dependsOn: [] }
        ],
        completed: [613]
      })
    );
    assert.strictEqual(laterOnly.serializedMergeCandidate, null);
    assert.strictEqual(laterOnly.mergeReady, false);
  });

  test('swarmRunKey is deterministic, filesystem-safe and bounded', () => {
    const byNumber = swarmRunKey({ number: 612, title: 'Swarm Smoke!' });
    assert.strictEqual(byNumber, 'm612-swarm-smoke');
    assert.strictEqual(swarmRunKey({ number: 612, title: 'Swarm Smoke!' }), byNumber);
    assert.match(byNumber, /^[a-z0-9._-]+$/);

    const byPhase = swarmRunKey({ number: 612, title: 'Phase Run' }, 'phase-612');
    assert.ok(byPhase.startsWith('p'));
    assert.ok(byPhase.includes('phase-612'));

    const hashed = swarmRunKey({ number: null, title: 'No Number Milestone' });
    assert.match(hashed, /^m[0-9a-f]{8}-no-number-milestone$/);

    const longKey = swarmRunKey({ number: 612, title: 'Very '.repeat(100) + 'Long Title' });
    assert.ok(longKey.length <= SWARM_RUN_KEY_MAX_LENGTH);
    assert.ok(!longKey.includes('/'));
  });
});
