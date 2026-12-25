const { test, describe } = require('node:test');
const assert = require('node:assert');

const {
  VisualParityService
} = require('../../dist/application');

function makeImage(width: number, height: number, mutate?: (data: Uint8Array) => void) {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = 0;
    data[i + 1] = 0;
    data[i + 2] = 0;
    data[i + 3] = 255;
  }
  if (mutate) mutate(data);
  return { width, height, data };
}

class FakeVisualParityPort {
  public captureRequests: any[] = [];
  public readPaths: string[] = [];
  public baselineFactory: (width: number) => any = (width: number) => makeImage(20, 20);
  public candidateFactory: (width: number) => any = (width: number) => makeImage(20, 20);
  public captureFailure = false;

  public async captureAtWidth(request: any) {
    this.captureRequests.push(request);
    if (this.captureFailure) {
      return { ok: false, image: null, error: 'capture failed', durationMs: 7 };
    }
    return {
      ok: true,
      image: this.candidateFactory(request.width),
      error: null,
      durationMs: 7
    };
  }

  public readImage(filePath: string) {
    this.readPaths.push(filePath);
    const match = /baseline-(\d+)\.png$/.exec(filePath);
    const width = match ? Number(match[1]) : 375;
    return this.baselineFactory(width);
  }
}

const DEFAULT_SPEC = {
  url: 'http://127.0.0.1:3000/',
  baselineDir: null,
  widths: [375, 768, 1280],
  line: 1
};

describe('VisualParityService (issue #613)', () => {
  test('VP-S1: captures the three configured widths and compares each against its baseline', async () => {
    const port = new FakeVisualParityPort();
    const service = new VisualParityService(port);

    const result = await service.evaluate({
      spec: DEFAULT_SPEC,
      changedFiles: ['src/web/components/Button.tsx'],
      cwd: '/task/worktree',
      timeoutMs: 60_000
    });

    assert.strictEqual(result.status, 'evaluated');
    assert.deepStrictEqual(
      port.captureRequests.map((request) => request.width),
      [375, 768, 1280]
    );
    assert.deepStrictEqual(result.evidence.widths, [375, 768, 1280]);
    assert.deepStrictEqual(port.readPaths, [
      'tests/visual/baseline/baseline-375.png',
      'tests/visual/baseline/baseline-768.png',
      'tests/visual/baseline/baseline-1280.png'
    ]);
    assert.strictEqual(result.passed, true);
  });

  test('VP-S2: reports below-threshold score and lists mismatching regions', async () => {
    const port = new FakeVisualParityPort();
    port.candidateFactory = (width: number) =>
      makeImage(20, 20, (data) => {
        for (let y = 2; y < 12; y++) {
          for (let x = 2; x < 12; x++) {
            const i = (y * 20 + x) * 4;
            data[i] = 255;
            data[i + 1] = 255;
            data[i + 2] = 255;
          }
        }
      });
    const service = new VisualParityService(port);

    const result = await service.evaluate({
      spec: DEFAULT_SPEC,
      changedFiles: ['src/web/components/Button.tsx'],
      cwd: '/task/worktree',
      timeoutMs: 60_000
    });

    assert.strictEqual(result.status, 'evaluated');
    assert.strictEqual(result.passed, false);
    assert.ok(result.evidence.score < 0.98);
    assert.ok(result.evidence.mismatches.length > 0);
    assert.strictEqual(result.evidence.mismatches[0].kind, 'pixel-diff');
  });

  test('VP-S3: skips capture for non-UI changed files', async () => {
    const port = new FakeVisualParityPort();
    const service = new VisualParityService(port);

    const result = await service.evaluate({
      spec: DEFAULT_SPEC,
      changedFiles: ['src/application/run-quality-gate.ts', 'tests/domain/visual-parity.test.ts'],
      cwd: '/task/worktree',
      timeoutMs: 60_000
    });

    assert.strictEqual(result.status, 'skipped');
    assert.strictEqual(result.reason, 'non-ui-change');
    assert.strictEqual(port.captureRequests.length, 0);
    assert.strictEqual(port.readPaths.length, 0);
  });

  test('missing baseline fails closed as a mismatch', async () => {
    const port = new FakeVisualParityPort();
    port.baselineFactory = () => null;
    const service = new VisualParityService(port);

    const result = await service.evaluate({
      spec: DEFAULT_SPEC,
      changedFiles: ['styles/theme.css'],
      cwd: '/task/worktree',
      timeoutMs: 60_000
    });

    assert.strictEqual(result.status, 'evaluated');
    assert.strictEqual(result.passed, false);
    assert.strictEqual(result.evidence.score, 0);
    assert.strictEqual(result.evidence.mismatches[0].kind, 'missing-baseline');
  });
});
