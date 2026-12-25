/**
 * codeloop - `codeloop interview` CLI surface (issue #610, TR-6)
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const {
  CLI_DOCUMENTED_COMMANDS,
  STATE_MUTATING_COMMANDS,
  COMMAND_INTERVIEW
} = require('../../dist/domain');
const { KNOWN_LONG_FLAGS } = require('../../dist/presentation/cli-flags');

const BIN = path.resolve(__dirname, '..', '..', 'bin', 'codeloop.js');

function createInterviewSandbox(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const run = (args: readonly string[], env: Record<string, string> = {}) =>
    spawnSync(process.execPath, [BIN, ...args], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, AGY_SUBAGENT: '', HOME: path.join(dir, '.home'), ...env }
    });
  spawnSync('git', ['init', '-q'], { cwd: dir, encoding: 'utf8' });
  spawnSync('git', ['config', 'user.email', 'smoke@example.test'], { cwd: dir });
  spawnSync('git', ['config', 'user.name', 'Smoke Test'], { cwd: dir });
  spawnSync('git', ['commit', '--allow-empty', '-qm', 'init'], { cwd: dir });
  fs.mkdirSync(path.join(dir, '.home'), { recursive: true });
  return { dir, run, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const ANSWERS = {
  acceptanceCriteria: ['INTERVIEW returns a human gate until answered', 'yolo writes ASSUMPTIONS'],
  nonGoals: ['interactive terminal prompting'],
  constraints: ['no new subagent role'],
  risks: ['stage ordering regression with INGEST'],
  definitionOfDone: ['all targeted tests and smoke checks pass']
};

describe('codeloop interview CLI (issue #610)', () => {
  test('codeloop interview records answers, skip-interview bypasses the gate, and next --json reports human_gate', () => {
    // 1. plan leaves the checkpoint at INTERVIEW; next --json reports human_gate.
    const sandbox = createInterviewSandbox('codeloop-cli-interview-');
    try {
      const plan = sandbox.run([
        'plan', '--issue', '610', '--title', 'Smoke interview feature',
        '--type', 'implementation', '--skip-discovery', '--no-sync', '--no-ingest',
        '--workspace', sandbox.dir
      ]);
      assert.strictEqual(plan.status, 0, plan.stderr);
      const statePath = path.join(sandbox.dir, '.agyloop', 'tasks', '610.json');
      assert.strictEqual(JSON.parse(fs.readFileSync(statePath, 'utf8')).currentStage, 'INTERVIEW');

      const next = sandbox.run(['next', '--json', '--issue', '610', '--workspace', sandbox.dir]);
      assert.strictEqual(next.status, 0, next.stderr);
      const nextPayload = JSON.parse(next.stdout);
      assert.strictEqual(nextPayload.actionType, 'human_gate');
      assert.strictEqual(nextPayload.currentStage, 'INTERVIEW');

      const answersPath = path.join(sandbox.dir, 'answers.json');
      fs.writeFileSync(answersPath, JSON.stringify(ANSWERS));
      const interview = sandbox.run([
        'interview', '--issue', '610', '--answers-file', answersPath,
        '--json', '--workspace', sandbox.dir
      ]);
      assert.strictEqual(interview.status, 0, interview.stderr);
      const payload = JSON.parse(interview.stdout);
      assert.strictEqual(payload.success, true);

      const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      assert.strictEqual(state.currentStage, 'PLAN');
      const plansRoot = path.join(sandbox.dir, 'artifacts', 'plans');
      const planDir = path.join(plansRoot, fs.readdirSync(plansRoot)[0]);
      const specPath = path.join(planDir, 'spec.md');
      assert.ok(fs.existsSync(specPath), 'spec.md must be written');
      const spec = fs.readFileSync(specPath, 'utf8');
      assert.match(spec, /## Answers/);
      assert.match(spec, /## Criteria/);
      const hash = crypto.createHash('sha256').update(spec, 'utf8').digest('hex');
      const planFile = fs
        .readdirSync(planDir)
        .map((name: string) => path.join(planDir, name))
        .find((candidate: string) => candidate.endsWith('.md') && fs.readFileSync(candidate, 'utf8').includes('# [Implementation]'));
      assert.ok(planFile);
      assert.ok(fs.readFileSync(planFile, 'utf8').includes(`- **Spec Hash:** ${hash}`));
      assert.strictEqual(state.specHash, hash);
    } finally {
      sandbox.cleanup();
    }

    // 2. --skip-interview advances directly to PLAN and writes no spec.md.
    const skipped = createInterviewSandbox('codeloop-cli-skip-interview-');
    try {
      const plan = skipped.run([
        'plan', '--issue', '610', '--title', 'Smoke skip interview',
        '--type', 'implementation', '--skip-discovery', '--skip-interview',
        '--no-sync', '--no-ingest', '--workspace', skipped.dir
      ]);
      assert.strictEqual(plan.status, 0, plan.stderr);
      const state = JSON.parse(
        fs.readFileSync(path.join(skipped.dir, '.agyloop', 'tasks', '610.json'), 'utf8')
      );
      assert.strictEqual(state.currentStage, 'PLAN');
      const plansRoot = path.join(skipped.dir, 'artifacts', 'plans');
      const specExists = fs
        .readdirSync(plansRoot)
        .some((entry: string) => fs.existsSync(path.join(plansRoot, entry, 'spec.md')));
      assert.strictEqual(specExists, false, 'skip-interview must not write spec.md');
    } finally {
      skipped.cleanup();
    }

    // 3. Incomplete answers exit non-zero and leave the stage at INTERVIEW.
    const incomplete = createInterviewSandbox('codeloop-cli-incomplete-interview-');
    try {
      const plan = incomplete.run([
        'plan', '--issue', '610', '--title', 'Incomplete interview',
        '--type', 'implementation', '--skip-discovery', '--no-sync', '--no-ingest',
        '--workspace', incomplete.dir
      ]);
      assert.strictEqual(plan.status, 0, plan.stderr);
      const answersPath = path.join(incomplete.dir, 'answers.json');
      fs.writeFileSync(answersPath, JSON.stringify({ ...ANSWERS, risks: [] }));
      const interview = incomplete.run([
        'interview', '--issue', '610', '--answers-file', answersPath,
        '--json', '--workspace', incomplete.dir
      ]);
      assert.notStrictEqual(interview.status, 0);
      const state = JSON.parse(
        fs.readFileSync(path.join(incomplete.dir, '.agyloop', 'tasks', '610.json'), 'utf8')
      );
      assert.strictEqual(state.currentStage, 'INTERVIEW');
    } finally {
      incomplete.cleanup();
    }

    // 4. Flag vocabulary and command registries.
    for (const flag of ['--skip-interview', '--answers-file', '--answers-stdin']) {
      assert.ok(KNOWN_LONG_FLAGS.includes(flag), `${flag} must be a known long flag`);
    }
    assert.ok(CLI_DOCUMENTED_COMMANDS.includes('interview'));
    assert.ok(STATE_MUTATING_COMMANDS.includes('interview'));
    assert.strictEqual(COMMAND_INTERVIEW, 'interview');
  });
});
