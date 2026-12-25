/**
 * codeloop - File-backed AWAIT_CI poller lock + detached worker launcher (#601).
 *
 * The lock lives at `<workspaceDir>/.agyloop/ci-poll/<issue>.lock` and is
 * written atomically (exclusive create for the first owner, temp+rename for
 * renewals). Stale leases are reclaimed; a live lock never spawns a duplicate
 * worker. This adapter only manages local lock/spawn state — it never talks to
 * GitHub.
 */

import * as fs from 'fs';
import * as path from 'path';
import { spawn } from 'child_process';
import { ENV_CI_POLL_WORKER } from '../domain';
import type {
  CiPollerClaimInput,
  CiPollerClaimResult,
  CiPollerEnsureInput,
  CiPollerEnsureResult,
  CiPollerInspectInput,
  CiPollerInspection,
  CiPollerPort,
  CiPollerReleaseInput,
  CiPollerRenewInput
} from '../ports';

export interface FileCiPollerOptions {
  readonly spawnImpl?: typeof spawn;
  readonly workerScript?: string;
  readonly pid?: number;
  readonly isTestEnvironment?: () => boolean;
}

interface LockRecord {
  readonly jobId: string;
  readonly pid: number;
  readonly startedAt: string;
  readonly heartbeatAt: string;
  readonly leaseExpiresAt: string;
  readonly configPath: string | null;
}

function isTestEnvironmentDefault(): boolean {
  return Boolean(process.env.NODE_TEST_CONTEXT || process.env.NODE_ENV === 'test');
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = (err as { code?: string } | null)?.code;
    return code === 'EPERM';
  }
}

function lockPathFor(workspaceDir: string, issue: number): string {
  return path.join(workspaceDir, '.agyloop', 'ci-poll', `${issue}.lock`);
}

function lockDirFor(workspaceDir: string): string {
  return path.join(workspaceDir, '.agyloop', 'ci-poll');
}

function validateTarget(issue: number, jobId: string): void {
  if (!Number.isInteger(issue) || issue <= 0) {
    throw new Error(`Invalid issue for CI poller lock: ${String(issue)}`);
  }
  if (typeof jobId !== 'string' || jobId.trim().length === 0) {
    throw new Error('CI poller lock requires a non-empty jobId');
  }
}

function readLock(lockPath: string): LockRecord | null {
  try {
    const raw = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object') {
      return null;
    }
    const jobId = typeof raw.jobId === 'string' ? raw.jobId.trim() : '';
    const startedAt = typeof raw.startedAt === 'string' ? raw.startedAt : '';
    const heartbeatAt = typeof raw.heartbeatAt === 'string' ? raw.heartbeatAt : '';
    const leaseExpiresAt = typeof raw.leaseExpiresAt === 'string' ? raw.leaseExpiresAt : '';
    if (!jobId || !startedAt || !heartbeatAt || !leaseExpiresAt) {
      return null;
    }
    const pid =
      typeof raw.pid === 'number' && Number.isFinite(raw.pid) && raw.pid >= 0
        ? Math.floor(raw.pid)
        : 0;
    const configPath =
      typeof raw.configPath === 'string' && raw.configPath.trim().length > 0
        ? raw.configPath
        : null;
    return { jobId, pid, startedAt, heartbeatAt, leaseExpiresAt, configPath };
  } catch {
    return null;
  }
}

function isStaleLock(lock: LockRecord, nowMs: number): boolean {
  const leaseMs = Date.parse(lock.leaseExpiresAt);
  if (!Number.isNaN(leaseMs) && leaseMs <= nowMs) {
    return true;
  }
  if (lock.pid > 0 && !isPidAlive(lock.pid)) {
    return true;
  }
  return false;
}

function unlinkQuiet(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch {
    // Already gone or unreadable.
  }
}

function writeLockAtomic(lockPath: string, lock: LockRecord): void {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const tempPath = `${lockPath}.${process.pid}.${Date.now()}.${Math.floor(
    Math.random() * 1_000_000
  )}.tmp`;
  fs.writeFileSync(tempPath, JSON.stringify(lock), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tempPath, lockPath);
}

function createLockExclusive(lockPath: string, lock: LockRecord): boolean {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  let fd: number | null = null;
  try {
    fd = fs.openSync(lockPath, 'wx', 0o600);
    fs.writeFileSync(fd, JSON.stringify(lock), 'utf8');
    return true;
  } catch (err: unknown) {
    const code = (err as { code?: string } | null)?.code;
    if (code === 'EEXIST') {
      return false;
    }
    throw err;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close failure after exclusive create.
      }
    }
  }
}

export class FileCiPoller implements CiPollerPort {
  private readonly spawnImpl: typeof spawn;
  private readonly workerScript: string;
  private readonly pid: number;
  private readonly isTestEnvironment: () => boolean;

  constructor(options: FileCiPollerOptions = {}) {
    this.spawnImpl = options.spawnImpl ?? spawn;
    this.workerScript =
      options.workerScript ?? path.resolve(__dirname, '../../bin/codeloop.js');
    this.pid =
      typeof options.pid === 'number' && Number.isInteger(options.pid) && options.pid > 0
        ? options.pid
        : process.pid;
    this.isTestEnvironment = options.isTestEnvironment ?? isTestEnvironmentDefault;
  }

  public ensurePoller(input: CiPollerEnsureInput): CiPollerEnsureResult {
    validateTarget(input.issue, input.jobId);
    const lockPath = lockPathFor(input.workspaceDir, input.issue);
    const nowMsRaw = Date.parse(input.nowIso);
    const nowMs = Number.isNaN(nowMsRaw) ? Date.now() : nowMsRaw;
    const leaseTtlMs =
      typeof input.leaseTtlMs === 'number' && input.leaseTtlMs > 0
        ? input.leaseTtlMs
        : 90_000;
    const leaseExpiresAt = new Date(nowMs + leaseTtlMs).toISOString();

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const existing = readLock(lockPath);
      if (existing && !isStaleLock(existing, nowMs)) {
        return {
          started: false,
          alreadyRunning: true,
          ownerJobId: existing.jobId,
          pid: existing.pid > 0 ? existing.pid : null
        };
      }
      if (existing) {
        unlinkQuiet(lockPath);
      }

      if (this.isTestEnvironment()) {
        return {
          started: false,
          alreadyRunning: false,
          skippedForTest: true,
          ownerJobId: null,
          pid: null
        };
      }

      const placeholder: LockRecord = {
        jobId: input.jobId,
        pid: this.pid,
        startedAt: input.nowIso,
        heartbeatAt: input.nowIso,
        leaseExpiresAt,
        configPath: input.configPath ?? null
      };
      if (!createLockExclusive(lockPath, placeholder)) {
        continue;
      }

      const args = [
        this.workerScript,
        'await-ci',
        'poll',
        '--issue',
        String(input.issue),
        '--workspace',
        input.workspaceDir,
        ...(input.configPath ? ['--config', input.configPath] : [])
      ];
      let child: ReturnType<typeof spawn>;
      try {
        child = this.spawnImpl(process.execPath, args, {
          cwd: input.workspaceDir,
          detached: true,
          stdio: 'ignore',
          shell: false,
          env: { ...process.env, [ENV_CI_POLL_WORKER]: '1' }
        });
      } catch (err) {
        unlinkQuiet(lockPath);
        throw err;
      }
      const childPid =
        typeof child.pid === 'number' && Number.isInteger(child.pid) && child.pid > 0
          ? child.pid
          : 0;
      const finalRecord: LockRecord = {
        ...placeholder,
        pid: childPid
      };
      try {
        writeLockAtomic(lockPath, finalRecord);
      } catch {
        // Keep the placeholder lock: it is the ownership proof while the child
        // may already be running.
      }
      try {
        child.unref();
      } catch {
        // A fake spawn result may not expose unref.
      }
      return {
        started: true,
        alreadyRunning: false,
        ownerJobId: input.jobId,
        pid: childPid > 0 ? childPid : null
      };
    }

    const current = readLock(lockPath);
    if (current && !isStaleLock(current, nowMs)) {
      return {
        started: false,
        alreadyRunning: true,
        ownerJobId: current.jobId,
        pid: current.pid > 0 ? current.pid : null
      };
    }
    throw new Error('Could not acquire CI poller lock');
  }

  public claimWorker(input: CiPollerClaimInput): CiPollerClaimResult {
    validateTarget(input.issue, input.jobId);
    const lockPath = lockPathFor(input.workspaceDir, input.issue);
    const nowMsRaw = Date.parse(input.nowIso);
    const nowMs = Number.isNaN(nowMsRaw) ? Date.now() : nowMsRaw;
    const leaseTtlMs =
      typeof input.leaseTtlMs === 'number' && input.leaseTtlMs > 0
        ? input.leaseTtlMs
        : 90_000;
    const leaseExpiresAt = new Date(nowMs + leaseTtlMs).toISOString();

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const existing = readLock(lockPath);
      if (existing && !isStaleLock(existing, nowMs)) {
        const sameJob = existing.jobId === input.jobId;
        const adoptable =
          existing.pid === this.pid || existing.pid === 0;
        if (sameJob && adoptable) {
          const adopted: LockRecord = {
            ...existing,
            pid: this.pid,
            heartbeatAt: input.nowIso,
            leaseExpiresAt
          };
          try {
            writeLockAtomic(lockPath, adopted);
          } catch {
            return { claimed: false, ownerJobId: existing.jobId, reclaimed: false };
          }
          return { claimed: true, ownerJobId: input.jobId, reclaimed: false };
        }
        return { claimed: false, ownerJobId: existing.jobId, reclaimed: false };
      }

      const reclaimed = Boolean(existing);
      if (existing) {
        unlinkQuiet(lockPath);
      }
      const record: LockRecord = {
        jobId: input.jobId,
        pid: this.pid,
        startedAt: input.nowIso,
        heartbeatAt: input.nowIso,
        leaseExpiresAt,
        configPath: null
      };
      if (createLockExclusive(lockPath, record)) {
        return { claimed: true, ownerJobId: input.jobId, reclaimed };
      }
    }
    return { claimed: false, ownerJobId: null, reclaimed: false };
  }

  public renewWorker(input: CiPollerRenewInput): boolean {
    try {
      validateTarget(input.issue, input.jobId);
      const lockPath = lockPathFor(input.workspaceDir, input.issue);
      const existing = readLock(lockPath);
      if (!existing || existing.jobId !== input.jobId || existing.pid !== this.pid) {
        return false;
      }
      const nowMsRaw = Date.parse(input.nowIso);
      const nowMs = Number.isNaN(nowMsRaw) ? Date.now() : nowMsRaw;
      const leaseTtlMs =
        typeof input.leaseTtlMs === 'number' && input.leaseTtlMs > 0
          ? input.leaseTtlMs
          : 90_000;
      const renewed: LockRecord = {
        ...existing,
        heartbeatAt: input.nowIso,
        leaseExpiresAt: new Date(nowMs + leaseTtlMs).toISOString()
      };
      writeLockAtomic(lockPath, renewed);
      return true;
    } catch {
      return false;
    }
  }

  public releaseWorker(input: CiPollerReleaseInput): void {
    try {
      validateTarget(input.issue, input.jobId);
      const lockPath = lockPathFor(input.workspaceDir, input.issue);
      const existing = readLock(lockPath);
      if (!existing) {
        return;
      }
      if (existing.jobId !== input.jobId) {
        return;
      }
      const pidMatches =
        existing.pid === 0 || existing.pid === this.pid;
      if (!pidMatches) {
        return;
      }
      unlinkQuiet(lockPath);
    } catch {
      // Release is best-effort.
    }
  }

  public inspectPoller(input: CiPollerInspectInput): CiPollerInspection {
    const inactive: CiPollerInspection = {
      active: false,
      ownerJobId: null,
      pid: null,
      heartbeatAt: null,
      stale: false
    };
    if (!Number.isInteger(input.issue) || input.issue <= 0) {
      return inactive;
    }
    const lockPath = lockPathFor(input.workspaceDir, input.issue);
    const existing = readLock(lockPath);
    if (!existing) {
      return inactive;
    }
    const nowMsRaw = Date.parse(input.nowIso);
    const nowMs = Number.isNaN(nowMsRaw) ? Date.now() : nowMsRaw;
    const stale = isStaleLock(existing, nowMs);
    return {
      active: !stale,
      ownerJobId: existing.jobId,
      pid: existing.pid > 0 ? existing.pid : null,
      heartbeatAt: existing.heartbeatAt,
      stale
    };
  }
}

export { lockPathFor as ciPollerLockPath, lockDirFor as ciPollerLockDir };
