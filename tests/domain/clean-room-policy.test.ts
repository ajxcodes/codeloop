/**
 * codeloop - CleanRoomPolicy value object tests (issue #614)
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');

const {
  CleanRoomPolicy,
  parseCleanRoomViolations,
  formatCleanRoomPolicySection,
  CLEAN_ROOM_POLICY_HEADING,
  ValidationError
} = require('../../dist/domain');

describe('CleanRoomPolicy value object (issue #614)', () => {
  test('clean-room policy normalizes lists and round-trips through snapshot JSON', () => {
    const policy = CleanRoomPolicy.fromLists({
      allowedInputs: [' specs/spec.md ', 'specs/spec.md', 'screenshots/*.png'],
      forbiddenPaths: [' reference-src/** ']
    });

    assert.deepStrictEqual([...policy.allowedInputs], ['specs/spec.md', 'screenshots/*.png']);
    assert.deepStrictEqual([...policy.forbiddenPaths], ['reference-src/**']);
    assert.deepStrictEqual(policy.toJSON(), {
      enabled: true,
      allowedInputs: ['specs/spec.md', 'screenshots/*.png'],
      forbiddenPaths: ['reference-src/**']
    });

    const roundTripped = CleanRoomPolicy.fromJSON(policy.toJSON());
    assert.ok(roundTripped, 'a valid serialized policy must hydrate');
    assert.deepStrictEqual([...roundTripped.allowedInputs], [...policy.allowedInputs]);
    assert.deepStrictEqual([...roundTripped.forbiddenPaths], [...policy.forbiddenPaths]);

    assert.strictEqual(CleanRoomPolicy.fromJSON(null), null);
    assert.strictEqual(
      CleanRoomPolicy.fromJSON({ enabled: true, allowedInputs: [], forbiddenPaths: [] }),
      null
    );

    assert.throws(
      () => CleanRoomPolicy.fromLists({ allowedInputs: [], forbiddenPaths: ['reference-src/**'] }),
      (err: unknown) => err instanceof ValidationError
    );
    assert.throws(
      () => CleanRoomPolicy.fromLists({ allowedInputs: ['specs/spec.md'], forbiddenPaths: [] }),
      (err: unknown) => err instanceof ValidationError
    );
    assert.throws(
      () => CleanRoomPolicy.fromLists({ allowedInputs: ['   '], forbiddenPaths: ['reference-src/**'] }),
      (err: unknown) => err instanceof ValidationError
    );

    const section = formatCleanRoomPolicySection(policy);
    assert.ok(section.includes(CLEAN_ROOM_POLICY_HEADING));
    assert.ok(section.includes('### Clean Room Input Policy (CLEAN_ROOM)'));
    assert.ok(section.includes('not an OS sandbox'));
    assert.ok(section.includes('specs/spec.md'));
    assert.ok(section.includes('screenshots/*.png'));
    assert.ok(section.includes('reference-src/**'));

    const reviewerSection = formatCleanRoomPolicySection(policy, { reviewer: true });
    assert.ok(reviewerSection.includes('CLEAN_ROOM_VIOLATION: <forbidden-path> | <evidence>'));
    assert.ok(reviewerSection.includes('CHANGES_REQUESTED'));
  });

  test('clean-room violation parser extracts path and evidence from marker lines', () => {
    const violations = parseCleanRoomViolations(
      [
        'CLEAN_ROOM_VIOLATION: reference-src/a.ts | copied into src/b.ts',
        'not a marker line',
        '- CLEAN_ROOM_VIOLATION: reference-src/a.ts | copied into src/b.ts',
        '* CLEAN_ROOM_VIOLATION: reference-src/b.ts | second access',
        'CLEAN_ROOM_VIOLATION: reference-src/c.ts',
        'CLEAN_ROOM_VIOLATION: | evidence'
      ].join('\n')
    );

    assert.deepStrictEqual(violations, [
      { path: 'reference-src/a.ts', evidence: 'copied into src/b.ts' },
      { path: 'reference-src/b.ts', evidence: 'second access' },
      { path: 'reference-src/c.ts', evidence: '(evidence not recorded)' },
      { path: '(unspecified forbidden path)', evidence: 'CLEAN_ROOM_VIOLATION: | evidence' }
    ]);
    assert.deepStrictEqual(parseCleanRoomViolations(null), []);
    assert.deepStrictEqual(parseCleanRoomViolations('REVIEW_SUMMARY: clean'), []);
  });
});
