const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
const REPORT_PATH = path.join(PROJECT_ROOT, 'docs', 'architecture-audit-phase-7.md');

function readReport(): string {
  assert.ok(fs.existsSync(REPORT_PATH), 'docs/architecture-audit-phase-7.md must exist');
  return fs.readFileSync(REPORT_PATH, 'utf8');
}

describe('Phase 7 architecture audit report (#615)', () => {
  test('TR-615.1: the Phase 7 audit report records prune/keep decisions and the required overlap checks', () => {
    const report = readReport();
    const lines = report.split('\n');

    for (let i = 1; i <= 10; i += 1) {
      const id = `AUDIT-${i}`;
      const row = lines.find((line: string) => line.includes(id));
      assert.ok(row, `audit report must contain ${id}`);
      assert.match(row!, /\b(PRUNE|KEEP)\b/, `${id} must carry a PRUNE or KEEP verdict: ${row}`);
    }

    for (const topic of [
      'fleet governor',
      'CodeDeck',
      'swarm',
      'Ether',
      'codeloop init',
      'EventLedgerPort',
      'conformance fixture'
    ]) {
      assert.ok(report.includes(topic), `audit report must cover '${topic}'`);
    }
  });

  test('TR-615.2: the audit report names the event-envelope, skill, init parity and port-contract decisions', () => {
    const report = readReport();
    for (const literal of [
      'skills/codeloop/SKILL.md',
      'bin/ledger-append.js',
      'docs/event-ledger.md',
      'tests/fixtures/event-envelope/conformance.json',
      'EventLedgerPort',
      '#604 token ledger',
      'fleet governor',
      '#605 failover',
      'CodeDeck',
      'ajxcodes/projects#19'
    ]) {
      assert.ok(report.includes(literal), `audit report must name '${literal}'`);
    }
  });
});
