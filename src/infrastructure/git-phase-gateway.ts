/**
 * codeloop - GitPhaseGateway Infrastructure Adapter (issue #593)
 *
 * Every git argument is shell-quoted via the shared domain escaper. Dry-run
 * paths perform read-only probes only: no create, checkout, fetch or merge.
 */

import * as path from 'path';
import { PhaseOrchestrationError, shellQuote, PHASE_STOP_CODES, PHASE_REGEX_WHITESPACE_RUN } from '../domain';
import type { CommandExecutorPort } from '../ports';
import type {
  PhaseCollectorAction,
  PhaseGitGateway,
  PhaseTagState
} from '../ports';

interface RunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export class GitPhaseGateway implements PhaseGitGateway {
  private readonly executor: CommandExecutorPort;

  constructor(executor: CommandExecutorPort) {
    this.executor = executor;
  }

  private async run(workspaceDir: string, args: readonly string[]): Promise<RunResult> {
    const command = `git ${args.map((arg) => shellQuote(arg)).join(' ')}`;
    try {
      const res = await this.executor.execute(command, { cwd: workspaceDir });
      return {
        exitCode: typeof res.exitCode === 'number' ? res.exitCode : 0,
        stdout: res.stdout ?? '',
        stderr: res.stderr ?? ''
      };
    } catch (err) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: err instanceof Error ? err.message : String(err)
      };
    }
  }

  public async resolveWorkspaceRoot(workspaceDir?: string): Promise<string> {
    const cwd = path.resolve(workspaceDir || process.cwd());
    const res = await this.run(cwd, ['rev-parse', '--show-toplevel']);
    if (res.exitCode === 0 && res.stdout.trim().length > 0) {
      return path.resolve(res.stdout.trim());
    }
    return cwd;
  }

  public async currentBranch(workspaceDir: string): Promise<string | null> {
    const res = await this.run(workspaceDir, ['rev-parse', '--abbrev-ref', 'HEAD']);
    if (res.exitCode !== 0) return null;
    const branch = res.stdout.trim();
    if (!branch || branch === 'HEAD') return null;
    return branch;
  }

  public async listBranches(workspaceDir: string): Promise<readonly string[]> {
    const res = await this.run(workspaceDir, [
      'for-each-ref',
      '--format=%(refname:short)',
      'refs/heads'
    ]);
    if (res.exitCode !== 0) return [];
    return res.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  }

  public async isAncestor(ancestor: string, descendant: string, workspaceDir: string): Promise<boolean> {
    if (!ancestor || !descendant) return false;
    const res = await this.run(workspaceDir, ['merge-base', '--is-ancestor', ancestor, descendant]);
    return res.exitCode === 0;
  }

  public async resolveRef(ref: string, workspaceDir: string): Promise<string | null> {
    if (!ref) return null;
    const target = ref.includes('^{') ? ref : `${ref}^{commit}`;
    const res = await this.run(workspaceDir, ['rev-parse', '--verify', '--quiet', target]);
    if (res.exitCode !== 0) return null;
    const sha = res.stdout.trim();
    return sha.length > 0 ? sha : null;
  }

  public async showFileAtRef(ref: string, filePath: string, workspaceDir: string): Promise<string | null> {
    if (!ref || !filePath) return null;
    const res = await this.run(workspaceDir, ['show', `${ref}:${filePath}`]);
    if (res.exitCode !== 0) return null;
    return res.stdout;
  }

  public async ensureCollectorBranch(input: {
    readonly collectorBranch: string;
    readonly baseBranch: string;
    readonly workspaceDir: string;
    readonly dryRun: boolean;
  }): Promise<{ readonly action: PhaseCollectorAction; readonly branch: string }> {
    const { collectorBranch, baseBranch, workspaceDir, dryRun } = input;
    const status = await this.run(workspaceDir, ['status', '--porcelain']);
    if (status.exitCode !== 0) {
      throw new PhaseOrchestrationError(
        PHASE_STOP_CODES.INVALID_STATE,
        `Cannot inspect working tree state at ${workspaceDir}: ${status.stderr.trim() || 'git status failed'}.`
      );
    }
    if (status.stdout.trim().length > 0) {
      throw new PhaseOrchestrationError(
        PHASE_STOP_CODES.DIRTY_WORKTREE,
        `Working tree at ${workspaceDir} has uncommitted changes; refusing to switch or create collector branch '${collectorBranch}'.`
      );
    }

    const current = await this.currentBranch(workspaceDir);
    const branches = await this.listBranches(workspaceDir);

    if (branches.includes(collectorBranch)) {
      if (!(await this.isAncestor(baseBranch, collectorBranch, workspaceDir))) {
        if (!(await this.isAncestor(collectorBranch, baseBranch, workspaceDir))) {
          throw new PhaseOrchestrationError(
            PHASE_STOP_CODES.COLLECTOR_DIVERGED,
            `Collector branch '${collectorBranch}' has diverged from base branch '${baseBranch}'.`
          );
        }
        // Collector is behind base and can be fast-forwarded safely.
        if (dryRun) {
          return { action: 'would-fast-forward', branch: collectorBranch };
        }
        if (current !== collectorBranch) {
          const checkout = await this.run(workspaceDir, ['checkout', collectorBranch]);
          if (checkout.exitCode !== 0) {
            throw new PhaseOrchestrationError(
              PHASE_STOP_CODES.INVALID_STATE,
              `Could not check out collector branch '${collectorBranch}': ${checkout.stderr.trim() || 'git checkout failed'}.`
            );
          }
        }
        const fastForward = await this.run(workspaceDir, ['merge', '--ff-only', baseBranch]);
        if (fastForward.exitCode !== 0) {
          throw new PhaseOrchestrationError(
            PHASE_STOP_CODES.COLLECTOR_NON_FAST_FORWARD,
            `Could not fast-forward collector branch '${collectorBranch}' to '${baseBranch}': ${(fastForward.stderr || fastForward.stdout).trim() || 'git merge --ff-only failed'}.`
          );
        }
        return { action: 'fast-forwarded', branch: collectorBranch };
      }
      if (current !== collectorBranch) {
        if (dryRun) return { action: 'would-checkout', branch: collectorBranch };
        const checkout = await this.run(workspaceDir, ['checkout', collectorBranch]);
        if (checkout.exitCode !== 0) {
          throw new PhaseOrchestrationError(
            PHASE_STOP_CODES.INVALID_STATE,
            `Could not check out collector branch '${collectorBranch}': ${checkout.stderr.trim() || 'git checkout failed'}.`
          );
        }
        return { action: 'checked-out', branch: collectorBranch };
      }
      return { action: 'existing-current', branch: collectorBranch };
    }

    // Missing collector branch: create from local base (or origin/<base> after fetch).
    let startRef = baseBranch;
    if (!branches.includes(baseBranch)) {
      const localBase = await this.resolveRef(`refs/heads/${baseBranch}`, workspaceDir);
      if (localBase !== null) {
        startRef = baseBranch;
      } else {
        const originRef = await this.resolveRef(`refs/remotes/origin/${baseBranch}`, workspaceDir);
        if (originRef === null && !dryRun) {
          await this.run(workspaceDir, ['fetch', 'origin', baseBranch]);
        }
        const afterFetch =
          originRef ?? (await this.resolveRef(`refs/remotes/origin/${baseBranch}`, workspaceDir));
        if (afterFetch !== null) {
          startRef = `origin/${baseBranch}`;
        } else if (!dryRun) {
          throw new PhaseOrchestrationError(
            PHASE_STOP_CODES.INVALID_STATE,
            `Base branch '${baseBranch}' could not be resolved locally or from origin.`
          );
        }
      }
    }
    if (dryRun) return { action: 'would-create', branch: collectorBranch };
    const create = await this.run(workspaceDir, ['checkout', '-b', collectorBranch, startRef]);
    if (create.exitCode !== 0) {
      throw new PhaseOrchestrationError(
        PHASE_STOP_CODES.INVALID_STATE,
        `Could not create collector branch '${collectorBranch}' from '${startRef}': ${create.stderr.trim() || 'git checkout -b failed'}.`
      );
    }
    return { action: 'created', branch: collectorBranch };
  }

  public async fastForwardCollector(input: {
    readonly branch: string;
    readonly workspaceDir: string;
    readonly dryRun: boolean;
  }): Promise<{ readonly ok: boolean; readonly reason?: string }> {
    const { branch, workspaceDir, dryRun } = input;
    const localSha = await this.resolveRef(`refs/heads/${branch}`, workspaceDir);
    if (localSha === null) {
      return { ok: false, reason: `Collector branch '${branch}' does not exist locally.` };
    }
    if (dryRun) {
      const remoteSha = await this.resolveRef(`refs/remotes/origin/${branch}`, workspaceDir);
      if (remoteSha === null) return { ok: true };
      if (remoteSha === localSha) return { ok: true };
      if (await this.isAncestor(localSha, remoteSha, workspaceDir)) return { ok: true };
      return {
        ok: false,
        reason: `Collector branch '${branch}' cannot fast-forward to origin/${branch}.`
      };
    }
    const fetch = await this.run(workspaceDir, ['fetch', 'origin', branch]);
    if (fetch.exitCode !== 0) {
      return {
        ok: false,
        reason: `git fetch origin ${branch} failed: ${(fetch.stderr || fetch.stdout).trim() || 'unknown error'}`
      };
    }
    const current = await this.currentBranch(workspaceDir);
    if (current !== branch) {
      return {
        ok: false,
        reason: `Collector branch '${branch}' is not checked out (current: '${current ?? 'detached'}').`
      };
    }
    const remoteSha = await this.resolveRef(`refs/remotes/origin/${branch}`, workspaceDir);
    if (remoteSha === null) {
      return {
        ok: false,
        reason: `Remote branch 'origin/${branch}' could not be resolved after fetch.`
      };
    }
    const merge = await this.run(workspaceDir, ['merge', '--ff-only', `origin/${branch}`]);
    if (merge.exitCode !== 0) {
      return {
        ok: false,
        reason: `Non-fast-forward update of '${branch}': ${(merge.stderr || merge.stdout).trim() || 'merge --ff-only failed'}`
      };
    }
    return { ok: true };
  }

  public async resolveTagState(input: {
    readonly tag: string;
    readonly workspaceDir: string;
    readonly remote: boolean;
    readonly dryRun: boolean;
  }): Promise<PhaseTagState> {
    const localSha = await this.resolveRef(`refs/tags/${input.tag}`, input.workspaceDir);
    let remoteSha: string | null = null;
    if (input.remote) {
      const res = await this.run(input.workspaceDir, [
        'ls-remote',
        '--tags',
        'origin',
        `refs/tags/${input.tag}`
      ]);
      if (res.exitCode === 0) {
        const lines = res.stdout
          .split('\n')
          .map((line) => line.trim())
          .filter((line) => line.length > 0);
        let plain: string | null = null;
        let peeled: string | null = null;
        for (const line of lines) {
          const parts = line.split(PHASE_REGEX_WHITESPACE_RUN);
          if (parts.length < 2) continue;
          if (parts[1] === `refs/tags/${input.tag}^{}`) peeled = parts[0];
          else if (parts[1] === `refs/tags/${input.tag}`) plain = parts[0];
        }
        remoteSha = peeled ?? plain;
      }
    }
    return { localSha, remoteSha };
  }

  public async fetchBaseBranch(baseBranch: string, workspaceDir: string): Promise<void> {
    await this.run(workspaceDir, ['fetch', 'origin', baseBranch]);
  }
}
