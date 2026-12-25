const { test, describe } = require('node:test');
const assert = require('node:assert');

const {
  ValidationError,
  SWARM_EXECUTION_MODES,
  SWARM_BUDGET_ACTIONS,
  DEFAULT_SWARM_EVENTS_FILE,
  DEFAULT_SWARM_CHECKPOINT_ROOT,
  resolveSwarmExecutionConfig,
  validateSwarmExecutionConfig
} = require('../../dist/domain');

describe('swarm execution config (issue #612)', () => {
  test('SW1: phase.execution defaults and validation reject out-of-range concurrency and invalid budget actions', () => {
    const resolved = resolveSwarmExecutionConfig({});
    assert.strictEqual(resolved.mode, 'serial');
    assert.strictEqual(resolved.maxConcurrentIssues, 1);
    assert.strictEqual(resolved.maxConcurrentSubagents, 4);
    assert.strictEqual(resolved.tokenBudget, 150000);
    assert.strictEqual(resolved.onBudgetExhausted, 'stop_new_dispatches');
    assert.strictEqual(resolved.leaseTtlSeconds, 120);
    assert.strictEqual(resolved.heartbeatSeconds, 30);
    assert.strictEqual(resolved.eventsFile, DEFAULT_SWARM_EVENTS_FILE);
    assert.strictEqual(resolved.checkpointRoot, DEFAULT_SWARM_CHECKPOINT_ROOT);
    assert.deepStrictEqual([...resolved.waves], []);
    assert.deepStrictEqual([...resolved.serialGroups], []);

    assert.deepStrictEqual([...SWARM_EXECUTION_MODES], ['serial', 'swarm', 'hybrid']);
    assert.deepStrictEqual([...SWARM_BUDGET_ACTIONS], [
      'stop_new_dispatches',
      'pause_for_human',
      'abort'
    ]);
    assert.throws(
      () =>
        resolveSwarmExecutionConfig({
          phase: { execution: { maxConcurrentSubagents: 5 } },
          circuitBreakers: { maxConcurrentSubagents: 4 }
        }),
      ValidationError
    );
  });

  test('tokenBudget, leaseTtlSeconds and maxConcurrentSubagents fall back to circuit breakers', () => {
    const resolved = resolveSwarmExecutionConfig({
      phase: { execution: { mode: 'swarm', maxConcurrentIssues: 2, maxConcurrentSubagents: 2, tokenBudget: null } },
      circuitBreakers: { maxConcurrentSubagents: 4, tokenBudgetThreshold: 150000, leaseTtlSeconds: 120 }
    });
    assert.strictEqual(resolved.mode, 'swarm');
    assert.strictEqual(resolved.maxConcurrentIssues, 2);
    assert.strictEqual(resolved.tokenBudget, 150000);
    assert.strictEqual(resolved.leaseTtlSeconds, 120);
    assert.strictEqual(resolved.eventsFile, '.codeloop/swarm.events.jsonl');
    assert.strictEqual(resolved.checkpointRoot, '.codeloop/swarm');

    const fallbackCaps = resolveSwarmExecutionConfig({
      circuitBreakers: { maxConcurrentSubagents: 3, tokenBudgetThreshold: 5000, leaseTtlSeconds: 90 }
    });
    assert.strictEqual(fallbackCaps.maxConcurrentSubagents, 3);
    assert.strictEqual(fallbackCaps.tokenBudget, 5000);
    assert.strictEqual(fallbackCaps.leaseTtlSeconds, 90);
    assert.strictEqual(fallbackCaps.heartbeatSeconds, 30);
  });

  test('rejects out-of-range concurrency and invalid budget actions with field-named ValidationError', () => {
    assert.throws(
      () =>
        resolveSwarmExecutionConfig({
          phase: { execution: { maxConcurrentSubagents: 5 } },
          circuitBreakers: { maxConcurrentSubagents: 4 }
        }),
      (err: any) => err instanceof ValidationError && /maxConcurrentSubagents/.test(err.message)
    );
    assert.throws(
      () => validateSwarmExecutionConfig({ maxConcurrentIssues: 0 }),
      (err: any) => err instanceof ValidationError && /maxConcurrentIssues/.test(err.message)
    );
    assert.throws(
      () => validateSwarmExecutionConfig({ mode: 'parallel' }),
      /mode/
    );
    assert.throws(
      () => validateSwarmExecutionConfig({ onBudgetExhausted: 'warn' }),
      /onBudgetExhausted/
    );
    assert.throws(
      () => validateSwarmExecutionConfig({ tokenBudget: -1 }),
      /tokenBudget/
    );
    assert.throws(
      () => validateSwarmExecutionConfig({ tokenBudget: Number.POSITIVE_INFINITY }),
      /tokenBudget/
    );
    assert.throws(
      () => validateSwarmExecutionConfig({ leaseTtlSeconds: 0 }),
      /leaseTtlSeconds/
    );
    assert.throws(
      () => validateSwarmExecutionConfig({ heartbeatSeconds: 120, leaseTtlSeconds: 120 }),
      /heartbeatSeconds/
    );
    assert.throws(
      () => validateSwarmExecutionConfig({ unknownKnob: true }),
      /Unknown field/
    );
  });

  test('rejects unsafe paths and malformed waves or serialGroups', () => {
    assert.throws(() => validateSwarmExecutionConfig({ eventsFile: '../escape.jsonl' }), /eventsFile/);
    assert.throws(() => validateSwarmExecutionConfig({ eventsFile: '/abs/events.jsonl' }), /eventsFile/);
    assert.throws(() => validateSwarmExecutionConfig({ eventsFile: 'C:/events.jsonl' }), /eventsFile/);
    assert.throws(() => validateSwarmExecutionConfig({ checkpointRoot: 'a/../b' }), /checkpointRoot/);
    assert.throws(() => validateSwarmExecutionConfig({ waves: [[]] }), /waves/);
    assert.throws(() => validateSwarmExecutionConfig({ serialGroups: [[612, 612]] }), /serialGroups/);
    assert.throws(() => validateSwarmExecutionConfig({ waves: [[0]] }), /waves/);
    assert.throws(() => validateSwarmExecutionConfig({ waves: 'nope' }), /waves/);
  });

  test('accepts valid waves and serialGroups', () => {
    const resolved = validateSwarmExecutionConfig({
      waves: [[612], [613, 614]],
      serialGroups: [[612, 613]],
      eventsFile: 'state/swarm.jsonl',
      checkpointRoot: 'state/swarm-runs'
    });
    assert.deepStrictEqual(
      resolved.waves.map((group: readonly number[]) => [...group]),
      [[612], [613, 614]]
    );
    assert.deepStrictEqual(
      resolved.serialGroups.map((group: readonly number[]) => [...group]),
      [[612, 613]]
    );
    assert.strictEqual(resolved.eventsFile, 'state/swarm.jsonl');
    assert.strictEqual(resolved.checkpointRoot, 'state/swarm-runs');
  });
});
