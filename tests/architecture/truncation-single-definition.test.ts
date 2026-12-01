/**
 * codeloop - Architecture Fitness Test: single truncation definition (issue #548)
 *
 * AC1/AC2 were delivered by #545/#549 (commit 3858a9d); these assertions PIN
 * the invariant so a fifth `truncate` copy or a resurrected `truncateDetail`
 * fails the suite. TR-548.3 pins that the two helpers the issue allows to
 * stay separate carry the documented reason instead of silently diverging.
 */
const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const PROJECT_ROOT = path.resolve(__dirname, '../..');
const SRC_DIR = path.join(PROJECT_ROOT, 'src');
const MARKDOWN = path.join(SRC_DIR, 'domain/value-objects/markdown.ts');
const PLAN_DIRECTORY = path.join(SRC_DIR, 'domain/value-objects/plan-directory.ts');
const SUBJECT_TRUNCATION = path.join(SRC_DIR, 'domain/value-objects/subject-truncation.ts');
const BASELINE_CONTRACT = path.join(SRC_DIR, 'application/plan-baseline-contract.ts');

function walk(dir: string): string[] {
  const found: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...walk(full));
    else if (entry.isFile() && full.endsWith('.ts')) found.push(full);
  }
  return found;
}

const SOURCES = walk(SRC_DIR).map((file) => ({ file, source: fs.readFileSync(file, 'utf8') }));

describe('single truncation definition (issue #548)', () => {
  test('TR-548.1: src defines the character-budget truncate exactly once, in markdown.ts', () => {
    const defining = SOURCES.filter(({ source }) => /\bfunction truncate\s*\(/.test(source));
    assert.deepStrictEqual(defining.map(({ file }) => file), [MARKDOWN]);
    assert.match(fs.readFileSync(MARKDOWN, 'utf8'), /MAX_EXCERPT_LENGTH = 160/);
  });

  test('TR-548.2: truncateDetail is gone and the contract delegates to the shared core', () => {
    assert.deepStrictEqual(SOURCES.filter(({ source }) => /function truncateDetail/.test(source)), []);
    const contract = fs.readFileSync(BASELINE_CONTRACT, 'utf8');
    assert.match(contract, /MAX_STDERR_IN_MESSAGE/);
    assert.match(contract, /truncate\(/);
    assert.doesNotMatch(contract, /\.slice\(0, MAX_STDERR_IN_MESSAGE\)/);
  });

  test('TR-548.3: the byte-budgeted and grammar-aware helpers are documented as intentionally distinct', () => {
    const marked = SOURCES.filter(({ source }) => source.includes('INTENTIONALLY DISTINCT (#548)')).map(({ file }) => file);
    assert.deepStrictEqual(marked.sort(), [PLAN_DIRECTORY, SUBJECT_TRUNCATION].sort());
  });
});
