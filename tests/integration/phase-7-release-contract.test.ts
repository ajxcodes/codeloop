/**
 * codeloop - Phase 7 release and documentation-sync contract (issue #616,
 * P7-REL-1 and P7-REL-2)
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const {
  SemVerCalculator,
  releaseLabelCreateCommand
} = require('../../dist/domain');

const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
const SKILL_DIR = path.join(PROJECT_ROOT, 'skills', 'codeloop');

function readProjectFile(relativePath: string): string {
  return fs.readFileSync(path.join(PROJECT_ROOT, relativePath), 'utf8');
}

describe('Phase 7 release contract (issue #616)', () => {
  test('P7-REL-1: the Phase 7 release definition pins 0.8.0, release:minor, main and the v0.8.0 post-release verification', () => {
    const definition = JSON.parse(readProjectFile('.codeloop/phases/phase-7.json'));

    assert.strictEqual(definition.collectorBranch, 'phase/7');
    assert.ok(String(definition.collectorBranch).startsWith('phase/'));
    assert.strictEqual(definition.baseBranch, 'main');
    assert.strictEqual(definition.release.targetVersion, '0.8.0');
    assert.strictEqual(definition.release.expectedSemVerLabel, 'release:minor');
    assert.strictEqual(definition.release.tagPolicy, 'required');
    assert.strictEqual(definition.release.tagPrefix, 'v');
    assert.strictEqual(definition.release.versionSource.file, 'package.json');
    assert.strictEqual(definition.release.versionSource.field, 'version');

    const checks: any[] = definition.postRelease.checks;
    assert.ok(Array.isArray(checks) && checks.length > 0);
    const tagCheck = checks.find(
      (check: any) =>
        check.type === 'checklist' &&
        (String(check.title ?? '').includes('v0.8.0') ||
          (Array.isArray(check.items) && check.items.join('\n').includes('v0.8.0'))) &&
        /tag|verification/i.test(`${check.id ?? ''} ${check.title ?? ''} ${check.items ?? ''}`)
    );
    assert.ok(tagCheck, 'postRelease.checks must include a v0.8.0 release-tag checklist');

    const evaluation = SemVerCalculator.evaluate([
      'feat(release): finality',
      'fix(release): docs'
    ]);
    assert.strictEqual(evaluation.releaseLabel, 'release:minor');

    const labelCommand = releaseLabelCreateCommand('release:minor');
    assert.ok(labelCommand.includes('gh label create release:minor'), labelCommand);
    assert.ok(labelCommand.includes('--force'), labelCommand);
  });

  test('P7-REL-2: the release workflow and documentation sync the SemVer milestone release and Phase 7 verification commands', () => {
    const ci = readProjectFile('.github/workflows/ci.yml');
    assert.match(ci, /github\.ref == 'refs\/heads\/main'/);
    assert.match(ci, /if:\s*github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'/);
    assert.match(ci, /uses:\s*ajxcodes\/auto-tag@[0-9a-f]{40}\b/);
    assert.match(ci, /default-bump:\s*patch/);
    assert.match(ci, /package-json:\s*'true'/);
    assert.match(ci, /create-release:\s*'true'/);
    assert.match(ci, /git tag -f "\$MAJOR(?:_TAG)?" "\$NEW_TAG"/);
    assert.match(ci, /git tag -f "\$\{MAJOR(?:_TAG)?\}\.x" "\$NEW_TAG"/);
    assert.match(ci, /git tag -f "latest" "\$NEW_TAG"/);
    assert.match(ci, /git push -f origin "\$MAJOR(?:_TAG)?" "\$\{MAJOR(?:_TAG)?\}\.x" "latest"/);

    const phaseDoc = readProjectFile('docs/phase-orchestration.md');
    for (const token of [
      'release:major',
      'release:minor',
      'release:patch',
      'ajxcodes/auto-tag',
      'Phase 7',
      '0.8.0',
      'phase/7',
      'codeloop verify'
    ]) {
      assert.ok(phaseDoc.includes(token), `docs/phase-orchestration.md must name '${token}'`);
    }
    assert.match(phaseDoc, /##\s+Milestone Release & SemVer Workflow/);
    assert.match(phaseDoc, /auto-tag/i);

    const readme = readProjectFile('README.md');
    const readmeLines = readme.split('\n');
    assert.ok(
      readmeLines.some((line) => line.startsWith('| `codeloop verify')),
      'README command table must include a `codeloop verify` row'
    );
    assert.ok(
      readmeLines.some((line) => line.startsWith('| `codeloop rebuild-state')),
      'README command table must include a `codeloop rebuild-state` row'
    );
    for (const link of [
      'docs/event-ledger.md',
      'docs/phase-orchestration.md',
      'docs/architecture-audit-phase-7.md',
      'docs/mcp-server.md'
    ]) {
      assert.ok(readme.includes(link), `README must link ${link}`);
    }

    const cliRef = readProjectFile('skills/codeloop/references/cli-reference.md');
    for (const token of ['codeloop swarm', 'codeloop mcp', 'docs/mcp-server.md', 'codeloop verify']) {
      assert.ok(cliRef.includes(token), `cli-reference.md must name '${token}'`);
    }

    const skillPath = path.join(SKILL_DIR, 'SKILL.md');
    const skill = fs.readFileSync(skillPath);
    assert.ok(
      Buffer.byteLength(skill, 'utf8') <= 24000,
      `SKILL.md is ${Buffer.byteLength(skill, 'utf8')} bytes; ceiling is 24000`
    );
    const skillText = skill.toString('utf8');
    for (const doc of ['lifecycle-stages.md', 'cli-reference.md', 'invocation-payloads.md']) {
      const link = `references/${doc}`;
      assert.ok(skillText.includes(link), `SKILL.md must link ${link}`);
      const resolved = path.join(SKILL_DIR, link);
      assert.ok(fs.existsSync(resolved), `missing reference doc ${link}`);
      assert.ok(fs.statSync(resolved).size > 0, `reference doc ${link} must be non-empty`);
    }
  });
});
