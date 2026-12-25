const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runCliInSandbox } = require('../helpers/cli-harness.ts');
const { COMMAND_CAPABILITIES, capabilityKey } = require('../../dist/presentation/cli-flags');
const { FileEventLedger } = require('../../dist/infrastructure');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SKILL_FILE = path.join(REPO_ROOT, 'skills', 'codeloop', 'SKILL.md');

async function invokeLedgerCli(
  dir: string,
  args: string[]
): Promise<{ code: number; stdout: string; stderr: string }> {
  return runCliInSandbox(args, {
    dir,
    mode: 'subprocess',
    stripAnsi: true,
    env: { AGY_SUBAGENT: '' }
  });
}

async function transitionTriage(dir: string): Promise<void> {
  const res = await invokeLedgerCli(dir, ['transition', 'TRIAGE', '--issue', '595', '--workspace', dir]);
  assert.strictEqual(res.code, 0, res.stderr);
}

function ledgerPath(dir: string): string {
  return path.join(dir, '.agyloop', 'ledger', 'tasks', '595.jsonl');
}

function taskCachePath(dir: string): string {
  return path.join(dir, '.agyloop', 'tasks', '595.json');
}

describe('CLI verify and rebuild-state (issue #595)', () => {
  test('verify exits 0 on a valid ledger and names the first bad seq on edit/delete', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-cli-verify-'));
    try {
      await transitionTriage(dir);
      const halt = await invokeLedgerCli(dir, [
        'halt', '--reason', 'quota', '--retry-after', '60', '--issue', '595', '--workspace', dir
      ]);
      assert.strictEqual(halt.code, 2, halt.stderr);
      const valid = await invokeLedgerCli(dir, ['verify', '--issue', '595', '--workspace', dir]);
      assert.strictEqual(valid.code, 0, valid.stderr);

      // Edit line 2.
      const p = ledgerPath(dir);
      const original = fs.readFileSync(p, 'utf8');
      const lines = original.trimEnd().split('\n');
      const edited = JSON.parse(lines[1]);
      edited.stage = 'COMPLETED';
      lines[1] = JSON.stringify(edited);
      fs.writeFileSync(p, lines.join('\n') + '\n');
      const tampered = await invokeLedgerCli(dir, ['verify', '--issue', '595', '--workspace', dir]);
      assert.notStrictEqual(tampered.code, 0);
      assert.ok(`${tampered.stdout}${tampered.stderr}`.includes('seq 2'), tampered.stderr);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }

    const deleteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-cli-verify-del-'));
    try {
      await transitionTriage(deleteDir);
      const halt = await invokeLedgerCli(deleteDir, [
        'halt', '--reason', 'quota', '--retry-after', '60', '--issue', '595', '--workspace', deleteDir
      ]);
      assert.strictEqual(halt.code, 2, halt.stderr);
      const resume = await invokeLedgerCli(deleteDir, ['resume', '--issue', '595', '--workspace', deleteDir]);
      assert.strictEqual(resume.code, 0, resume.stderr);

      const p = ledgerPath(deleteDir);
      const lines = fs.readFileSync(p, 'utf8').trimEnd().split('\n');
      assert.ok(lines.length >= 3);
      fs.writeFileSync(p, [lines[0], ...lines.slice(2)].join('\n') + '\n');
      const missing = await invokeLedgerCli(deleteDir, ['verify', '--issue', '595', '--workspace', deleteDir]);
      assert.notStrictEqual(missing.code, 0);
      assert.ok(`${missing.stdout}${missing.stderr}`.includes('seq 2'), missing.stderr);
    } finally {
      fs.rmSync(deleteDir, { recursive: true, force: true });
    }
  });

  test('TR-7: rebuild-state reproduces the same stage and pause after the checkpoint is deleted', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-cli-rebuild-'));
    try {
      await transitionTriage(dir);
      const halt = await invokeLedgerCli(dir, [
        'halt', '--reason', 'quota', '--retry-after', '60', '--issue', '595', '--workspace', dir
      ]);
      assert.strictEqual(halt.code, 2, halt.stderr);

      const before = JSON.parse(fs.readFileSync(taskCachePath(dir), 'utf8'));
      assert.strictEqual(before.currentStage, 'TRIAGE');
      assert.strictEqual(before.pausedAtGate, 'CIRCUIT_BREAKER');
      fs.rmSync(taskCachePath(dir), { force: true });
      assert.strictEqual(fs.existsSync(taskCachePath(dir)), false);

      const status = await invokeLedgerCli(dir, ['status', '--json', '--issue', '595', '--workspace', dir]);
      assert.strictEqual(status.code, 0, status.stderr);
      assert.strictEqual(JSON.parse(status.stdout).currentStage, 'TRIAGE');

      const rebuilt = await invokeLedgerCli(dir, ['rebuild-state', '--issue', '595', '--workspace', dir]);
      assert.strictEqual(rebuilt.code, 0, rebuilt.stderr);
      assert.ok(rebuilt.stdout.includes('TRIAGE'), rebuilt.stdout);
      assert.ok(rebuilt.stdout.includes('CIRCUIT_BREAKER'), rebuilt.stdout);

      const after = JSON.parse(fs.readFileSync(taskCachePath(dir), 'utf8'));
      assert.strictEqual(after.currentStage, before.currentStage);
      assert.strictEqual(after.pausedAtGate, before.pausedAtGate);
      assert.strictEqual(after.pausedAtTimestamp, before.pausedAtTimestamp);

      const dryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-cli-rebuild-dry-'));
      try {
        await transitionTriage(dryDir);
        const dry = await invokeLedgerCli(dryDir, [
          'rebuild-state', '--issue', '595', '--dry-run', '--workspace', dryDir
        ]);
        assert.strictEqual(dry.code, 0, dry.stderr);
        assert.match(dry.stdout, /\[dry-run\]/);
      } finally {
        fs.rmSync(dryDir, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('TR-8: reset appends a RESET event and preserves prior history', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-cli-reset-'));
    try {
      await transitionTriage(dir);
      const p = ledgerPath(dir);
      const before = fs.readFileSync(p, 'utf8').trimEnd().split('\n');
      const reset = await invokeLedgerCli(dir, ['reset', '--issue', '595', '--workspace', dir]);
      assert.strictEqual(reset.code, 0, reset.stderr);
      const after = fs.readFileSync(p, 'utf8').trimEnd().split('\n');
      assert.strictEqual(after.length, before.length + 1);
      assert.deepStrictEqual(after.slice(0, before.length), before);
      const last = JSON.parse(after[after.length - 1]);
      assert.strictEqual(last.type, 'RESET');
      assert.strictEqual(fs.existsSync(taskCachePath(dir)), false);
      const verify = await invokeLedgerCli(dir, ['verify', '--issue', '595', '--workspace', dir]);
      assert.strictEqual(verify.code, 0, verify.stderr);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('SW11: verify includes the configured swarm events ledger and tampering fails naming the seq', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-cli-swarm-verify-'));
    try {
      fs.mkdirSync(path.join(dir, '.codeloop'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, '.codeloop', 'config.json'),
        JSON.stringify({ phase: { execution: { eventsFile: 'custom/swarm.events.jsonl' } } })
      );
      const ledgerPath = path.join(dir, 'custom', 'swarm.events.jsonl');
      fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
      const ledger = new FileEventLedger({ ledgerPath });
      ledger.append({
        type: 'SWARM_RUN_STARTED',
        actor: 'cli:swarm',
        stage: 'UNKNOWN',
        payload: { runKey: 'x' },
        ts: '2026-12-25T00:00:00.000Z'
      });
      ledger.append({
        type: 'SWARM_ISSUE_DISPATCHED',
        actor: 'cli:swarm',
        stage: 'PLAN',
        payload: { issue: 612 },
        ts: '2026-12-25T00:00:01.000Z'
      });

      const valid = await invokeLedgerCli(dir, ['verify', '--workspace', dir]);
      assert.strictEqual(valid.code, 0, valid.stderr);
      assert.ok(
        `${valid.stdout}${valid.stderr}`.includes(path.join('custom', 'swarm.events.jsonl')),
        valid.stdout
      );

      const lines = fs.readFileSync(ledgerPath, 'utf8').trimEnd().split('\n');
      const edited = JSON.parse(lines[1]);
      edited.stage = 'COMPLETED';
      lines[1] = JSON.stringify(edited);
      fs.writeFileSync(ledgerPath, `${lines.join('\n')}\n`, 'utf8');

      const tampered = await invokeLedgerCli(dir, ['verify', '--workspace', dir]);
      assert.notStrictEqual(tampered.code, 0);
      assert.ok(`${tampered.stdout}${tampered.stderr}`.includes('seq 2'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('verify and rebuild-state capability, help and skill contracts agree', async () => {
    assert.strictEqual(COMMAND_CAPABILITIES.verify.dryRun, 'refused');
    assert.strictEqual(COMMAND_CAPABILITIES.verify.json, 'refused');
    assert.strictEqual(COMMAND_CAPABILITIES['rebuild-state'].dryRun, 'supported');
    assert.strictEqual(COMMAND_CAPABILITIES['rebuild-state'].json, 'refused');
    for (const command of ['verify', 'rebuild-state']) {
      assert.strictEqual(
        capabilityKey({
          command,
          yolo: false,
          worktreeSubcommand: null,
          critiqueSubcommand: null,
          opencodeSubcommand: null
        }),
        command
      );
    }

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-cli-ledger-help-'));
    try {
      const help = await invokeLedgerCli(dir, ['--help']);
      assert.strictEqual(help.code, 0, help.stderr);
      assert.ok(help.stdout.includes('verify'), help.stdout);
      assert.ok(help.stdout.includes('rebuild-state'), help.stdout);

      const verifyJson = await invokeLedgerCli(dir, ['verify', '--json']);
      assert.notStrictEqual(verifyJson.code, 0);
      assert.ok(verifyJson.stderr.includes('--json'), verifyJson.stderr);
      const verifyDry = await invokeLedgerCli(dir, ['verify', '--dry-run']);
      assert.notStrictEqual(verifyDry.code, 0);
      assert.ok(verifyDry.stderr.includes('--dry-run'), verifyDry.stderr);
      const rebuildJson = await invokeLedgerCli(dir, ['rebuild-state', '--json']);
      assert.notStrictEqual(rebuildJson.code, 0);
      assert.ok(rebuildJson.stderr.includes('--json'), rebuildJson.stderr);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }

    const skill = fs.readFileSync(SKILL_FILE, 'utf8');
    assert.ok(skill.includes('codeloop verify'), 'SKILL.md must document codeloop verify');
    assert.ok(skill.includes('codeloop rebuild-state'), 'SKILL.md must document codeloop rebuild-state');
  });
});
