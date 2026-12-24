const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
const SKILL_DIR = path.join(PROJECT_ROOT, 'skills', 'codeloop');
const SKILL_PATH = path.join(SKILL_DIR, 'SKILL.md');
const REFERENCES_DIR = path.join(SKILL_DIR, 'references');
const REFERENCE_DOCS = ['lifecycle-stages.md', 'cli-reference.md', 'invocation-payloads.md'];

const { CLI_DOCUMENTED_COMMANDS } = require('../../dist/domain');

function readSkill(): string {
  return fs.readFileSync(SKILL_PATH, 'utf8');
}

describe('Skill guardrails and size ceiling (#615)', () => {
  test('TR-615.5: SKILL.md is reduced under the 24000-byte ceiling and links its reference docs', () => {
    const skill = readSkill();
    const bytes = Buffer.byteLength(skill, 'utf8');
    assert.ok(bytes <= 24000, `SKILL.md is ${bytes} bytes; ceiling is 24000`);

    for (const doc of REFERENCE_DOCS) {
      const full = path.join(REFERENCES_DIR, doc);
      assert.ok(fs.existsSync(full), `missing reference doc ${doc}`);
      assert.ok(fs.statSync(full).size > 0, `reference doc ${doc} must be non-empty`);
      assert.ok(skill.includes(`references/${doc}`), `SKILL.md must link references/${doc}`);
    }

    const linkPattern = /\[[^\]]*\]\(([^)]+)\)/g;
    let match: RegExpExecArray | null;
    while ((match = linkPattern.exec(skill)) !== null) {
      const target = match[1];
      if (/^https?:\/\//i.test(target)) continue;
      if (!target.includes('references/')) continue;
      const resolved = path.resolve(SKILL_DIR, target);
      assert.ok(fs.existsSync(resolved), `relative link ${target} must resolve`);
      assert.ok(fs.statSync(resolved).size > 0, `relative link ${target} must be non-empty`);
    }

    const mentioned = new Set<string>();
    const commandPattern = /\bcodeloop ([a-z][a-z-]*)/g;
    while ((match = commandPattern.exec(skill)) !== null) {
      mentioned.add(match[1]);
    }
    for (const command of mentioned) {
      assert.ok(
        CLI_DOCUMENTED_COMMANDS.includes(command),
        `SKILL.md mentions \`codeloop ${command}\`, which is not a documented CLI command`
      );
    }
  });

  test('TR-615.6: every enforced guardrail sentence remains present in SKILL.md', () => {
    const skill = readSkill();
    const lines = skill.split('\n');

    const predicates: Array<{ name: string; pattern: RegExp }> = [
      { name: 'zero direct root mutation', pattern: /Zero Direct Root Mutation/ },
      { name: 'root mutation ban', pattern: /STRICTLY PROHIBITED/ },
      { name: 'no direct source edits', pattern: /Directly editing source code files/ },
      { name: 'anti-inception contract', pattern: /Anti-Inception Guardrails/ },
      { name: 'anti-inception ban', pattern: /Subagents must NEVER call `invoke_subagent`/ },
      { name: 'forced-transition ban', pattern: /bypass the `QUALITY_GATE` or `REVIEW`/ },
      { name: 'forced-transition skip ban', pattern: /Forced transitions that skip these stages are forbidden/ },
      { name: 'worktree isolation', pattern: /Worktree Isolation Guardrails/ },
      { name: 'worktree error', pattern: /WorktreeCreationError/ },
      { name: 'worktree path', pattern: /\.worktrees\/<task-id>/ },
      { name: 'gate evidence rule', pattern: /The gate exits with evidence or it does not exit at all/ },
      { name: 'gate report marker', pattern: /GATE_REPORT_JSON/ },
      { name: 'gate report command', pattern: /codeloop gate-report --issue <n> --report-file <path>/ },
      { name: 'gate command contract', pattern: /Gate command contract/ },
      { name: 'committed-tree assertion refusal', pattern: /git diff --exit-code/ },
      { name: 'workflow linter composition', pattern: /\.github\/workflows\/\*\*/ },
      { name: 'review actionability rule', pattern: /request a change/ },
      { name: 'review non-blocking affirmation', pattern: /not counted as blocking/ },
      { name: 'refutation mandatory reason', pattern: /reason is mandatory/ },
      { name: 'refutation APPROVED scope', pattern: /only a filed `APPROVED` verdict can be refuted/ },
      { name: 'refutation stderr surface', pattern: /stderr/ },
      { name: 'TRIAGE terminal exit', pattern: /merged or closed/i },
      { name: 'TRIAGE COMPLETED record', pattern: /records `COMPLETED`/ },
      { name: 'TRIAGE no resume', pattern: /no `codeloop resume`/ },
      { name: 'next read-only qualification', pattern: /never advances[^.]*except/ },
      { name: 'TRIAGE dismissal marker', pattern: /dismissal marker/ },
      { name: 'TRIAGE notes flag', pattern: /-m "<notes>"/ },
      { name: 'stale-build triage dismiss', pattern: /triage dismiss/ },
      { name: 'stale-build worktree clean', pattern: /worktree clean/ },
      { name: 'missing dist literal', pattern: /dist\/presentation\/cli\.js is missing/ },
      { name: 'implement no-sync literal', pattern: /implement --no-sync/ },
      { name: 'create-pr delivery opt-in', pattern: /--create-pr/ },
      { name: 'phase command', pattern: /codeloop phase/ },
      { name: 'phase next', pattern: /phase next/ },
      { name: 'phase dry-run', pattern: /--dry-run/ },
      { name: 'phase json', pattern: /--json/ },
      { name: 'phase out', pattern: /--out/ },
      { name: 'phase operator-owned', pattern: /Operator-owned|operator-owned/ },
      { name: 'collector auto-close caveat', pattern: /auto-close/i },
      { name: 'collector closing keyword', pattern: /closing keyword/i },
      { name: 'collector conditional remedy', pattern: /does not close the issue on merge/ },
      { name: 'collector sync compensator', pattern: /codeloop sync/ },
      { name: 'commit provenance sidecar', pattern: /\.provenance\.json/ },
      { name: 'migration script', pattern: /migrate\.sh/ },
      { name: 'migration default source', pattern: /defaults to the current repository/ }
    ];

    for (const predicate of predicates) {
      assert.match(skill, predicate.pattern, `SKILL.md lost guardrail: ${predicate.name}`);
    }

    assert.ok(
      lines.some((line: string) => line.startsWith('Read-only commands') && line.includes('bare `codeloop triage`')),
      'SKILL.md must carry the read-only commands line'
    );
    assert.ok(
      lines.some((line: string) => line.includes('other git/gh-writing families') && line.includes('`codeloop worktree prune`')),
      'SKILL.md must carry the git/gh-writing families line'
    );
    assert.ok(
      lines.some((line: string) => line.includes('pull') && line.includes('stale')),
      'SKILL.md must document that a sync pull can make the build stale'
    );
    assert.ok(!skill.includes('codeloop triage list'), 'SKILL.md must not document triage list');
    assert.doesNotMatch(skill, /will not auto-close|does NOT auto-close|does \*\*not\*\* auto-close/);
    assert.doesNotMatch(skill, /never clears one/);
    assert.doesNotMatch(skill, /only \*reports\* a pause/);

    const refutationParagraphs = skill
      .split(/\n\s*\n/)
      .filter((paragraph: string) => paragraph.includes('--refute'));
    assert.ok(
      refutationParagraphs.some(
        (paragraph: string) => /APPROVED/.test(paragraph) && /stderr/i.test(paragraph)
      ),
      'SKILL.md --refute paragraph must state the APPROVED scope and stderr surface'
    );
  });
});
