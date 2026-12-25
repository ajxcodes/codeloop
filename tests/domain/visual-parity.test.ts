const { test, describe } = require('node:test');
const assert = require('node:assert');

const {
  diffRgbaImages,
  composeVisualParityEvidence,
  isUiRelevantChange
} = require('../../dist/domain');

function solid(width: number, height: number, r: number, g: number, b: number) {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = r;
    data[i + 1] = g;
    data[i + 2] = b;
    data[i + 3] = 255;
  }
  return { width, height, data };
}

describe('visual parity domain (issue #613)', () => {
  test('VP-D1: diffRgbaImages scores identical images 1 with no regions', () => {
    const baseline = solid(20, 20, 10, 20, 30);
    const candidate = solid(20, 20, 10, 20, 30);

    const diff = diffRgbaImages(baseline, candidate);

    assert.strictEqual(diff.score, 1);
    assert.strictEqual(diff.regions.length, 0);
  });

  test('VP-D2: diffRgbaImages reports a region bounding the differing pixels with a reduced score', () => {
    const baseline = solid(40, 40, 0, 0, 0);
    const candidate = solid(40, 40, 0, 0, 0);
    for (let y = 8; y < 16; y++) {
      for (let x = 16; x < 24; x++) {
        const i = (y * 40 + x) * 4;
        candidate.data[i] = 255;
        candidate.data[i + 1] = 255;
        candidate.data[i + 2] = 255;
      }
    }

    const diff = diffRgbaImages(baseline, candidate);

    assert.ok(diff.score < 1);
    assert.ok(diff.regions.length > 0);
    assert.ok(diff.regions[0].width > 0);
    assert.ok(diff.regions[0].height > 0);
    assert.ok(diff.regions[0].difference > 0);
    assert.strictEqual(diff.regions[0].x, 16);
    assert.strictEqual(diff.regions[0].y, 8);
  });

  test('VP-D3: composeVisualParityEvidence takes the minimum width score and flattens mismatches', () => {
    const mismatch = {
      width: 768,
      x: 1,
      y: 2,
      regionWidth: 3,
      regionHeight: 4,
      difference: 0.5,
      kind: 'pixel-diff'
    };
    const evidence = composeVisualParityEvidence([
      { width: 375, score: 1, mismatches: [] },
      { width: 768, score: 0.91, mismatches: [mismatch] },
      { width: 1280, score: 0.98, mismatches: [] }
    ]);

    assert.deepStrictEqual(evidence.widths, [375, 768, 1280]);
    assert.strictEqual(evidence.score, 0.91);
    assert.strictEqual(evidence.mismatches.length, 1);
    assert.strictEqual(evidence.mismatches[0], mismatch);
  });

  test('VP-D4: isUiRelevantChange ignores backend files and detects UI components and stylesheets', () => {
    assert.strictEqual(isUiRelevantChange(['src/application/run-quality-gate.ts']), false);
    assert.strictEqual(isUiRelevantChange(['src/web/components/Button.tsx']), true);
    assert.strictEqual(isUiRelevantChange(['styles/theme.css']), true);
    assert.strictEqual(isUiRelevantChange([]), false);
  });
});
