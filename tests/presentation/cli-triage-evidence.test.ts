/**
 * codeloop - `status` and `next` expose TRIAGE evidence (issue #573)
 *
 * TV1 - status --json and next --json expose triageEvidence without changing existing fields
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runCliInSandbox } = require('../helpers/cli-harness.ts');
const { seedTask } = require('../helpers/state-seed.ts');

const ISSUE = 573;
const NOW = '2026-12-01T00:00:00.000Z';
const NOTE_KEY = 'note:' + 'a'.repeat(64);

function seedEvidenceSandbox(): { dir: string; binDir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-cli-triage-evidence-'));
  const binDir = path.join(dir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const gh = path.join(binDir, 'gh');
  fs.writeFileSync(gh, '#!/bin/sh\necho \'[]\'\n', 'utf8');
  fs.chmodSync(gh, 0o755);

  seedTask(dir, {
    issue: ISSUE,
    currentStage: 'COMPLETED',
    mode: 'standard',
    baseBranch: 'main',
    createdAt: NOW,
    updatedAt: NOW,
    history: [{ stage: 'COMPLETED', timestamp: NOW }],
    triageEvidence: [
      {
        schemaVersion: 1,
        source: 'operator-note',
        key: NOTE_KEY,
        anchor: { issue: ISSUE },
        summary: 'operator note: investigate flaky check',
        meta: {},
        recordedAt: NOW
      }
    ]
  });
  return { dir, binDir };
}

async function runJsonIn(dir: string, binDir: string, args: string[]): Promise<any> {
  const run = await runCliInSandbox(args, {
    dir,
    stripAnsi: true,
    env: {
      AGY_SUBAGENT: undefined,
      PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`
    }
  });
  assert.strictEqual(run.code, 0, `${run.stdout}\n${run.stderr}`);
  return JSON.parse(run.stdout);
}

describe('TRIAGE evidence in CLI JSON surfaces (issue #573)', () => {
  test('TV1: status --json and next --json expose triageEvidence without changing existing fields', async () => {
    const sandbox = seedEvidenceSandbox();
    try {
      const statusPayload = await runJsonIn(sandbox.dir, sandbox.binDir, [
        'status',
        '--issue',
        String(ISSUE),
        '--json'
      ]);
      assert.strictEqual(statusPayload.currentStage, 'COMPLETED');
      assert.strictEqual(statusPayload.triageEvidence[0].source, 'operator-note');

      const payload = await runJsonIn(sandbox.dir, sandbox.binDir, [
        'next',
        '--issue',
        String(ISSUE),
        '--json'
      ]);
      assert.strictEqual(payload.triageEvidence[0].source, 'operator-note');
      assert.strictEqual(typeof payload.triageEvidence[0].key, 'string');
      assert.strictEqual(typeof payload.triageEvidence[0].summary, 'string');
    } finally {
      fs.rmSync(sandbox.dir, { recursive: true, force: true });
    }
  });
});
