/**
 * codeloop - FileEventLedger Infrastructure Adapter (issue #595)
 *
 * Append-only, hash-chained JSONL event ledger with a lock-protected single
 * write + fsync and an atomically replaced head anchor.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import {
  LEDGER_SCHEMA_VERSION,
  LEDGER_GENESIS_HASH,
  AppendLedgerEventInput,
  LedgerEvent,
  LedgerHeadAnchor,
  LedgerVerificationResult,
  StateMachineSnapshot,
  StateMachineSnapshot as StateMachineSnapshotType,
  canonicalLedgerJson,
  ledgerEventHashInput,
  deriveSnapshotFromLedger,
  isStateMachineSnapshot,
  makeLedgerChainError,
  StateStorageError,
  DEFAULT_STATE_DIR,
  DEFAULT_STATE_FILE,
  DEFAULT_TASKS_STATE_DIR
} from '../domain';
import type { EventLedgerPort } from '../ports';

// Re-exported for callers that import ledger helpers from this module.
export { canonicalLedgerJson, ledgerEventHashInput };

export interface LedgerPaths {
  readonly ledgerPath: string;
  readonly headPath: string;
  readonly lockPath: string;
}

export interface FileEventLedgerOptions {
  /** Checkpoint file path the ledger is derived from. */
  readonly stateFilePath?: string;
  /** Explicit ledger path (takes precedence). */
  readonly ledgerPath?: string;
  readonly workspaceDir?: string;
  readonly issue?: number | null;
}

/** SHA-256 hex over the canonical event without `hash`. */
export function computeLedgerEventHash(event: Record<string, unknown>): string {
  return crypto.createHash('sha256').update(ledgerEventHashInput(event), 'utf8').digest('hex');
}

/** Alias used by the standalone bin writer and tests. */
export const computeEventHash = computeLedgerEventHash;

/** Write a file via sibling temp + fsync + rename. */
export function writeFileAtomicSync(filePath: string, content: string | Buffer): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmp = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`
  );
  const fd = fs.openSync(tmp, 'w');
  try {
    const buffer = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
    fs.writeSync(fd, buffer);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, filePath);
  try {
    const dirFd = fs.openSync(dir, 'r');
    try {
      fs.fsyncSync(dirFd);
    } finally {
      fs.closeSync(dirFd);
    }
  } catch {
    // Directory fsync is best-effort (unsupported on some platforms).
  }
}

function sleepSync(ms: number): void {
  const delay = Math.max(1, Math.floor(ms));
  try {
    const signal = new Int32Array(new SharedArrayBuffer(4));
    Atomics.wait(signal, 0, 0, delay);
  } catch {
    const end = Date.now() + delay;
    while (Date.now() < end) {
      // Busy fallback for runtimes without Atomics.wait.
    }
  }
}

export class FileEventLedger implements EventLedgerPort {
  private readonly ledgerPath: string;
  private readonly headPath: string;
  private readonly lockPath: string;

  constructor(options: FileEventLedgerOptions = {}) {
    let ledgerPath: string;
    if (options.ledgerPath) {
      ledgerPath = path.resolve(options.ledgerPath);
    } else if (options.stateFilePath) {
      ledgerPath = FileEventLedger.resolveLedgerPaths(options.stateFilePath).ledgerPath;
    } else {
      const workspace = path.resolve(options.workspaceDir || process.cwd());
      const stateFilePath =
        options.issue !== undefined && options.issue !== null
          ? path.join(workspace, DEFAULT_STATE_DIR, DEFAULT_TASKS_STATE_DIR, `${options.issue}.json`)
          : path.join(workspace, DEFAULT_STATE_DIR, DEFAULT_STATE_FILE);
      ledgerPath = FileEventLedger.resolveLedgerPaths(stateFilePath).ledgerPath;
    }
    this.ledgerPath = ledgerPath;
    const dir = path.dirname(ledgerPath);
    const base = path.basename(ledgerPath);
    const stem = base.endsWith('.jsonl') ? base.slice(0, -'.jsonl'.length) : base;
    this.headPath = path.join(dir, `${stem}.head.json`);
    this.lockPath = `${ledgerPath}.lock`;
  }

  /**
   * Maps a checkpoint path 1:1 to its ledger/head/lock sibling paths.
   *
   * `.agyloop/state.json`        -> `.agyloop/ledger/state.jsonl` + `state.head.json`
   * `.agyloop/tasks/<n>.json`    -> `.agyloop/ledger/tasks/<n>.jsonl` + `<n>.head.json`
   */
  public static resolveLedgerPaths(stateFilePath: string): LedgerPaths {
    const resolved = path.resolve(stateFilePath);
    const parent = path.dirname(resolved);
    const base = path.basename(resolved);
    const stem = base.endsWith('.json') ? base.slice(0, -'.json'.length) : base;
    const parentName = path.basename(parent);
    let ledgerDir: string;
    if (parentName === DEFAULT_TASKS_STATE_DIR) {
      ledgerDir = path.join(path.dirname(parent), 'ledger', DEFAULT_TASKS_STATE_DIR);
    } else {
      ledgerDir = path.join(parent, 'ledger');
    }
    const ledgerPath = path.join(ledgerDir, `${stem}.jsonl`);
    const headPath = path.join(ledgerDir, `${stem}.head.json`);
    return {
      ledgerPath,
      headPath,
      lockPath: `${ledgerPath}.lock`
    };
  }

  /** Inverse of `resolveLedgerPaths().ledgerPath` (state cache path). */
  public static resolveStatePathFromLedger(ledgerPath: string): string {
    const resolved = path.resolve(ledgerPath);
    const dir = path.dirname(resolved);
    const base = path.basename(resolved);
    const stem = base.endsWith('.jsonl') ? base.slice(0, -'.jsonl'.length) : base;
    const dirName = path.basename(dir);
    if (dirName === DEFAULT_TASKS_STATE_DIR && path.basename(path.dirname(dir)) === 'ledger') {
      return path.join(path.dirname(path.dirname(dir)), DEFAULT_TASKS_STATE_DIR, `${stem}.json`);
    }
    if (dirName === 'ledger') {
      return path.join(path.dirname(dir), `${stem}.json`);
    }
    return path.join(dir, `${stem}.json`);
  }

  public getLedgerPath(): string {
    return this.ledgerPath;
  }

  public getHeadPath(): string {
    return this.headPath;
  }

  public getLockPath(): string {
    return this.lockPath;
  }

  public exists(): boolean {
    return fs.existsSync(this.ledgerPath);
  }

  public readAll(): LedgerEvent[] {
    if (!fs.existsSync(this.ledgerPath)) {
      return [];
    }
    let raw: string;
    try {
      raw = fs.readFileSync(this.ledgerPath, 'utf8');
    } catch (err) {
      throw new StateStorageError(
        this.ledgerPath,
        'read',
        `Failed to read event ledger at ${this.ledgerPath}`,
        err
      );
    }
    const lines = raw.split('\n');
    if (lines.length > 0 && lines[lines.length - 1] === '') {
      lines.pop();
    }
    const events: LedgerEvent[] = [];
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i].length === 0) continue;
      try {
        events.push(JSON.parse(lines[i]) as LedgerEvent);
      } catch (err) {
        throw new StateStorageError(
          this.ledgerPath,
          'read',
          `Failed to parse event ledger line ${i + 1} at ${this.ledgerPath}`,
          err
        );
      }
    }
    return events;
  }

  public readHeadAnchor(): LedgerHeadAnchor | null {
    try {
      if (!fs.existsSync(this.headPath)) return null;
      const parsed = JSON.parse(fs.readFileSync(this.headPath, 'utf8')) as LedgerHeadAnchor;
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        typeof parsed.seq !== 'number' ||
        typeof parsed.hash !== 'string'
      ) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  private acquireLock(): void {
    fs.mkdirSync(path.dirname(this.lockPath), { recursive: true });
    const deadline = Date.now() + 20000;
    let attempts = 0;
    while (true) {
      try {
        const fd = fs.openSync(this.lockPath, 'wx');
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
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'EEXIST') {
          throw err;
        }
        if (this.tryBreakStaleLock()) {
          continue;
        }
        if (Date.now() > deadline) {
          throw new Error(`Timed out waiting for event ledger lock ${this.lockPath}`, {
            cause: err
          });
        }
        attempts += 1;
        sleepSync(Math.min(25, 3 + attempts));
      }
    }
  }

  private tryBreakStaleLock(): boolean {
    try {
      const stat = fs.statSync(this.lockPath);
      const ageMs = Date.now() - stat.mtimeMs;
      let stale = ageMs > 30000;
      if (!stale) {
        try {
          const raw = fs.readFileSync(this.lockPath, 'utf8');
          const info = JSON.parse(raw) as { pid?: unknown };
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
          // A lock still being written is recent; keep waiting.
        }
      }
      if (stale) {
        try {
          fs.unlinkSync(this.lockPath);
          return true;
        } catch {
          return false;
        }
      }
    } catch {
      // Lock disappeared between open and stat: retry acquisition.
      return true;
    }
    return false;
  }

  private releaseLock(): void {
    try {
      fs.unlinkSync(this.lockPath);
    } catch {
      // Best-effort release.
    }
  }

  private readLastEvent(): LedgerEvent | null {
    if (!fs.existsSync(this.ledgerPath)) return null;
    const raw = fs.readFileSync(this.ledgerPath, 'utf8');
    const lines = raw.split('\n').filter((line) => line.length > 0);
    if (lines.length === 0) return null;
    try {
      return JSON.parse(lines[lines.length - 1]) as LedgerEvent;
    } catch (err) {
      throw new StateStorageError(
        this.ledgerPath,
        'write',
        `Cannot append to a corrupt event ledger at ${this.ledgerPath}`,
        err
      );
    }
  }

  public append(input: AppendLedgerEventInput): LedgerEvent {
    fs.mkdirSync(path.dirname(this.ledgerPath), { recursive: true });
    this.acquireLock();
    try {
      const last = this.readLastEvent();
      const seq = last ? last.seq + 1 : 1;
      const prevHash = last ? last.hash : LEDGER_GENESIS_HASH;
      const ts = input.ts || new Date().toISOString();
      const body: Record<string, unknown> = {
        schema_version: LEDGER_SCHEMA_VERSION,
        seq,
        ts,
        actor: input.actor,
        stage: input.stage || 'UNKNOWN',
        type: input.type,
        payload: input.payload ?? {},
        prev_hash: prevHash
      };
      const hash = computeLedgerEventHash(body);
      const event = { ...body, hash } as unknown as LedgerEvent;
      const line = `${JSON.stringify(event)}\n`;
      const buffer = Buffer.from(line, 'utf8');
      const fd = fs.openSync(this.ledgerPath, 'a');
      try {
        const written = fs.writeSync(fd, buffer);
        if (written !== buffer.length) {
          throw new Error(
            `Short write appending event seq ${seq}: wrote ${written} of ${buffer.length} bytes`
          );
        }
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      writeFileAtomicSync(
        this.headPath,
        `${JSON.stringify({
          schema_version: LEDGER_SCHEMA_VERSION,
          seq,
          hash,
          updated_at: ts
        })}\n`
      );
      return event;
    } finally {
      this.releaseLock();
    }
  }

  private failure(seq: number, reason: string, eventCount: number): LedgerVerificationResult {
    const error = makeLedgerChainError(seq, reason, this.ledgerPath);
    return {
      ok: false,
      eventCount,
      path: this.ledgerPath,
      error,
      seq,
      reason
    };
  }

  public verify(): LedgerVerificationResult {
    if (!fs.existsSync(this.ledgerPath)) {
      if (fs.existsSync(this.headPath)) {
        const head = this.readHeadAnchor();
        return this.failure(head?.seq ?? 1, 'ledger file is missing while a head anchor exists', 0);
      }
      return { ok: true, eventCount: 0, path: this.ledgerPath };
    }

    let raw: string;
    try {
      raw = fs.readFileSync(this.ledgerPath, 'utf8');
    } catch (err) {
      return this.failure(
        1,
        `ledger cannot be read: ${err instanceof Error ? err.message : String(err)}`,
        0
      );
    }
    const lines = raw.split('\n');
    if (lines.length > 0 && lines[lines.length - 1] === '') {
      lines.pop();
    }
    let prevHash = LEDGER_GENESIS_HASH;
    let expectedSeq = 1;
    let eventCount = 0;
    for (const line of lines) {
      if (line.trim().length === 0) {
        return this.failure(expectedSeq, 'blank line in ledger', eventCount);
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        return this.failure(expectedSeq, 'unparseable JSON line', eventCount);
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return this.failure(expectedSeq, 'event is not a JSON object', eventCount);
      }
      const event = parsed as Record<string, unknown>;
      if (event.schema_version !== LEDGER_SCHEMA_VERSION) {
        return this.failure(
          expectedSeq,
          `unsupported schema_version ${String(event.schema_version)}`,
          eventCount
        );
      }
      if (event.seq !== expectedSeq) {
        return this.failure(
          expectedSeq,
          `expected seq ${expectedSeq}, found seq ${String(event.seq)}`,
          eventCount
        );
      }
      if (typeof event.prev_hash !== 'string' || event.prev_hash !== prevHash) {
        return this.failure(expectedSeq, 'prev_hash does not match the previous event', eventCount);
      }
      if (typeof event.hash !== 'string') {
        return this.failure(expectedSeq, 'missing hash', eventCount);
      }
      const recomputed = computeLedgerEventHash(event);
      if (recomputed !== event.hash) {
        return this.failure(expectedSeq, 'hash mismatch', eventCount);
      }
      prevHash = event.hash;
      expectedSeq += 1;
      eventCount += 1;
    }

    const lastSeq = eventCount;
    const lastHash = lastSeq > 0 ? prevHash : LEDGER_GENESIS_HASH;
    if (!fs.existsSync(this.headPath)) {
      const expected = lastSeq > 0 ? lastSeq : 1;
      return this.failure(expected, 'head anchor is missing', eventCount);
    }
    let head: Record<string, unknown>;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.headPath, 'utf8'));
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return this.failure(lastSeq > 0 ? lastSeq : 1, 'head anchor is corrupt', eventCount);
      }
      head = parsed as Record<string, unknown>;
    } catch {
      return this.failure(lastSeq > 0 ? lastSeq : 1, 'head anchor is corrupt', eventCount);
    }
    if (typeof head.seq !== 'number' || typeof head.hash !== 'string') {
      return this.failure(lastSeq > 0 ? lastSeq : 1, 'head anchor is corrupt', eventCount);
    }
    if (lastSeq === 0) {
      if (head.seq !== 0 || head.hash !== LEDGER_GENESIS_HASH) {
        return this.failure(
          head.seq > 0 ? head.seq : 1,
          'head anchor names events absent from the ledger',
          eventCount
        );
      }
      return { ok: true, eventCount, path: this.ledgerPath };
    }
    if (head.seq > lastSeq) {
      return this.failure(
        lastSeq + 1,
        `tail event seq ${lastSeq + 1} is missing (head anchor names seq ${head.seq})`,
        eventCount
      );
    }
    if (head.seq < lastSeq) {
      return this.failure(
        head.seq + 1,
        'head anchor is behind the ledger (unanchored event)',
        eventCount
      );
    }
    if (head.hash !== lastHash) {
      return this.failure(lastSeq, 'head anchor hash does not match the last event', eventCount);
    }
    return { ok: true, eventCount, path: this.ledgerPath };
  }

  public deriveSnapshot(): StateMachineSnapshot | null {
    return deriveSnapshotFromLedger(this.readAll());
  }

  public seedFromSnapshot(snapshot: StateMachineSnapshotType): LedgerEvent {
    return this.append({
      type: 'INIT',
      actor: 'system:seed',
      stage: snapshot.currentStage || 'UNKNOWN',
      payload: { snapshot }
    });
  }

  public ensureSeeded(snapshot: StateMachineSnapshot): void {
    if (!fs.existsSync(this.ledgerPath)) {
      this.seedFromSnapshot(snapshot);
      return;
    }
    const raw = fs.readFileSync(this.ledgerPath, 'utf8');
    if (raw.trim().length === 0) {
      this.seedFromSnapshot(snapshot);
    }
  }

  /** Convenience guard used by infrastructure callers. */
  public static isValidSnapshot(value: unknown): value is StateMachineSnapshot {
    return isStateMachineSnapshot(value);
  }
}
