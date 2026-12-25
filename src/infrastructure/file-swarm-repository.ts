/**
 * codeloop - FileSwarmRepository / FileSwarmEventStream (issue #612)
 *
 * Infrastructure adapter for swarm run/issue checkpoints (atomic writes with a
 * per-run lock) and the schema-v1 hash-chained swarm event stream.
 */

import * as fs from 'fs';
import * as path from 'path';
import {
  SwarmIssueWorkerRecord,
  SwarmOrchestrationError,
  SwarmRunCheckpoint,
  ValidationError,
  SWARM_STOP_CODES,
  type ResolvedSwarmExecutionConfig
} from '../domain';
import type {
  SwarmArtifactsFactoryPort,
  SwarmEventStreamAppendInput,
  SwarmEventStreamPort,
  SwarmRunRepositoryPort
} from '../ports';
import { FileEventLedger, writeFileAtomicSync } from './file-event-ledger';
import { assertSmokeTestIsolation } from './state-isolation-guard';

const LOCK_STALE_MS = 30_000;
const LOCK_DEADLINE_MS = 20_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, Math.max(1, Math.floor(ms)));
    if (typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as { unref: () => void }).unref();
    }
  });
}

function validateIssueNumber(issue: number): number {
  if (typeof issue !== 'number' || !Number.isInteger(issue) || issue <= 0) {
    throw new ValidationError(
      'issue',
      issue,
      'Swarm issue checkpoint filenames require a positive integer issue number.'
    );
  }
  return issue;
}

function validateRunKey(runKey: string): string {
  if (
    typeof runKey !== 'string' ||
    runKey.length === 0 ||
    !/^[A-Za-z0-9._-]+$/.test(runKey) ||
    runKey === '.' ||
    runKey === '..'
  ) {
    throw new ValidationError(
      'runKey',
      runKey,
      'Swarm runKey must be a single safe path segment.'
    );
  }
  return runKey;
}

function corruptWithPath(err: unknown, filePath: string): SwarmOrchestrationError {
  if (err instanceof SwarmOrchestrationError) {
    return new SwarmOrchestrationError(
      err.reason,
      `${err.message} (${filePath})`,
      { ...(err.details ?? {}), path: filePath },
      err
    );
  }
  return new SwarmOrchestrationError(
    SWARM_STOP_CODES.CORRUPT_STATE,
    `Corrupt swarm checkpoint at ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    { path: filePath },
    err
  );
}

export class FileSwarmEventStream implements SwarmEventStreamPort {
  private readonly ledger: FileEventLedger;

  constructor(options: { readonly ledgerPath: string }) {
    this.ledger = new FileEventLedger({ ledgerPath: options.ledgerPath });
  }

  private assertWrite(): void {
    assertSmokeTestIsolation({
      operation: 'write',
      stateFilePath: this.ledger.getLedgerPath(),
      ledgerTargets: [
        this.ledger.getLedgerPath(),
        this.ledger.getHeadPath(),
        this.ledger.getLockPath()
      ]
    });
  }

  public append(input: SwarmEventStreamAppendInput) {
    this.assertWrite();
    return this.ledger.append(input);
  }

  public verify() {
    return this.ledger.verify();
  }

  public getLedgerPath(): string {
    return this.ledger.getLedgerPath();
  }
}

export interface FileSwarmRunRepositoryOptions {
  readonly workspaceDir: string;
  readonly checkpointRoot: string;
  readonly eventsFile: string;
  readonly runKey: string;
}

export class FileSwarmRunRepository implements SwarmRunRepositoryPort {
  private readonly workspaceDir: string;
  private readonly checkpointRoot: string;
  private readonly eventsFile: string;
  private readonly defaultRunKey: string;

  constructor(options: FileSwarmRunRepositoryOptions) {
    this.workspaceDir = path.resolve(options.workspaceDir);
    this.checkpointRoot = options.checkpointRoot;
    this.eventsFile = options.eventsFile;
    this.defaultRunKey = validateRunKey(options.runKey);
  }

  private effectiveRunKey(runKey: string | undefined): string {
    return validateRunKey(runKey || this.defaultRunKey);
  }

  private checkpointRootPath(): string {
    return path.resolve(this.workspaceDir, ...this.checkpointRoot.split('/'));
  }

  private runDir(runKey: string): string {
    return path.join(this.checkpointRootPath(), runKey);
  }

  private runPath(runKey: string): string {
    return path.join(this.runDir(runKey), 'run.json');
  }

  private runLockPath(runKey: string): string {
    return path.join(this.runDir(runKey), 'run.lock');
  }

  private issuePath(runKey: string, issue: number): string {
    return path.join(this.runDir(runKey), 'issues', `${validateIssueNumber(issue)}.json`);
  }

  private assertWrite(stateFilePath: string, additionalTargets: readonly string[] = []): void {
    assertSmokeTestIsolation({
      operation: 'write',
      stateFilePath,
      additionalTargets: [stateFilePath, ...additionalTargets]
    });
  }

  public loadRun(runKey: string): SwarmRunCheckpoint | null {
    const key = this.effectiveRunKey(runKey);
    const filePath = this.runPath(key);
    if (!fs.existsSync(filePath)) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (err) {
      throw corruptWithPath(err, filePath);
    }
    try {
      return SwarmRunCheckpoint.parse(parsed);
    } catch (err) {
      throw corruptWithPath(err, filePath);
    }
  }

  public saveRun(checkpoint: SwarmRunCheckpoint): void {
    if (!(checkpoint instanceof SwarmRunCheckpoint)) {
      throw new ValidationError('checkpoint', checkpoint, 'Expected a SwarmRunCheckpoint.');
    }
    const key = this.effectiveRunKey(checkpoint.runKey);
    const filePath = this.runPath(key);
    this.assertWrite(filePath, [this.runLockPath(key)]);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileAtomicSync(filePath, `${JSON.stringify(checkpoint.toJSON(), null, 2)}\n`);
  }

  public loadIssue(runKey: string, issue: number): SwarmIssueWorkerRecord | null {
    const key = this.effectiveRunKey(runKey);
    const number = validateIssueNumber(issue);
    const filePath = this.issuePath(key, number);
    if (!fs.existsSync(filePath)) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (err) {
      throw corruptWithPath(err, filePath);
    }
    try {
      return SwarmIssueWorkerRecord.parse(parsed);
    } catch (err) {
      throw corruptWithPath(err, filePath);
    }
  }

  public saveIssue(record: SwarmIssueWorkerRecord): void {
    if (!(record instanceof SwarmIssueWorkerRecord)) {
      throw new ValidationError('record', record, 'Expected a SwarmIssueWorkerRecord.');
    }
    const key = this.effectiveRunKey(record.runKey);
    const filePath = this.issuePath(key, record.issue);
    this.assertWrite(filePath, [this.runPath(key), this.runLockPath(key)]);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileAtomicSync(filePath, `${JSON.stringify(record.toJSON(), null, 2)}\n`);
  }

  public listIssues(runKey: string): SwarmIssueWorkerRecord[] {
    const key = this.effectiveRunKey(runKey);
    const dir = path.join(this.runDir(key), 'issues');
    if (!fs.existsSync(dir)) return [];
    const files = fs
      .readdirSync(dir)
      .filter((entry) => /^\d+\.json$/.test(entry))
      .map((entry) => Number(entry.slice(0, -'.json'.length)))
      .filter((issue) => Number.isInteger(issue) && issue > 0)
      .sort((a, b) => a - b);
    const records: SwarmIssueWorkerRecord[] = [];
    for (const issue of files) {
      const record = this.loadIssue(key, issue);
      if (record) records.push(record);
    }
    return records;
  }

  private tryBreakStaleLock(lockPath: string): boolean {
    try {
      const stat = fs.statSync(lockPath);
      const ageMs = Date.now() - stat.mtimeMs;
      let stale = ageMs > LOCK_STALE_MS;
      if (!stale) {
        try {
          const raw = fs.readFileSync(lockPath, 'utf8');
          const info = JSON.parse(raw) as { readonly pid?: unknown };
          if (typeof info.pid === 'number') {
            try {
              process.kill(info.pid, 0);
            } catch (err) {
              if ((err as NodeJS.ErrnoException).code === 'ESRCH') {
                stale = true;
              }
            }
          }
        } catch {
          // A lock being written is recent; keep waiting.
        }
      }
      if (stale) {
        try {
          fs.unlinkSync(lockPath);
          return true;
        } catch {
          return false;
        }
      }
    } catch {
      return true;
    }
    return false;
  }

  private async acquireLock(lockPath: string, guardPath: string): Promise<void> {
    this.assertWrite(guardPath, [lockPath]);
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    const deadline = Date.now() + LOCK_DEADLINE_MS;
    let attempts = 0;
    for (;;) {
      try {
        const fd = fs.openSync(lockPath, 'wx');
        try {
          fs.writeSync(
            fd,
            Buffer.from(JSON.stringify({ pid: process.pid, ts: new Date().toISOString() }))
          );
        } finally {
          fs.closeSync(fd);
        }
        return;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw err;
        }
        if (this.tryBreakStaleLock(lockPath)) {
          continue;
        }
        if (Date.now() > deadline) {
          throw new SwarmOrchestrationError(
            SWARM_STOP_CODES.INVALID_STATE,
            `Timed out waiting for swarm run lock ${lockPath}`,
            { path: lockPath },
            err
          );
        }
        attempts += 1;
        await sleep(Math.min(25, 3 + attempts));
      }
    }
  }

  private releaseLock(lockPath: string): void {
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // Best-effort release.
    }
  }

  public async withRunLock<T>(
    runKey: string,
    fn: () => Promise<T> | T
  ): Promise<T> {
    const key = this.effectiveRunKey(runKey);
    const lockPath = this.runLockPath(key);
    const guardPath = this.runPath(key);
    await this.acquireLock(lockPath, guardPath);
    try {
      return await Promise.resolve(fn());
    } finally {
      this.releaseLock(lockPath);
    }
  }

  public getRunPath(runKey: string): string {
    return this.runPath(this.effectiveRunKey(runKey));
  }

  public getIssuePath(runKey: string, issue: number): string {
    return this.issuePath(this.effectiveRunKey(runKey), issue);
  }

  public getEventsPath(): string {
    return path.resolve(this.workspaceDir, ...this.eventsFile.split('/'));
  }

  public getCheckpointRoot(): string {
    return this.checkpointRootPath();
  }
}

export class FileSwarmArtifactsFactory implements SwarmArtifactsFactoryPort {
  public create(
    workspaceDir: string,
    config: ResolvedSwarmExecutionConfig,
    runKey: string
  ) {
    const resolvedWorkspace = path.resolve(workspaceDir);
    const checkpointRootPath = path.resolve(
      resolvedWorkspace,
      ...config.checkpointRoot.split('/')
    );
    const eventsFilePath = path.resolve(resolvedWorkspace, ...config.eventsFile.split('/'));
    const runRepository = new FileSwarmRunRepository({
      workspaceDir: resolvedWorkspace,
      checkpointRoot: config.checkpointRoot,
      eventsFile: config.eventsFile,
      runKey
    });
    const eventStream = new FileSwarmEventStream({ ledgerPath: eventsFilePath });
    return {
      runRepository,
      eventStream,
      eventsFilePath,
      checkpointRootPath
    };
  }
}
