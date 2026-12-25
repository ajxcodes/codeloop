const { test, describe, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { FileConfigRepository, DEFAULT_CONFIG } = require('../../dist/infrastructure');
const { ValidationError } = require('../../dist/domain');

const SANDBOXES: string[] = [];

afterEach(() => {
  for (const dir of SANDBOXES) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  SANDBOXES.length = 0;
});

function makePhaseSandbox(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-config-phase-'));
  SANDBOXES.push(dir);
  fs.mkdirSync(path.join(dir, '.codeloop'), { recursive: true });
  return dir;
}

function writeConfig(dir: string, config: unknown): void {
  fs.writeFileSync(
    path.join(dir, '.codeloop', 'config.json'),
    `${JSON.stringify(config, null, 2)}\n`,
    'utf8'
  );
}

describe('FileConfigRepository phase.execution normalization (issue #612)', () => {
  test('exposes resolved phase.execution defaults when no phase block is configured', () => {
    const dir = makePhaseSandbox();
    const loaded = new FileConfigRepository().loadConfig({ cwd: dir });
    assert.strictEqual(loaded.phase.execution.mode, 'serial');
    assert.strictEqual(loaded.phase.execution.maxConcurrentIssues, 1);
    assert.strictEqual(loaded.phase.execution.maxConcurrentSubagents, 4);
    assert.strictEqual(loaded.phase.execution.tokenBudget, 150000);
    assert.strictEqual(loaded.phase.execution.onBudgetExhausted, 'stop_new_dispatches');
    assert.strictEqual(loaded.phase.execution.leaseTtlSeconds, 120);
    assert.strictEqual(loaded.phase.execution.heartbeatSeconds, 30);
    assert.strictEqual(loaded.phase.execution.eventsFile, '.codeloop/swarm.events.jsonl');
    assert.strictEqual(loaded.phase.execution.checkpointRoot, '.codeloop/swarm');
    assert.deepStrictEqual([...loaded.phase.execution.waves], []);
    assert.deepStrictEqual([...loaded.phase.execution.serialGroups], []);
    assert.deepStrictEqual(loaded.phase, DEFAULT_CONFIG.phase);
  });

  test('resolves configured execution values and falls back to circuitBreakers budgets', () => {
    const dir = makePhaseSandbox();
    writeConfig(dir, {
      circuitBreakers: {
        maxConcurrentSubagents: 3,
        tokenBudgetThreshold: 12345,
        leaseTtlSeconds: 150
      },
      phase: {
        execution: {
          mode: 'hybrid',
          maxConcurrentIssues: 2,
          maxConcurrentSubagents: 2,
          tokenBudget: null,
          onBudgetExhausted: 'pause_for_human',
          heartbeatSeconds: 20,
          eventsFile: 'state/events.jsonl',
          checkpointRoot: 'state/runs',
          waves: [[612], [613]],
          serialGroups: [[612, 613]]
        }
      }
    });
    const loaded = new FileConfigRepository().loadConfig({ cwd: dir });
    assert.strictEqual(loaded.phase.execution.mode, 'hybrid');
    assert.strictEqual(loaded.phase.execution.maxConcurrentIssues, 2);
    assert.strictEqual(loaded.phase.execution.maxConcurrentSubagents, 2);
    assert.strictEqual(loaded.phase.execution.tokenBudget, 12345);
    assert.strictEqual(loaded.phase.execution.onBudgetExhausted, 'pause_for_human');
    assert.strictEqual(loaded.phase.execution.leaseTtlSeconds, 150);
    assert.strictEqual(loaded.phase.execution.heartbeatSeconds, 20);
    assert.strictEqual(loaded.phase.execution.eventsFile, 'state/events.jsonl');
    assert.strictEqual(loaded.phase.execution.checkpointRoot, 'state/runs');
    assert.deepStrictEqual(
      loaded.phase.execution.waves.map((group: readonly number[]) => [...group]),
      [[612], [613]]
    );
  });

  test('rejects invalid phase configuration fail-closed with field-named errors', () => {
    const cases: Array<[unknown, RegExp]> = [
      [
        { phase: { execution: { maxConcurrentSubagents: 9 } }, circuitBreakers: { maxConcurrentSubagents: 4 } },
        /maxConcurrentSubagents/
      ],
      [{ phase: { execution: { mode: 'parallel' } } }, /mode/],
      [{ phase: { execution: { onBudgetExhausted: 'warn' } } }, /onBudgetExhausted/],
      [{ phase: { execution: { tokenBudget: -5 } } }, /tokenBudget/],
      [{ phase: { execution: { leaseTtlSeconds: 10, heartbeatSeconds: 10 } } }, /heartbeatSeconds/],
      [{ phase: { execution: { eventsFile: '../outside.jsonl' } } }, /eventsFile/],
      [{ phase: { execution: { checkpointRoot: '/absolute' } } }, /checkpointRoot/],
      [{ phase: { unknown: {} } }, /phase\.unknown/],
      [{ phase: { execution: { unknown: true } } }, /Unknown field/],
      [{ phase: { execution: { waves: [[0]] } } }, /waves/],
      [{ phase: { execution: { serialGroups: [[612, 612]] } } }, /serialGroups/]
    ];
    for (const [config, pattern] of cases) {
      const dir = makePhaseSandbox();
      writeConfig(dir, config);
      assert.throws(
        () => new FileConfigRepository().loadConfig({ cwd: dir }),
        (err: any) => err instanceof ValidationError && pattern.test(err.message),
        JSON.stringify(config)
      );
    }
  });

  test('config.default.json ships phase.execution defaults', () => {
    const shipped = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, '..', '..', 'config.default.json'), 'utf8')
    );
    assert.strictEqual(shipped.phase.execution.mode, 'serial');
    assert.strictEqual(shipped.phase.execution.eventsFile, '.codeloop/swarm.events.jsonl');
    assert.strictEqual(shipped.phase.execution.checkpointRoot, '.codeloop/swarm');
  });
});
