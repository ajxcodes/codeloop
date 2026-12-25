/**
 * codeloop - GithubEtherInstallerGateway tests (issue #608)
 */

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { GithubEtherInstallerGateway } = require('../../dist/infrastructure');

const BINARY_BYTES = Buffer.from('#!/bin/sh\necho ether 0.1.5\n');

function sha256(bytes: Buffer): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

test('ETH-INSTALL-1: installer pins ether 0.1.5 or newer and verifies release asset SHA-256 checksums', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-ether-install-'));
  try {
    const assetName = 'ether-linux-x86_64';
    const checksums = `${sha256(BINARY_BYTES)}  ${assetName}\n`;
    const release = {
      tag_name: 'v0.1.5',
      html_url: 'https://github.com/ajxcodes/ether/releases/tag/v0.1.5',
      assets: [
        {
          name: assetName,
          browser_download_url: 'https://downloads.example.test/ether-linux-x86_64'
        },
        {
          name: 'SHA256SUMS',
          browser_download_url: 'https://downloads.example.test/SHA256SUMS'
        }
      ]
    };
    const fetcher = async (url: string) => {
      if (url.endsWith('/releases/latest')) {
        return { ok: true, json: async () => release } as any;
      }
      if (url.endsWith('SHA256SUMS')) {
        return { ok: true, text: async () => checksums } as any;
      }
      if (url.endsWith(assetName)) {
        return { ok: true, arrayBuffer: async () => BINARY_BYTES.buffer.slice(BINARY_BYTES.byteOffset, BINARY_BYTES.byteOffset + BINARY_BYTES.byteLength) } as any;
      }
      return { ok: false, status: 404, statusText: 'Not Found' } as any;
    };
    const gateway = new GithubEtherInstallerGateway({
      apiUrl: 'https://api.example.test/repos/ajxcodes/ether/releases/latest',
      targetBaseDir: path.join(root, 'managed'),
      cacheFilePath: path.join(root, 'cache.json'),
      fetcher,
      platform: 'linux',
      arch: 'x64',
      env: {},
      homeDir: root
    });

    const installed = await gateway.install({ targetDir: path.join(root, 'managed') });
    assert.strictEqual(installed.success, true, installed.error ?? '');
    assert.strictEqual(installed.version, '0.1.5');
    assert.strictEqual(installed.targetPath, path.join(root, 'managed', 'bin', 'ether'));
    assert.ok(fs.existsSync(installed.targetPath as string));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ETH-INSTALL-2: installer refuses a checksum mismatch and writes no binary', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-ether-mismatch-'));
  try {
    const assetName = 'ether-linux-x86_64';
    const checksums = `${'0'.repeat(64)}  ${assetName}\n`;
    const release = {
      tag_name: 'v0.1.5',
      html_url: 'https://github.com/ajxcodes/ether/releases/tag/v0.1.5',
      assets: [
        {
          name: assetName,
          browser_download_url: 'https://downloads.example.test/ether-linux-x86_64'
        },
        {
          name: 'SHA256SUMS',
          browser_download_url: 'https://downloads.example.test/SHA256SUMS'
        }
      ]
    };
    const fetcher = async (url: string) => {
      if (url.endsWith('/releases/latest')) {
        return { ok: true, json: async () => release } as any;
      }
      if (url.endsWith('SHA256SUMS')) {
        return { ok: true, text: async () => checksums } as any;
      }
      return {
        ok: true,
        arrayBuffer: async () =>
          BINARY_BYTES.buffer.slice(
            BINARY_BYTES.byteOffset,
            BINARY_BYTES.byteOffset + BINARY_BYTES.byteLength
          )
      } as any;
    };
    const targetDir = path.join(root, 'managed');
    const gateway = new GithubEtherInstallerGateway({
      apiUrl: 'https://api.example.test/repos/ajxcodes/ether/releases/latest',
      targetBaseDir: targetDir,
      cacheFilePath: path.join(root, 'cache.json'),
      fetcher,
      platform: 'linux',
      arch: 'x64',
      env: {},
      homeDir: root
    });

    const result = await gateway.install({ targetDir });
    const targetPath = path.join(targetDir, 'bin', 'ether');
    assert.strictEqual(result.success, false);
    assert.match(result.error ?? '', /checksum mismatch/i);
    assert.strictEqual(fs.existsSync(targetPath), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ETH-INSTALL-3: installer reports actionable guidance when the 0.1.5 release has no binary assets', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-ether-noassets-'));
  try {
    const release = {
      tag_name: 'v0.1.5',
      html_url: 'https://github.com/ajxcodes/ether/releases/tag/v0.1.5',
      assets: []
    };
    const fetcher = async () => ({ ok: true, json: async () => release }) as any;
    const gateway = new GithubEtherInstallerGateway({
      apiUrl: 'https://api.example.test/repos/ajxcodes/ether/releases/latest',
      targetBaseDir: path.join(root, 'managed'),
      cacheFilePath: path.join(root, 'cache.json'),
      fetcher,
      platform: 'linux',
      arch: 'x64',
      env: {},
      homeDir: root
    });

    const result = await gateway.install({ targetDir: path.join(root, 'managed') });
    assert.strictEqual(result.success, false);
    assert.ok(result.error.includes('ETHER_SOURCE_DIR'));
    assert.ok(result.error.includes('ETHER_BUILD_FROM_SOURCE=1'));
    assert.ok(!result.error.includes('curl | bash'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
