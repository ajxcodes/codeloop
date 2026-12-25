/**
 * codeloop - Clean-room CLI and documentation tests (issue #614)
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { parseArguments, printHelp } = require('../../dist/presentation/cli');
const {
  KNOWN_LONG_FLAGS,
  validateCleanRoomFlagScope
} = require('../../dist/presentation/cli-flags');

const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
const BIN = path.join(PROJECT_ROOT, 'bin', 'codeloop.js');

describe('Clean-room CLI surface (issue #614)', () => {
  test('parseArguments registers --clean-room flags and flag scoping refuses unrelated commands', () => {
    const parsed = parseArguments([
      'plan',
      '--clean-room',
      '--clean-room-allow',
      'specs/a.md',
      '--clean-room-forbid',
      'ref/**'
    ]);
    assert.strictEqual(parsed.options.cleanRoom, true);
    assert.deepStrictEqual(parsed.options.cleanRoomAllowedInputs, ['specs/a.md']);
    assert.deepStrictEqual(parsed.options.cleanRoomForbiddenPaths, ['ref/**']);
    assert.deepStrictEqual([...parsed.unknownFlags], []);

    for (const flag of ['--clean-room', '--clean-room-allow', '--clean-room-forbid']) {
      assert.ok(KNOWN_LONG_FLAGS.includes(flag), `${flag} must be a known long flag`);
    }

    const base = {
      cleanRoom: false,
      cleanRoomAllowRequested: false,
      cleanRoomForbidRequested: false,
      allowedInputs: [],
      forbiddenPaths: [],
      valuelessFlags: []
    };

    assert.ok(
      validateCleanRoomFlagScope({
        ...base,
        command: 'status',
        cleanRoom: true,
        allowedInputs: ['specs/a.md'],
        forbiddenPaths: ['ref/**']
      }).length > 0
    );
    assert.ok(
      validateCleanRoomFlagScope({
        ...base,
        command: 'plan',
        cleanRoomAllowRequested: true,
        allowedInputs: ['specs/a.md']
      }).length > 0
    );
    assert.ok(
      validateCleanRoomFlagScope({
        ...base,
        command: 'plan',
        cleanRoomForbidRequested: true,
        forbiddenPaths: ['ref/**']
      }).length > 0
    );

    const missingAllow = validateCleanRoomFlagScope({
      ...base,
      command: 'plan',
      cleanRoom: true,
      forbiddenPaths: ['ref/**']
    });
    assert.ok(missingAllow.some((line: string) => line.includes('--clean-room-allow')));

    const missingForbid = validateCleanRoomFlagScope({
      ...base,
      command: 'plan',
      cleanRoom: true,
      allowedInputs: ['specs/a.md']
    });
    assert.ok(missingForbid.some((line: string) => line.includes('--clean-room-forbid')));

    assert.ok(
      validateCleanRoomFlagScope({
        ...base,
        command: 'plan',
        cleanRoom: true,
        cleanRoomAllowRequested: true,
        cleanRoomForbidRequested: true,
        allowedInputs: ['specs/a.md'],
        forbiddenPaths: ['ref/**'],
        valuelessFlags: ['--clean-room-allow']
      }).length > 0
    );

    assert.deepStrictEqual(
      validateCleanRoomFlagScope({
        ...base,
        command: 'plan',
        cleanRoom: true,
        cleanRoomAllowRequested: true,
        cleanRoomForbidRequested: true,
        allowedInputs: ['specs/a.md'],
        forbiddenPaths: ['ref/**']
      }),
      []
    );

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
    for (const flag of ['--clean-room', '--clean-room-allow', '--clean-room-forbid']) {
      assert.ok(help.includes(flag), `help must document ${flag}`);
    }
  });

  test('plan --clean-room records policy in checkpoint and event ledger and next payload carries the lists', () => {
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-clean-room-'));
    try {
      const git = (args: string[]) => {
        const res = spawnSync('git', args, { cwd: sandbox, encoding: 'utf8' });
        assert.strictEqual(res.status, 0, res.stderr);
      };
      git(['init', '-q', '-b', 'main']);
      git(['config', 'user.email', 'smoke@example.test']);
      git(['config', 'user.name', 'Smoke Test']);
      git(['commit', '--allow-empty', '-qm', 'init']);
      const home = path.join(sandbox, '.home');
      fs.mkdirSync(home, { recursive: true });

      const env = {
        ...process.env,
        AGY_SUBAGENT: '',
        HOME: home
      };
      const run = (args: string[]) =>
        spawnSync(process.execPath, [BIN, ...args], {
          cwd: sandbox,
          encoding: 'utf8',
          env
        });

      const plan = run([
        'plan',
        '--issue',
        '614',
        '--type',
        'implementation',
        '--skip-interview',
        '--skip-discovery',
        '--no-sync',
        '--no-ingest',
        '--clean-room',
        '--clean-room-allow',
        'specs/spec.md',
        '--clean-room-allow',
        'screenshots/*.png',
        '--clean-room-forbid',
        'reference-src/**'
      ]);
      assert.strictEqual(plan.status, 0, plan.stderr);

      const state = JSON.parse(
        fs.readFileSync(path.join(sandbox, '.agyloop', 'tasks', '614.json'), 'utf8')
      );
      assert.strictEqual(state.cleanRoom.enabled, true);
      assert.deepStrictEqual(state.cleanRoom.allowedInputs, [
        'specs/spec.md',
        'screenshots/*.png'
      ]);
      assert.deepStrictEqual(state.cleanRoom.forbiddenPaths, ['reference-src/**']);

      const ledgerPath = path.join(sandbox, '.agyloop', 'ledger', 'tasks', '614.jsonl');
      const events = fs
        .readFileSync(ledgerPath, 'utf8')
        .trimEnd()
        .split('\n')
        .map((line: string) => JSON.parse(line));
      const contextEvent = events.find(
        (event: any) =>
          event.type === 'CONTEXT' &&
          event.payload &&
          event.payload.snapshot &&
          event.payload.snapshot.cleanRoom
      );
      assert.ok(contextEvent, 'ledger must carry a CONTEXT event with cleanRoom');
      assert.deepStrictEqual(contextEvent.payload.snapshot.cleanRoom.allowedInputs, [
        'specs/spec.md',
        'screenshots/*.png'
      ]);
      assert.deepStrictEqual(contextEvent.payload.snapshot.cleanRoom.forbiddenPaths, [
        'reference-src/**'
      ]);

      const next = run(['next', '--json', '--issue', '614']);
      assert.strictEqual(next.status, 0, next.stderr);
      const nextJson = JSON.parse(next.stdout);
      assert.strictEqual(nextJson.actionType, 'subagent');
      const prompt = nextJson.invocationPayload.Subagents[0].Prompt;
      assert.ok(prompt.includes('### Clean Room Input Policy (CLEAN_ROOM)'));
      for (const item of ['specs/spec.md', 'screenshots/*.png', 'reference-src/**']) {
        assert.ok(prompt.includes(item), `planner prompt must mention ${item}`);
      }
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });

  test('clean-room docs state the policy is not an OS sandbox', () => {
    const read = (rel: string) =>
      fs.readFileSync(path.join(PROJECT_ROOT, rel), 'utf8');
    const cleanRoomDoc = read('docs/clean-room.md');
    const cliRef = read('skills/codeloop/references/cli-reference.md');
    const skill = read('skills/codeloop/SKILL.md');
    const readme = read('README.md');
    const ledgerDoc = read('docs/event-ledger.md');

    for (const token of [
      '--clean-room',
      '--clean-room-allow',
      '--clean-room-forbid',
      'CLEAN_ROOM_VIOLATION'
    ]) {
      assert.ok(cleanRoomDoc.includes(token), `docs/clean-room.md must mention ${token}`);
      assert.ok(cliRef.includes(token), `cli-reference.md must mention ${token}`);
      assert.ok(skill.includes(token), `SKILL.md must mention ${token}`);
    }
    assert.ok(readme.includes('--clean-room'));
    assert.ok(readme.includes('--clean-room-allow'));
    assert.ok(readme.includes('--clean-room-forbid'));
    assert.ok(readme.includes('CLEAN_ROOM_VIOLATION'));
    assert.ok(readme.includes('docs/clean-room.md'));

    const normalized = cleanRoomDoc.replace(/\s+/g, ' ');
    assert.ok(normalized.includes('policy, not an OS sandbox'));
    assert.ok(normalized.includes('CodeLoop does not enforce filesystem permissions'));
    assert.ok(normalized.includes('intercept tool calls'));

    assert.ok(
      ledgerDoc.includes('CLEAN_ROOM_VIOLATION'),
      'docs/event-ledger.md must document CLEAN_ROOM_VIOLATION'
    );
  });
});
