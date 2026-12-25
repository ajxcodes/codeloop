const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('node:child_process');

const { StateMachine } = require('../../dist/domain');
const {
  CLI_DOCUMENTED_COMMANDS,
  STATE_MUTATING_COMMANDS
} = require('../../dist/domain');
const {
  KNOWN_LONG_FLAGS,
  KNOWN_CLI_FLAGS,
  COMMAND_CAPABILITIES
} = require('../../dist/presentation/cli-flags');
const { parseArguments, printHelp } = require('../../dist/presentation/cli');
const {
  MCP_UNEXPOSED_CLI_FLAGS,
  buildMcpSchemaSnapshot
} = require('../../dist/presentation/mcp');

const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
const BIN = path.join(PROJECT_ROOT, 'bin', 'codeloop.js');
const FIXTURE_PATH = path.join(PROJECT_ROOT, 'tests', 'fixtures', 'mcp-tool-schemas.json');

const CONFIG = {
  models: { ingester: 'flash_lite' },
  ingest: {
    enabled: true,
    sources: [
      { name: 'slack', type: 'mcp', server: 'slack', prompt: 'Find threads for {{issue}}' },
      { name: 'sentry-logs', type: 'cli', command: 'cat data.json', prompt: 'Distill logs' }
    ]
  }
};

function makeWorkspace(options: { stage?: string } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-cli-ingest-'));
  fs.mkdirSync(path.join(dir, '.codeloop'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.codeloop', 'config.json'), JSON.stringify(CONFIG));
  fs.writeFileSync(path.join(dir, 'data.json'), 'hello\n');
  const planDir = path.join(dir, 'artifacts', 'plans', '609-cli');
  fs.mkdirSync(planDir, { recursive: true });
  fs.writeFileSync(path.join(planDir, 'CodeLoop Summary.md'), '# CodeLoop Execution Summary\n');
  const sm = StateMachine.createInitial({ mode: 'plan', issue: 609 });
  sm.setPlanDir('artifacts/plans/609-cli');
  sm.transition(options.stage ?? 'INGEST', { ingestNextStage: 'DISCOVERY' });
  const taskFile = path.join(dir, '.agyloop', 'tasks', '609.json');
  fs.mkdirSync(path.dirname(taskFile), { recursive: true });
  fs.writeFileSync(taskFile, JSON.stringify(sm.toSnapshot()));
  return { dir, planDir, taskFile };
}

function runCli(dir: string, args: string[], options: { input?: string; env?: Record<string, string> } = {}) {
  const res = spawnSync(process.execPath, [BIN, ...args], {
    cwd: dir,
    encoding: 'utf8',
    input: options.input,
    env: {
      ...process.env,
      AGY_SUBAGENT: '',
      HOME: path.join(dir, '.home'),
      ...(options.env ?? {})
    }
  });
  return { code: res.status ?? 1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

describe('ingest CLI surface (issue #609)', () => {
  test('codeloop ingest records and lists sources with JSON, dry-run, refusal, and subagent guard semantics', () => {
    // List mode, record mode, refusals and dry-run on one workspace.
    {
      const { dir, planDir, taskFile } = makeWorkspace();
      try {
        const listed = runCli(dir, ['ingest', '--issue', '609', '--json']);
        assert.strictEqual(listed.code, 0, listed.stderr);
        const listJson = JSON.parse(listed.stdout);
        assert.strictEqual(listJson.dryRun, true);
        assert.strictEqual(listJson.currentStage, 'INGEST');
        assert.deepStrictEqual(
          listJson.sources.map((s: any) => [s.name, s.status]),
          [
            ['slack', 'PENDING'],
            ['sentry-logs', 'PENDING']
          ]
        );

        const recorded = runCli(
          dir,
          [
            'ingest',
            '--issue',
            '609',
            '--ingest-source',
            'slack',
            '--ingest-status',
            'COMPLETED',
            '--digest-file',
            '-',
            '--title',
            'CLI Test',
            '--json'
          ],
          { input: '# Slack digest\n\nDecision: ship.\n' }
        );
        assert.strictEqual(recorded.code, 0, recorded.stderr);
        const recordedJson = JSON.parse(recorded.stdout);
        assert.strictEqual(recordedJson.dryRun, false);
        assert.strictEqual(recordedJson.recorded, true);
        assert.ok(
          fs.existsSync(path.join(planDir, '[Ingest - slack] - CLI Test.md')),
          'digest file must be written'
        );
        const afterRecord = JSON.parse(fs.readFileSync(taskFile, 'utf8'));
        assert.strictEqual(
          afterRecord.ingestSources.find((s: any) => s.name === 'slack').status,
          'COMPLETED'
        );

        // FAILED without --reason exits 1 and changes nothing.
        const stateBeforeFail = fs.readFileSync(taskFile, 'utf8');
        const failed = runCli(dir, [
          'ingest',
          '--issue',
          '609',
          '--ingest-source',
          'sentry-logs',
          '--ingest-status',
          'FAILED',
          '--json'
        ]);
        assert.strictEqual(failed.code, 1);
        assert.strictEqual(fs.readFileSync(taskFile, 'utf8'), stateBeforeFail);

        // Dry-run exits 0, prints dry-run marker, writes nothing.
        const dryJson = runCli(
          dir,
          [
            'ingest',
            '--issue',
            '609',
            '--ingest-source',
            'sentry-logs',
            '--ingest-status',
            'COMPLETED',
            '--digest-file',
            '-',
            '--title',
            'Dry',
            '--dry-run',
            '--json'
          ],
          { input: '# Dry digest\n' }
        );
        assert.strictEqual(dryJson.code, 0, dryJson.stderr);
        const dryPayload = JSON.parse(dryJson.stdout);
        assert.strictEqual(dryPayload.dryRun, true);
        assert.match(dryPayload.message, /dry-run/i);
        assert.strictEqual(fs.readFileSync(taskFile, 'utf8'), stateBeforeFail);
        assert.ok(!fs.existsSync(path.join(planDir, '[Ingest - sentry-logs] - Dry.md')));

        const dryHuman = runCli(
          dir,
          [
            'ingest',
            '--issue',
            '609',
            '--ingest-source',
            'sentry-logs',
            '--ingest-status',
            'SKIPPED',
            '--dry-run'
          ]
        );
        assert.strictEqual(dryHuman.code, 0, dryHuman.stderr);
        assert.ok(dryHuman.stdout.includes('[dry-run]'));
        assert.ok(dryHuman.stdout.includes('Nothing was written.'));
        assert.strictEqual(fs.readFileSync(taskFile, 'utf8'), stateBeforeFail);

        // Unknown source refused, zero writes.
        const unknown = runCli(dir, [
          'ingest',
          '--issue',
          '609',
          '--ingest-source',
          'unknown',
          '--ingest-status',
          'SKIPPED'
        ]);
        assert.strictEqual(unknown.code, 1);
        assert.strictEqual(fs.readFileSync(taskFile, 'utf8'), stateBeforeFail);

        // Flag scoping and valueless flags.
        const scoped = runCli(dir, ['status', '--ingest-source', 'slack']);
        assert.strictEqual(scoped.code, 1);
        assert.match(scoped.stderr, /--ingest-source.*only supported by ingest/);

        const noIngestScoped = runCli(dir, ['ingest', '--issue', '609', '--no-ingest']);
        assert.strictEqual(noIngestScoped.code, 1);
        assert.match(noIngestScoped.stderr, /--no-ingest.*only supported by plan\/implement\/yolo/);

        for (const args of [
          ['plan', '--no-ingest'],
          ['implement', '--no-ingest'],
          ['yolo', '--no-ingest'],
          ['--no-ingest']
        ]) {
          const parsed = parseArguments(args);
          assert.strictEqual(parsed.options.noIngest, true, `${args.join(' ')} must parse --no-ingest`);
          assert.deepStrictEqual([...parsed.unknownFlags], []);
        }

        const valuelessSource = runCli(dir, [
          'ingest',
          '--issue',
          '609',
          '--ingest-source',
          '--ingest-status',
          'COMPLETED'
        ]);
        assert.strictEqual(valuelessSource.code, 1);
        assert.match(valuelessSource.stderr, /--ingest-source.*without a value/);

        const valuelessDigest = runCli(dir, [
          'ingest',
          '--issue',
          '609',
          '--ingest-source',
          'slack',
          '--ingest-status',
          'COMPLETED',
          '--digest-file'
        ]);
        assert.strictEqual(valuelessDigest.code, 1);
        assert.match(valuelessDigest.stderr, /--digest-file.*without a value/);

        // AGY_SUBAGENT=1 refuses ingest with the root-mutation message.
        const subagent = runCli(dir, ['ingest', '--issue', '609'], {
          env: { AGY_SUBAGENT: '1' }
        });
        assert.strictEqual(subagent.code, 1);
        assert.ok(subagent.stderr.includes('Subagents are not permitted'));
        assert.ok(subagent.stderr.includes('Zero Direct Root Mutation'));

        // --usage-file accepted on ingest and refused on status.
        fs.writeFileSync(
          path.join(dir, 'usage.json'),
          JSON.stringify({ inputTokens: 3, outputTokens: 4 })
        );
        const withUsage = runCli(
          dir,
          [
            'ingest',
            '--issue',
            '609',
            '--ingest-source',
            'sentry-logs',
            '--ingest-status',
            'COMPLETED',
            '--digest-file',
            '-',
            '--usage-file',
            'usage.json',
            '--title',
            'Usage Test',
            '--json'
          ],
          { input: '# Sentry digest\n' }
        );
        assert.strictEqual(withUsage.code, 0, withUsage.stderr);
        const usageJson = JSON.parse(withUsage.stdout);
        assert.strictEqual(usageJson.recordedEntries.length, 1);
        assert.strictEqual(usageJson.recordedEntries[0].stage, 'INGEST');
        assert.strictEqual(usageJson.recordedEntries[0].provider, 'ingest:cli:sentry-logs');

        const statusUsage = runCli(dir, ['status', '--issue', '609', '--usage-file', 'usage.json']);
        assert.strictEqual(statusUsage.code, 1);
        assert.ok(statusUsage.stderr.includes('--usage-file'));
        assert.ok(statusUsage.stderr.includes('only supported by usage'));
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    // Ingest outside INGEST exits 1 and changes nothing.
    {
      const { dir, planDir, taskFile } = makeWorkspace({ stage: 'DISCOVERY' });
      try {
        const before = fs.readFileSync(taskFile, 'utf8');
        const refused = runCli(
          dir,
          [
            'ingest',
            '--issue',
            '609',
            '--ingest-source',
            'slack',
            '--ingest-status',
            'COMPLETED',
            '--digest-file',
            '-',
            '--title',
            'Outside'
          ],
          { input: '# digest\n' }
        );
        assert.strictEqual(refused.code, 1);
        assert.strictEqual(fs.readFileSync(taskFile, 'utf8'), before);
        assert.ok(!fs.existsSync(path.join(planDir, '[Ingest - slack] - Outside.md')));
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    assert.deepStrictEqual(COMMAND_CAPABILITIES.ingest, {
      dryRun: 'supported',
      json: 'supported'
    });
    assert.ok(CLI_DOCUMENTED_COMMANDS.includes('ingest'));
    assert.ok((STATE_MUTATING_COMMANDS as readonly any[]).includes('ingest'));
  });

  test('ingest flag vocabulary and MCP classification remain in sync', () => {
    assert.ok(Object.isFrozen(KNOWN_LONG_FLAGS));
    assert.ok(Object.isFrozen(KNOWN_CLI_FLAGS));
    assert.strictEqual(KNOWN_LONG_FLAGS.length, 74);
    assert.strictEqual(KNOWN_CLI_FLAGS.length, 82);
    assert.strictEqual(new Set(KNOWN_CLI_FLAGS).size, KNOWN_CLI_FLAGS.length);
    for (const flag of ['--no-ingest', '--ingest-source', '--ingest-status', '--digest-file']) {
      assert.ok(KNOWN_LONG_FLAGS.includes(flag), `${flag} must be a known long flag`);
      assert.ok(MCP_UNEXPOSED_CLI_FLAGS.includes(flag), `${flag} must be unexposed in MCP`);
      const parsed = parseArguments([flag]);
      assert.deepStrictEqual([...parsed.unknownFlags], [], `${flag} must be recognised`);
    }

    const snapshot = buildMcpSchemaSnapshot();
    assert.deepStrictEqual(snapshot, JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8')));

    let help = '';
    const originalLog = console.log;
    try {
      console.log = (...args: unknown[]) => {
        help += args.map(String).join(' ') + '\n';
      };
      printHelp();
    } finally {
      console.log = originalLog;
    }
    assert.ok(help.includes('codeloop ingest'));
    assert.ok(help.includes('--no-ingest'));
    assert.ok(help.includes('--ingest-source'));
    assert.ok(help.includes('--ingest-status'));
    assert.ok(help.includes('--digest-file'));
    const jsonLine = help
      .split('\n')
      .find((line) => line.includes('--json') && line.includes('Machine-readable JSON'));
    assert.ok(jsonLine && jsonLine.includes('ingest'), '--json support list must mention ingest');
  });
});
