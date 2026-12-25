/**
 * codeloop - Opt-in live Ether smoke (issue #608)
 *
 * Skipped by default. Set CODELOOP_ETHER_LIVE=1 with an installed Ether
 * >= 0.1.5 to exercise doctor, up env bindings, and scoped teardown with no
 * live cloud credentials.
 */

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { CliEtherSandboxGateway, ProcessCommandExecutor } = require('../../dist/infrastructure');
const { parseEtherEnvelope, readUpData } = require('../../dist/domain');

const LIVE_ENABLED = process.env.CODELOOP_ETHER_LIVE === '1';

test(
  'ETH-LIVE-1: opt-in live Ether smoke validates doctor, up env bindings, and scoped teardown without live cloud credentials',
  { skip: LIVE_ENABLED ? false : 'opt-in live Ether smoke (set CODELOOP_ETHER_LIVE=1)' },
  async () => {
    const executor = new ProcessCommandExecutor();
    const gateway = new CliEtherSandboxGateway({ commandExecutor: executor });
    const workspaceDir = process.env.ETHER_SMOKE_WORKSPACE
      ? path.resolve(process.env.ETHER_SMOKE_WORKSPACE)
      : fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-ether-live-'));
    const ownedWorkspace = !process.env.ETHER_SMOKE_WORKSPACE;

    try {
      if (ownedWorkspace) {
        fs.writeFileSync(
          path.join(workspaceDir, '.ether.toml'),
          `[sandbox]\nname = "codeloop-live-smoke-${process.pid}"\n`,
          'utf8'
        );
      }
      const resolution = await gateway.resolveBinary();
      assert.strictEqual(resolution.available, true, resolution.warning ?? 'Ether unavailable');
      assert.strictEqual(resolution.supported, true, resolution.warning ?? 'Ether unsupported');

      const doctorResult = await gateway.doctor({ workspaceDir });
      assert.strictEqual(doctorResult.ok, true, doctorResult.errorMessage ?? 'doctor failed');

      let upEnvelope: any;
      let sandboxId: string | null = null;
      try {
        const upResult = await gateway.up({ workspaceDir, worktreeId: String(process.pid) });
        assert.strictEqual(upResult.ok, true, upResult.errorMessage ?? 'ether up failed');
        upEnvelope = {
          ok: upResult.ok,
          command: upResult.command,
          sandbox_id: upResult.sandboxId,
          data: upResult.data,
          error: null
        };
        assert.strictEqual(typeof upEnvelope.data.env.AWS_ENDPOINT_URL, 'string');
        const upData = readUpData(upEnvelope.data);
        sandboxId = upResult.sandboxId ?? upData.env.ETHER_SANDBOX_ID ?? null;
        assert.ok(parseEtherEnvelope(JSON.stringify(upEnvelope)).ok);
      } finally {
        await gateway.down({ workspaceDir, worktreeId: String(process.pid), sandboxId: sandboxId ?? undefined });
        if (sandboxId) {
          await gateway.prune({
            workspaceDir,
            worktreeId: String(process.pid),
            sandbox: sandboxId
          });
        }
      }
    } finally {
      if (ownedWorkspace) {
        fs.rmSync(workspaceDir, { recursive: true, force: true });
      }
    }
  }
);
