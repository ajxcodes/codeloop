const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
const SRC_ROOT = path.join(PROJECT_ROOT, 'src');
const FAKES_ROOT = path.join(PROJECT_ROOT, 'tests', 'helpers', 'fakes');

function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listSourceFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(full);
  }
  return out.sort();
}

function countDefinitions(name: string): string[] {
  const pattern = new RegExp(`function\\s+${name}\\b`);
  const hits: string[] = [];
  for (const file of listSourceFiles(SRC_ROOT)) {
    const source = fs.readFileSync(file, 'utf8');
    if (pattern.test(source)) hits.push(path.relative(PROJECT_ROOT, file));
  }
  return hits;
}

describe('Phase 7 maintenance surface (#615)', () => {
  test('TR-615.3: isPlainObject is defined once and stays strict at the domain edge', () => {
    const hits = countDefinitions('isPlainObject');
    assert.deepStrictEqual(hits, [path.join('src', 'domain', 'value-objects', 'markdown.ts')]);

    const { isPlainObject } = require('../../dist/domain/value-objects/markdown');
    class SampleClass {}
    assert.strictEqual(isPlainObject({ a: 1 }), true);
    assert.strictEqual(isPlainObject(Object.create(null)), true);
    assert.strictEqual(isPlainObject(null), false);
    assert.strictEqual(isPlainObject([]), false);
    assert.strictEqual(isPlainObject(new Date()), false);
    assert.strictEqual(isPlainObject(new SampleClass()), false);
    assert.strictEqual(isPlainObject('x'), false);
    assert.strictEqual(isPlainObject(1), false);
  });

  test('TR-615.4: errorMessage is defined once and preserves Error and non-Error formatting', () => {
    const hits = countDefinitions('errorMessage');
    assert.deepStrictEqual(hits, [path.join('src', 'domain', 'errors.ts')]);

    const { errorMessage } = require('../../dist/domain');
    assert.strictEqual(errorMessage(new Error('boom')), 'boom');
    assert.strictEqual(errorMessage('plain'), 'plain');
    assert.strictEqual(errorMessage(null), 'null');
    assert.strictEqual(errorMessage(42), '42');
  });

  test('TR-615.10: EventLedgerPort has a canonical fake covering the whole port surface', () => {
    const fakePath = path.join(FAKES_ROOT, 'event-ledger.ts');
    assert.ok(fs.existsSync(fakePath), 'tests/helpers/fakes/event-ledger.ts must exist');
    const fakeSource = fs.readFileSync(fakePath, 'utf8');
    assert.match(fakeSource, /class\s+FakeEventLedger\s+implements\s+[^{]*\bEventLedgerPort\b/);
    for (const method of [
      'getLedgerPath',
      'readAll',
      'append',
      'verify',
      'deriveSnapshot',
      'seedFromSnapshot',
      'ensureSeeded',
      'readHeadAnchor'
    ]) {
      assert.match(
        fakeSource,
        new RegExp(`public\\s+${method}\\s*\\(`),
        `FakeEventLedger must define public ${method}()`
      );
    }

    const indexSource = fs.readFileSync(path.join(FAKES_ROOT, 'index.ts'), 'utf8');
    assert.ok(indexSource.includes("./event-ledger.ts"), 'fakes barrel must export event-ledger.ts');

    const conformanceSource = fs.readFileSync(
      path.join(PROJECT_ROOT, 'tests', 'architecture', 'fake-port-conformance.test.ts'),
      'utf8'
    );
    assert.match(
      conformanceSource,
      /fake:\s*'event-ledger\.ts'[\s\S]*?ifaceFile:\s*'src\/ports\/event-ledger\.ts'[\s\S]*?iface:\s*'EventLedgerPort'[\s\S]*?className:\s*'FakeEventLedger'/
    );
  });
});
