const { test, describe } = require('node:test');
const assert = require('node:assert');

const {
  PhaseDefinition,
  PHASE_INVARIANT_SECTIONS,
  PHASE_PROMPT_HEADINGS,
  renderPhasePrompt
} = require('../../dist/domain');
const { makePhaseDefinition } = require('../helpers/phase-fixtures.ts');

function sectionsOf(prompt: string): Map<string, string> {
  const map = new Map<string, string>();
  const parts = prompt.split(/\n(?=## )/);
  for (const part of parts) {
    const match = part.match(/^## ([^\n]+)/);
    if (match) map.set(match[1], part);
  }
  return map;
}

describe('renderPhasePrompt', () => {
  test('PH-PROMPT-1 renders deterministically with every invariant section once', () => {
    const def = PhaseDefinition.parse(makePhaseDefinition());
    const a = renderPhasePrompt(def);
    const b = renderPhasePrompt(def);
    assert.strictEqual(a, b);

    for (const heading of Object.values(PHASE_PROMPT_HEADINGS) as string[]) {
      const count = a.split(heading).length - 1;
      assert.strictEqual(count, 1, `${heading} must appear exactly once, got ${count}`);
    }
    assert.ok(a.includes('## Phase Metadata'));
    assert.ok(a.includes('subagent'));
    assert.ok(a.includes('APPROVAL'));
    assert.ok(a.includes('QUALITY_GATE'));
    assert.ok(a.includes('REVIEW'));
    assert.ok(a.includes('TRIAGE'));
    assert.ok(a.includes('force-push'));
    assert.ok(a.includes('admin merge'));
    assert.ok(a.includes('never delete or move a published tag'));
    assert.ok(a.includes('[REDACTED]') === false);
  });

  test('PH-PROMPT-2 changing a phase field changes only its corresponding prompt section', () => {
    const baseDef = PhaseDefinition.parse(makePhaseDefinition());
    const base = renderPhasePrompt(baseDef);
    const baseSections = sectionsOf(base);
    const invariantSnapshot = PHASE_INVARIANT_SECTIONS.map((s: any) => baseSections.get(s.heading.replace(/^## /, '')));

    const variants: Array<{ raw: any; heading: string }> = [
      { raw: { ...makePhaseDefinition(), title: 'Different Title' }, heading: 'Phase Metadata' },
      {
        raw: {
          ...makePhaseDefinition(),
          issues: [
            { number: 701, rationale: 'first', mode: 'bug', risks: ['risk A'] },
            { number: 702, rationale: 'second', mode: 'enhancement', risks: [] }
          ]
        },
        heading: 'Ordered Issues'
      },
      {
        raw: (() => {
          const d = makePhaseDefinition();
          d.release.targetVersion = '2.3.4';
          return d;
        })(),
        heading: 'Release Policy'
      },
      {
        raw: {
          ...makePhaseDefinition(),
          postRelease: {
            checks: [
              { id: 'other-check', title: 'Other', type: 'checklist', items: ['Confirm other'], readOnly: true }
            ]
          }
        },
        heading: 'Post-Release Checks'
      },
      { raw: { ...makePhaseDefinition(), standingRules: ['A brand new standing rule.'] }, heading: 'Standing Rules' }
    ];

    for (const variant of variants) {
      const rendered = renderPhasePrompt(PhaseDefinition.parse(variant.raw));
      const sections = sectionsOf(rendered);
      for (const [heading, body] of baseSections.entries()) {
        if (heading === variant.heading) {
          assert.notStrictEqual(sections.get(heading), body, `${heading} should have changed`);
        } else {
          assert.strictEqual(sections.get(heading), body, `${heading} must not change when ${variant.heading} changes`);
        }
      }
      for (const heading of Object.values(PHASE_PROMPT_HEADINGS) as string[]) {
        const key = heading.replace(/^## /, '');
        assert.strictEqual(sections.get(key), baseSections.get(key));
      }
    }
    assert.strictEqual(invariantSnapshot.length, PHASE_INVARIANT_SECTIONS.length);
  });

  test('PH-PROMPT-3 prompt contains no Lookout-specific literals and redacts secrets', () => {
    const raw: any = makePhaseDefinition();
    raw.title = 'Phase 593 ghp_abcdefghijklmnopqrstuvwxyz0123456789';
    raw.standingRules = [
      'Contact https://user:pass@host/path and https://private.example.com/dashboard',
      'Use api_key=supersecretvalue only in environment'
    ];
    raw.reporting = { updateUmbrella: true, redactPatterns: ['private\\.example\\.com'] };
    const def = PhaseDefinition.parse(raw);
    const prompt = renderPhasePrompt(def);
    for (const banned of ['Lookout', 'lookout', 'tests/test_architecture.py', 'rtsp://', 'camera-host']) {
      assert.ok(!prompt.includes(banned), `prompt must not contain ${banned}`);
    }
    assert.ok(!prompt.includes('ghp_abcdefghijklmnopqrstuvwxyz0123456789'));
    assert.ok(!prompt.includes('user:pass'));
    assert.ok(!prompt.includes('supersecretvalue'));
    assert.ok(!prompt.includes('private.example.com'));
    assert.ok(prompt.includes('[REDACTED]'));
  });
});
