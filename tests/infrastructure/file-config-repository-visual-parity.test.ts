const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { FileConfigRepository } = require('../../dist/infrastructure');
const { ValidationError } = require('../../dist/domain');

const SANDBOXES: string[] = [];

function sandbox(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-visual-parity-config-'));
  SANDBOXES.push(dir);
  return dir;
}

function cleanup(): void {
  for (const dir of SANDBOXES) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  SANDBOXES.length = 0;
}

describe('FileConfigRepository visualParity configuration (issue #613)', () => {
  test('VP-C1: loadConfig accepts visualParity.threshold from .codeloop.json and .agyloop.json', () => {
    try {
      const defaultDir = sandbox();
      const defaultLoaded = new FileConfigRepository().loadConfig({ cwd: defaultDir });
      assert.strictEqual(defaultLoaded.visualParity.threshold, 0.98);

      const codeloopDir = sandbox();
      fs.writeFileSync(
        path.join(codeloopDir, '.codeloop.json'),
        JSON.stringify({ visualParity: { threshold: 0.91 } })
      );
      const codeloopLoaded = new FileConfigRepository().loadConfig({ cwd: codeloopDir });
      assert.strictEqual(codeloopLoaded.visualParity.threshold, 0.91);

      const legacyDir = sandbox();
      fs.writeFileSync(
        path.join(legacyDir, '.agyloop.json'),
        JSON.stringify({ visualParity: { threshold: 0.93 } })
      );
      const legacyLoaded = new FileConfigRepository().loadConfig({ cwd: legacyDir });
      assert.strictEqual(legacyLoaded.visualParity.threshold, 0.93);

      const nestedDir = sandbox();
      fs.mkdirSync(path.join(nestedDir, '.codeloop'), { recursive: true });
      fs.writeFileSync(
        path.join(nestedDir, '.codeloop', 'config.json'),
        JSON.stringify({ visualParity: { threshold: 0.95 } })
      );
      const nestedLoaded = new FileConfigRepository().loadConfig({ cwd: nestedDir });
      assert.strictEqual(nestedLoaded.visualParity.threshold, 0.95);
    } finally {
      cleanup();
    }
  });

  test('VP-C2: loadConfig rejects out-of-range visualParity.threshold', () => {
    try {
      const dir = sandbox();
      fs.writeFileSync(
        path.join(dir, '.codeloop.json'),
        JSON.stringify({ visualParity: { threshold: 1.5 } })
      );

      assert.throws(
        () => new FileConfigRepository().loadConfig({ cwd: dir }),
        (err: any) =>
          err instanceof ValidationError &&
          /visualParity\.threshold/.test(err.field) &&
          /visualParity\.threshold/.test(err.message)
      );
    } finally {
      cleanup();
    }
  });
});
