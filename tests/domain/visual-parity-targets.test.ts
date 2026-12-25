const { test, describe } = require('node:test');
const assert = require('node:assert');

const {
  parseQualityGateTargets,
  lintGateTargetRejections,
  GATE_TARGET_RULE_UNEXECUTABLE_TARGET
} = require('../../dist/domain');

describe('visual-parity Quality Gate Targets directives (issue #613)', () => {
  test('VP-T1: parses a valid visual-parity directive without adding it to executable commands', () => {
    const plan = [
      '### Quality Gate Targets',
      '',
      '- visual-parity: {"url":"http://127.0.0.1:3000/","baselineDir":"tests/visual/baseline","widths":[375,768,1280]}',
      '',
      '- `npm run lint`'
    ].join('\n');

    const parsed = parseQualityGateTargets(plan);

    assert.ok(parsed.visualParity, 'visualParity spec must parse');
    assert.deepStrictEqual(parsed.visualParity.widths, [375, 768, 1280]);
    assert.strictEqual(parsed.visualParity.url, 'http://127.0.0.1:3000/');
    assert.deepStrictEqual(parsed.commands, ['npm run lint']);
    assert.strictEqual(parsed.rejections.length, 0);
    assert.ok(!parsed.unparsed.some((line: string) => line.includes('visual-parity')));
  });

  test('VP-T2: refuses a malformed visual-parity directive as an unexecutable target rejection', () => {
    const plan = [
      '### Quality Gate Targets',
      '',
      '- visual-parity: {"url":"","widths":[375,768,1280]}',
      '',
      '- `npm run lint`'
    ].join('\n');

    const parsed = parseQualityGateTargets(plan);

    assert.strictEqual(parsed.visualParity, null);
    assert.strictEqual(parsed.rejections[0].reason, 'invalid-visual-parity');
    assert.ok(parsed.rejections[0].detail);
    assert.strictEqual(
      lintGateTargetRejections(parsed)[0].rule,
      GATE_TARGET_RULE_UNEXECUTABLE_TARGET
    );
    assert.ok(parsed.unparsed.some((line: string) => line.includes('visual-parity')));
  });
});
