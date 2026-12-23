/**
 * codeloop - TRIAGE evidence key builders (issue #573)
 *
 * TEK1 - ci and operator-note keys are namespaced and deterministic
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');

const {
  ciCheckEvidenceKey,
  operatorNoteEvidenceKey
} = require('../../dist/application');

describe('TRIAGE evidence keys (issue #573)', () => {
  test('TEK1: ci and operator-note keys are namespaced and deterministic', () => {
    assert.strictEqual(ciCheckEvidenceKey(42, 'abc123'), 'ci:42:abc123');
    assert.strictEqual(
      operatorNoteEvidenceKey('  Fix   the Bug '),
      operatorNoteEvidenceKey('fix the bug')
    );
    assert.match(operatorNoteEvidenceKey('fix the bug'), /^note:[0-9a-f]{64}$/);
  });
});
