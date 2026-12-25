/**
 * codeloop - Architecture Fitness Test: single-sourced package version (issue #569)
 *
 * `package.json#version` is the only hand-edited version source. These
 * assertions pin the derivation (generated domain constant + plugin manifest)
 * and the AC5 scan, and they read SOURCE TEXT only, so the file runs before any
 * build — which is what lets the gate catch a committed drift before the
 * `prebuild` hook can heal it.
 */
const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');

const PROJECT_ROOT = path.resolve(__dirname, '../..');
const PKG = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));
const LOCK = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package-lock.json'), 'utf8'));
const PLUGIN = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'plugin.json'), 'utf8'));
const README = fs.readFileSync(path.join(PROJECT_ROOT, 'README.md'), 'utf8');
const SRC_DIR = path.join(PROJECT_ROOT, 'src');
const TESTS_DIR = path.join(PROJECT_ROOT, 'tests');
const GENERATED = path.join(SRC_DIR, 'domain/cli-version.generated.ts');
const CONTRACT = path.join(SRC_DIR, 'domain/cli-contract.ts');
const SYNC_SCRIPT = path.join(PROJECT_ROOT, 'bin/sync-version.js');

// VERSION-FIXTURE(#569): the release this issue cuts. This is the ONE file
// allowed to carry the literal outside the generated module; the scanner below
// treats a file carrying this marker as a labelled fixture and pins that the
// list of such files is exactly this one.
const RELEASE_VERSION = '0.8.0';
const FIXTURE_MARKER = 'VERSION-FIXTURE(#569)';

// Release-contract fixtures intentionally pin the upcoming release version
// before package.json is bumped to it, so they must be allowed to name it.
const RELEASE_CONTRACT_FIXTURES = new Set([
  'tests/integration/phase-7-finality-e2e.test.ts',
  'tests/integration/phase-7-release-contract.test.ts'
]);

function walk(dir: string): string[] {
  const found: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...walk(full));
    else if (entry.isFile() && entry.name.endsWith('.ts')) found.push(full);
  }
  return found;
}

const SOURCES = [...walk(SRC_DIR), ...walk(TESTS_DIR)].map((file) => ({
  rel: path.relative(PROJECT_ROOT, file).split(path.sep).join('/'),
  source: fs.readFileSync(file, 'utf8')
}));

/** Offending `<rel>:<line>: <text>` hits for a string or RegExp needle. */
function scanProblems(needle: string | RegExp): string[] {
  const hits: string[] = [];
  for (const { rel, source } of SOURCES) {
    if (rel === 'src/domain/cli-version.generated.ts') continue;
    if (RELEASE_CONTRACT_FIXTURES.has(rel)) continue;
    if (source.includes(FIXTURE_MARKER)) continue;
    const match = (line: string) => (needle instanceof RegExp ? needle.test(line) : line.includes(needle));
    source.split('\n').forEach((line: string, index: number) => {
      if (match(line)) hits.push(`${rel}:${index + 1}: ${line.trim()}`);
    });
  }
  return hits;
}

function labelledFixtures() {
  return SOURCES.filter(({ source }) => source.includes(FIXTURE_MARKER)).map(({ rel }) => rel);
}

function runSync(args: string[], cwd: string) {
  return spawnSync(process.execPath, [SYNC_SCRIPT, ...args], { encoding: 'utf-8', cwd });
}

describe('single-sourced package version (issue #569)', () => {
  test('VS1: package.json is the single hand-edited version source and pins the release', () => {
    assert.strictEqual(RELEASE_VERSION, '0.8.0');
    assert.strictEqual(PKG.version, RELEASE_VERSION);
  });

  test('VS2: package-lock.json mirrors the package version at every root field', () => {
    assert.strictEqual(LOCK.version, PKG.version);
    assert.strictEqual(LOCK.packages[''].version, PKG.version);
  });

  test('VS3: plugin.json version equals package.json version', () => {
    assert.strictEqual(PLUGIN.version, PKG.version);
  });

  test('VS4: the generated domain constant is exactly the package version', () => {
    const generated = fs.readFileSync(GENERATED, 'utf8');
    assert.ok(generated.includes(`export const CLI_VERSION = '${PKG.version}' as const;`));
    assert.strictEqual((generated.match(/CLI_VERSION/g) || []).length, 1);
    assert.match(generated, /GENERATED FILE/);
  });

  test('VS5: cli-contract re-exports the generated constant and hardcodes no version', () => {
    const contract = fs.readFileSync(CONTRACT, 'utf8');
    assert.ok(contract.includes("export { CLI_VERSION } from './cli-version.generated';"));
    assert.doesNotMatch(contract, /CLI_VERSION\s*=\s*['"]/);
  });

  test('VS6: no package-version literal survives in src/ or tests/', () => {
    assert.deepStrictEqual(scanProblems(PKG.version), []);
    assert.deepStrictEqual(labelledFixtures(), ['tests/architecture/version-single-source.test.ts']);
  });

  test('VS7: no CLI version banner literal survives in src/ or tests/', () => {
    assert.deepStrictEqual(scanProblems(/codeloop v\d+\.\d+\.\d+/), []);
  });

  test('VS8: README pins no package version', () => {
    assert.doesNotMatch(README, /Core Capabilities \(v\d+\.\d+\.\d+\)/);
    assert.doesNotMatch(README, /codeloop --version[^\n]*#\s*v?\d+\.\d+\.\d+/);
    assert.match(README, /codeloop --version\s*#\s*prints the version from package\.json/);
  });

  test('VS9: sync-version --check passes here and reports drift on a fixture', () => {
    const clean = runSync(['--check'], PROJECT_ROOT);
    assert.strictEqual(clean.status, 0, `${clean.stdout}\n${clean.stderr}`);

    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-version-'));
    try {
      fs.writeFileSync(path.join(fixture, 'package.json'), JSON.stringify({ name: 'fixture', version: '9.9.9' }, null, 2) + '\n');
      fs.writeFileSync(path.join(fixture, 'plugin.json'), JSON.stringify({ name: 'fixture', version: '0.0.0' }, null, 2) + '\n');

      const drifted = runSync(['--check', '--root', fixture], PROJECT_ROOT);
      assert.strictEqual(drifted.status, 1);
      assert.match(`${drifted.stdout}${drifted.stderr}`, /plugin\.json/);

      const synced = runSync(['--root', fixture], PROJECT_ROOT);
      assert.strictEqual(synced.status, 0, `${synced.stdout}\n${synced.stderr}`);

      const plugin = JSON.parse(fs.readFileSync(path.join(fixture, 'plugin.json'), 'utf8'));
      assert.strictEqual(plugin.version, '9.9.9');
      const generated = fs.readFileSync(path.join(fixture, 'src/domain/cli-version.generated.ts'), 'utf8');
      assert.ok(generated.includes("export const CLI_VERSION = '9.9.9' as const;"));

      const rechecked = runSync(['--check', '--root', fixture], PROJECT_ROOT);
      assert.strictEqual(rechecked.status, 0, `${rechecked.stdout}\n${rechecked.stderr}`);
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });
});
