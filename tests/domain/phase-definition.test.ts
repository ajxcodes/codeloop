const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { PhaseDefinition, PhaseOrchestrationError } = require('../../dist/domain');
const { makePhaseDefinition } = require('../helpers/phase-fixtures.ts');

function expectMalformed(mutator: (raw: any) => void, expectedPathPart?: string) {
  const raw = makePhaseDefinition();
  mutator(raw);
  assert.throws(
    () => PhaseDefinition.parse(raw),
    (err: any) => {
      assert.ok(err instanceof PhaseOrchestrationError);
      assert.strictEqual(err.code, 'malformed_definition');
      if (expectedPathPart) {
        assert.ok(
          String(err.details && err.details.path).includes(expectedPathPart),
          `expected details.path to include '${expectedPathPart}', got '${err.details && err.details.path}'`
        );
      }
      return true;
    }
  );
}

describe('PhaseDefinition', () => {
  test('PH-DEF-1 parses a complete valid phase definition with defaults', () => {
    const raw: any = makePhaseDefinition();
    raw.issues = [
      { number: 601, rationale: 'first', mode: 'bug', risks: ['touches parser'] },
      { number: 602, rationale: 'second', mode: 'plan', risks: [] }
    ];
    raw.postRelease = undefined;
    raw.reporting = undefined;
    raw.mergePolicy = undefined;
    raw.waitPolicy = undefined;
    raw.baseBranch = undefined;
    raw.release.baseBranch = 'main';
    const def = PhaseDefinition.parse(raw as never);
    assert.strictEqual(def.collectorBranch, 'phase/593-smoke');
    assert.strictEqual(def.baseBranch, 'main');
    assert.strictEqual(def.mergePolicy.method, 'merge');
    assert.strictEqual(def.mergePolicy.allowNoChecks, false);
    assert.strictEqual(def.waitPolicy.checkTimeoutSeconds, 900);
    assert.strictEqual(def.issues.length, 2);
    assert.deepStrictEqual([...def.postRelease.checks], []);
    assert.strictEqual(def.reporting.updateUmbrella, true);
  });

  test('PH-DEF-2 rejects malformed definitions with named field errors', () => {
    expectMalformed((raw) => { raw.unknownTop = true; });
    expectMalformed((raw) => { raw.mergePolicy.unknownNested = true; });
    expectMalformed((raw) => { raw.schemaVersion = 2; }, 'schemaVersion');
    expectMalformed((raw) => { raw.id = 'Bad ID'; }, 'id');
    expectMalformed((raw) => { raw.release.versionSource.file = '/etc/passwd'; }, 'versionSource.file');
    expectMalformed((raw) => { raw.release.versionSource.file = '../package.json'; }, 'versionSource.file');
    expectMalformed((raw) => { raw.release.targetVersion = '1.0'; }, 'targetVersion');
    expectMalformed((raw) => { raw.release.expectedSemVerLabel = 'release:beta'; }, 'expectedSemVerLabel');
    expectMalformed((raw) => { raw.postRelease.checks[0].unknownCheckField = 1; }, 'postRelease.checks[0]');
  });

  test('PH-DEF-3 rejects umbrella, excluded, and duplicate issue ordering', () => {
    expectMalformed((raw) => {
      raw.issues = [{ number: raw.umbrellaIssue, rationale: 'umbrella', mode: 'auto', risks: [] }];
    });
    expectMalformed((raw) => {
      raw.issues = [{ number: 7, rationale: 'excluded', mode: 'auto', risks: [] }];
      raw.excludedIssues = [7];
    });
    expectMalformed((raw) => {
      raw.issues = [
        { number: 601, rationale: 'a', mode: 'auto', risks: [] },
        { number: 601, rationale: 'b', mode: 'auto', risks: [] }
      ];
    }, 'issues[1]');
    expectMalformed((raw) => { raw.excludedIssues = [5, 5]; }, 'excludedIssues');

    const valid: any = makePhaseDefinition();
    valid.issues = [
      { number: 610, rationale: 'first', mode: 'auto', risks: [] },
      { number: 620, rationale: 'second', mode: 'auto', risks: [] },
      { number: 630, rationale: 'third', mode: 'auto', risks: [] }
    ];
    const parsed = PhaseDefinition.parse(valid);
    assert.deepStrictEqual(parsed.issues.map((i: any) => i.number), [610, 620, 630]);
  });

  test('PH-DEF-4 rejects invalid merge, wait, release, and post-release policy values', () => {
    expectMalformed((raw) => { raw.mergePolicy.method = 'admin'; }, 'mergePolicy.method');
    for (const key of ['checkTimeoutSeconds', 'checkIntervalSeconds', 'maxTriageRounds', 'maxReviewRounds']) {
      expectMalformed((raw) => { raw.waitPolicy[key] = 0; }, `waitPolicy.${key}`);
    }
    expectMalformed((raw) => { raw.release.baseBranch = 'develop'; }, 'release.baseBranch');
    expectMalformed((raw) => { raw.release.tagPolicy = 'always'; }, 'release.tagPolicy');
    expectMalformed((raw) => {
      raw.postRelease.checks = [
        { id: 'deploy', title: 'Deploy', type: 'command', command: 'echo hi', readOnly: false }
      ];
    }, 'restoreCommand');

    const explicit: any = makePhaseDefinition();
    explicit.mergePolicy = { method: 'squash', allowNoChecks: true };
    const parsed = PhaseDefinition.parse(explicit);
    assert.strictEqual(parsed.mergePolicy.method, 'squash');
    assert.strictEqual(parsed.mergePolicy.allowNoChecks, true);
  });
});
