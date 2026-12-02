/**
 * codeloop - repository hygiene (#333 AC6)
 *
 * The four scratch artifacts that were tracked at the repository root are one
 * `git rm` each. Removing them from the INDEX is what keeps the commit gate
 * (`git add -A`) from re-staging them; removing them from the working tree is
 * what keeps them out of a future `git add`.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const SCRATCH_ARTIFACTS = ['issue-pr-injection.md', 'new-issue.md', 'next1.json', 'next2.json'];

// Issue #556: the default suite's skip and repository-slug residuals.
const RELEASE_LABEL_TEST = path.join(REPO_ROOT, 'tests', 'presentation', 'cli-release-label.test.ts');
const DISCOVERY_REPORT_TEST = path.join(REPO_ROOT, 'tests', 'domain', 'discovery-report.test.ts');
const CALIBRATION_DIR = path.join(REPO_ROOT, 'tests', 'fixtures', 'discovery-calibration');

describe('repository hygiene (#333 AC6)', () => {
  test('HYG-333-1 the scratch artifacts are untracked (#333 AC6)', () => {
    const output = execFileSync('git', ['-c', 'safe.directory=*', 'ls-files', '--', ...SCRATCH_ARTIFACTS], {
      cwd: REPO_ROOT,
      encoding: 'utf8'
    });

    const tracked = output
      .split('\n')
      .map((line: string) => line.trim())
      .filter((line: string) => line.length > 0);

    assert.deepStrictEqual(tracked, []);
  });

  test('HYG-333-2 the scratch artifacts are absent from the working tree (#333 AC6)', () => {
    const present = SCRATCH_ARTIFACTS.filter((name: string) =>
      fs.existsSync(path.join(REPO_ROOT, name))
    );

    assert.deepStrictEqual(present, []);
  });

  test('HYG-556-1 the default suite\'s skip and repository-slug residuals are gone (#528, #532)', () => {
    const releaseLabelSource = fs.readFileSync(RELEASE_LABEL_TEST, 'utf8');
    const discoverySource = fs.readFileSync(DISCOVERY_REPORT_TEST, 'utf8');

    assert.ok(!releaseLabelSource.includes('ajxcodes/agyloop'));
    assert.ok(!releaseLabelSource.includes('t.skip'));
    assert.ok(!discoverySource.includes('t.skip'));
    assert.ok(fs.readdirSync(CALIBRATION_DIR).filter((name: string) => name.endsWith('.md')).length >= 5);
  });
});
