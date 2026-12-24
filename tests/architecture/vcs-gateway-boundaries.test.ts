/**
 * codeloop - VCS gateway architecture fitness tests (issue #577)
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const PROJECT_ROOT = path.resolve(__dirname, '../..');
const SRC_ROOT = path.join(PROJECT_ROOT, 'src');

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

function getSourceFiles(dir: string): string[] {
  const results: string[] = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...getSourceFiles(fullPath));
    } else if (entry.isFile() && (entry.name.endsWith('.ts') || entry.name.endsWith('.js'))) {
      results.push(fullPath);
    }
  }
  return results;
}

describe('VcsPlatformGateway hexagonal boundaries', () => {
  test('VcsPlatformGateway port exposes unified issue and PR operations without CLI syntax', () => {
    const portSource = fs.readFileSync(
      path.join(SRC_ROOT, 'ports', 'vcs-platform-gateway.ts'),
      'utf8'
    );
    assert.match(portSource, /export interface VcsPlatformGateway\b/);
    assert.match(portSource, /fetchIssue\(/);
    assert.match(portSource, /fetchIssueStrict\?\(/);
    assert.match(portSource, /createPullRequest\?\(/);
    assert.match(portSource, /applyLabels\?\(/);
    assert.match(portSource, /commentOnIssue\?\(/);
    assert.strictEqual(
      /\b(?:child_process|execSync|execFileSync|spawnSync)\b/.test(stripComments(portSource)),
      false
    );
    assert.strictEqual(
      /\b(?:gh|tea)\s+(?:issue|issues|pr|pulls|comments|label|labels)\b/.test(stripComments(portSource)),
      false
    );
  });

  test('CliTeaGateway implements VcsPlatformGateway and uses argv-only child_process calls', () => {
    const teaSource = fs.readFileSync(
      path.join(SRC_ROOT, 'infrastructure', 'cli-tea-gateway.ts'),
      'utf8'
    );
    assert.match(teaSource, /class\s+CliTeaGateway\s+implements\s+VcsPlatformGateway\b/);
    assert.match(teaSource, /from\s+'child_process'/);
    assert.strictEqual(/\bexecSync\s*\(/.test(teaSource), false);
    assert.strictEqual(/shell\s*:\s*true/.test(teaSource), false);
    assert.ok(teaSource.includes('runTeaArgs'));
    assert.match(teaSource, /applyLabels\s*\(/);
    assert.match(teaSource, /commentOnIssue\s*\(/);
    assert.match(teaSource, /fetchIssue\s*\(/);
  });

  test('GitHub gateway alias shim re-exports the generic port names', () => {
    const githubShim = fs.readFileSync(
      path.join(SRC_ROOT, 'ports', 'github-gateway.ts'),
      'utf8'
    );
    const indexSource = fs.readFileSync(path.join(SRC_ROOT, 'ports', 'index.ts'), 'utf8');
    assert.ok(githubShim.includes('VcsPlatformGateway'));
    assert.ok(githubShim.includes('GitHubGateway'));
    assert.match(indexSource, /vcs-platform-gateway/);
    assert.match(indexSource, /VcsPlatformGateway/);
    assert.ok(indexSource.includes('GitHubGateway'));
    assert.strictEqual(typeof require('../../dist/ports').formatIssueForPrompt, 'function');
  });

  test('domain layer contains no platform CLI syntax and adapters stay in infrastructure', () => {
    const domainSource = getSourceFiles(path.join(SRC_ROOT, 'domain'))
      .map((file) => fs.readFileSync(file, 'utf8'))
      .join('\n');
    assert.strictEqual(
      /\b(?:gh|tea)\s+(?:issue|issues|pr|pulls|comments|label|labels)\b/.test(stripComments(domainSource)),
      false
    );
    assert.ok(fs.existsSync(path.join(SRC_ROOT, 'infrastructure', 'cli-tea-gateway.ts')));
    assert.ok(fs.existsSync(path.join(SRC_ROOT, 'ports', 'vcs-platform-gateway.ts')));
  });
});
