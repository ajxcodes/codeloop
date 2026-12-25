'use strict';

/**
 * Standalone event-ledger writer (issue #595).
 *
 * Mirrors src/domain/value-objects/ledger-event.ts + src/infrastructure/file-event-ledger.ts
 * for the stale-build refusal path: it MUST NOT require `dist/` and MUST NOT
 * shell out to git. Canonical JSON, SHA-256, lock-protected single-write append
 * and atomic head anchor update are all implemented here with Node built-ins.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const LEDGER_SCHEMA_VERSION = 1;
const LEDGER_GENESIS_HASH = '0'.repeat(64);
const LEDGER_EVENT_TYPES = Object.freeze([
  'INIT',
  'STATE',
  'TRANSITION',
  'CONTEXT',
  'PAUSE',
  'RESUME',
  'GATE_REPORT',
  'REVIEW_VERDICT',
  'REFUTATION',
  'DEVIATION',
  'TRIAGE_DISPOSITION',
  'FAILOVER',
  'RESET',
  'REFUSED',
  'LEASE_ACQUIRED',
  'LEASE_HEARTBEAT',
  'LEASE_RECLAIMED',
  'LEASE_RELEASED',
  'SWARM_RUN_STARTED',
  'SWARM_ISSUE_DISPATCHED',
  'SWARM_ISSUE_COMPLETED',
  'SWARM_ISSUE_FAILED',
  'SWARM_LEASE_ACQUIRED',
  'SWARM_LEASE_HEARTBEAT',
  'SWARM_LEASE_RECLAIMED',
  'SWARM_LEASE_RELEASED',
  'SWARM_RUN_STOPPED',
  'FLEET_BUDGET_EXCEEDED',
  'CLEAN_ROOM_VIOLATION'
]);
const LEDGER_AUDIT_ONLY_TYPES = Object.freeze([
  'GATE_REPORT',
  'REFUTATION',
  'FAILOVER',
  'REFUSED',
  'SWARM_RUN_STARTED',
  'SWARM_ISSUE_DISPATCHED',
  'SWARM_ISSUE_COMPLETED',
  'SWARM_ISSUE_FAILED',
  'SWARM_LEASE_ACQUIRED',
  'SWARM_LEASE_HEARTBEAT',
  'SWARM_LEASE_RECLAIMED',
  'SWARM_LEASE_RELEASED',
  'SWARM_RUN_STOPPED',
  'FLEET_BUDGET_EXCEEDED',
  'CLEAN_ROOM_VIOLATION'
]);
const LEDGER_ENVELOPE_FIELDS = Object.freeze([
  'schema_version',
  'seq',
  'ts',
  'actor',
  'stage',
  'type',
  'payload',
  'prev_hash',
  'hash'
]);

function canonicalize(value) {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalize(item));
  }
  if (value !== null && typeof value === 'object') {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] === undefined) continue;
      sorted[key] = canonicalize(value[key]);
    }
    return sorted;
  }
  return value;
}

function canonicalLedgerJson(value) {
  return JSON.stringify(canonicalize(value));
}

function ledgerEventHashInput(event) {
  const withoutHash = {};
  for (const key of Object.keys(event)) {
    if (key === 'hash') continue;
    withoutHash[key] = event[key];
  }
  return canonicalLedgerJson(withoutHash);
}

function computeLedgerEventHash(event) {
  return crypto.createHash('sha256').update(ledgerEventHashInput(event), 'utf8').digest('hex');
}

const computeEventHash = computeLedgerEventHash;

function resolveLedgerPaths(stateFilePath) {
  const resolved = path.resolve(stateFilePath);
  const parent = path.dirname(resolved);
  const base = path.basename(resolved);
  const stem = base.endsWith('.json') ? base.slice(0, -'.json'.length) : base;
  const parentName = path.basename(parent);
  let ledgerDir;
  if (parentName === 'tasks') {
    ledgerDir = path.join(path.dirname(parent), 'ledger', 'tasks');
  } else {
    ledgerDir = path.join(parent, 'ledger');
  }
  const ledgerPath = path.join(ledgerDir, `${stem}.jsonl`);
  const headPath = path.join(ledgerDir, `${stem}.head.json`);
  return { ledgerPath, headPath, lockPath: `${ledgerPath}.lock` };
}

function sleepSync(ms) {
  const delay = Math.max(1, Math.floor(ms));
  try {
    const signal = new Int32Array(new SharedArrayBuffer(4));
    Atomics.wait(signal, 0, 0, delay);
  } catch (_err) {
    const end = Date.now() + delay;
    while (Date.now() < end) {
      // Busy fallback.
    }
  }
}

function writeFileAtomicSync(filePath, content) {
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
    fs.writeSync(fd, content);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, filePath);
}

function tryBreakStaleLock(lockPath) {
  try {
    const stat = fs.statSync(lockPath);
    const ageMs = Date.now() - stat.mtimeMs;
    let stale = ageMs > 30000;
    if (!stale) {
      try {
        const raw = fs.readFileSync(lockPath, 'utf8');
        const info = JSON.parse(raw);
        if (info && typeof info.pid === 'number') {
          try {
            process.kill(info.pid, 0);
          } catch (err) {
            if (err && err.code === 'ESRCH') stale = true;
          }
        }
      } catch (_err) {
        // Lock being written; wait.
      }
    }
    if (stale) {
      try {
        fs.unlinkSync(lockPath);
        return true;
      } catch (_err) {
        return false;
      }
    }
  } catch (_err) {
    return true;
  }
  return false;
}

function acquireLock(lockPath) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + 20000;
  let attempts = 0;
  for (;;) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeSync(fd, Buffer.from(JSON.stringify({ pid: process.pid, ts: new Date().toISOString() })));
      } finally {
        fs.closeSync(fd);
      }
      return;
    } catch (err) {
      if (!err || err.code !== 'EEXIST') throw err;
      if (tryBreakStaleLock(lockPath)) continue;
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for event ledger lock ${lockPath}`);
      }
      attempts += 1;
      sleepSync(Math.min(25, 3 + attempts));
    }
  }
}

function releaseLock(lockPath) {
  try {
    fs.unlinkSync(lockPath);
  } catch (_err) {
    // Best-effort.
  }
}

function readLastEvent(ledgerPath) {
  if (!fs.existsSync(ledgerPath)) return null;
  const raw = fs.readFileSync(ledgerPath, 'utf8');
  const lines = raw.split('\n').filter((line) => line.length > 0);
  if (lines.length === 0) return null;
  return JSON.parse(lines[lines.length - 1]);
}

function appendEvent(input) {
  let ledgerPath;
  if (input && input.ledgerPath) {
    ledgerPath = path.resolve(input.ledgerPath);
  } else {
    const workspaceDir = path.resolve(
      (input && input.workspaceDir) || process.cwd()
    );
    const issue = input && input.issue !== undefined && input.issue !== null ? input.issue : null;
    const stateFilePath =
      issue !== null
        ? path.join(workspaceDir, '.agyloop', 'tasks', `${issue}.json`)
        : path.join(workspaceDir, '.agyloop', 'state.json');
    ledgerPath = resolveLedgerPaths(stateFilePath).ledgerPath;
  }
  const dir = path.dirname(ledgerPath);
  const base = path.basename(ledgerPath);
  const stem = base.endsWith('.jsonl') ? base.slice(0, -'.jsonl'.length) : base;
  const headPath = path.join(dir, `${stem}.head.json`);
  const lockPath = `${ledgerPath}.lock`;

  fs.mkdirSync(dir, { recursive: true });
  acquireLock(lockPath);
  try {
    const last = readLastEvent(ledgerPath);
    const seq = last ? last.seq + 1 : 1;
    const prevHash = last ? last.hash : LEDGER_GENESIS_HASH;
    const ts = (input && input.ts) || new Date().toISOString();
    const body = {
      schema_version: LEDGER_SCHEMA_VERSION,
      seq,
      ts,
      actor: (input && input.actor) || 'bin:stale-dist',
      stage: (input && input.stage) || 'UNKNOWN',
      type: input.type,
      payload: (input && input.payload) || {},
      prev_hash: prevHash
    };
    const hash = computeLedgerEventHash(body);
    const event = Object.assign({}, body, { hash });
    const line = JSON.stringify(event) + '\n';
    const buffer = Buffer.from(line, 'utf8');
    const fd = fs.openSync(ledgerPath, 'a');
    try {
      const written = fs.writeSync(fd, buffer);
      if (written !== buffer.length) {
        throw new Error(`Short write appending event seq ${seq}`);
      }
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    writeFileAtomicSync(
      headPath,
      JSON.stringify({
        schema_version: LEDGER_SCHEMA_VERSION,
        seq,
        hash,
        updated_at: ts
      }) + '\n'
    );
    return event;
  } finally {
    releaseLock(lockPath);
  }
}

function deriveSubjectFromArgv(argv) {
  const list = Array.isArray(argv) ? argv : [];
  const valueFlags = new Set([
    '--reason', '--retry-after', '--base-branch', '--message', '-m', '--message-file',
    '--plan-path', '--plan-dir', '--refute', '--verdict-file', '--review-output',
    '--critique-report', '--report-file', '--deviation-file', '--ack', '--issue',
    '--title', '--type', '--config', '--model', '--workspace', '--workspace-dir',
    '--issues', '-i', '--dest', '-d', '--source', '--milestone', '--add-label',
    '--map-label', '--rewrite-ref', '--plans-dir', '--feedback', '--action', '--notes'
  ]);
  const positionals = [];
  for (let i = 0; i < list.length; i += 1) {
    const arg = list[i];
    if (arg === '--') {
      positionals.push(...list.slice(i + 1));
      break;
    }
    if (arg.startsWith('-') && arg !== '-') {
      if (valueFlags.has(arg)) i += 1;
      continue;
    }
    positionals.push(arg);
  }
  if (positionals.length === 0) return 'codeloop';
  return /^#?\d+$/.test(positionals[0]) ? (positionals[1] || 'codeloop') : positionals[0];
}

function parseFlagValue(argv, flag) {
  const list = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < list.length; i += 1) {
    if (list[i] === flag && i + 1 < list.length && !list[i + 1].startsWith('-')) {
      return list[i + 1];
    }
    if (list[i].startsWith(`${flag}=`)) {
      return list[i].slice(flag.length + 1);
    }
  }
  return null;
}

function parseIssueFromArgv(argv) {
  const raw = parseFlagValue(argv, '--issue');
  if (raw && /^#?\d+$/.test(raw)) return Number(raw.replace(/^#/, ''));
  const list = Array.isArray(argv) ? argv : [];
  for (const arg of list) {
    if (/^#?\d+$/.test(arg)) return Number(arg.replace(/^#/, ''));
  }
  return null;
}

function appendRefusedEvent(options) {
  const opts = options || {};
  const argv = Array.isArray(opts.argv) ? opts.argv : process.argv.slice(2);
  const workspaceDir =
    opts.workspaceDir || parseFlagValue(argv, '--workspace') || process.cwd();
  const issue =
    opts.issue !== undefined && opts.issue !== null ? opts.issue : parseIssueFromArgv(argv);
  const subject = opts.subject || deriveSubjectFromArgv(argv);
  return appendEvent({
    workspaceDir: path.resolve(workspaceDir),
    issue,
    type: 'REFUSED',
    actor: 'bin:stale-dist',
    stage: 'UNKNOWN',
    payload: {
      subject,
      argv,
      message: opts.message || ''
    }
  });
}

function verifyLedger(ledgerPath) {
  const resolved = path.resolve(ledgerPath);
  const dir = path.dirname(resolved);
  const base = path.basename(resolved);
  const stem = base.endsWith('.jsonl') ? base.slice(0, -'.jsonl'.length) : base;
  const headPath = path.join(dir, `${stem}.head.json`);
  if (!fs.existsSync(resolved)) {
    if (fs.existsSync(headPath)) {
      return { ok: false, eventCount: 0, path: resolved, seq: 1, reason: 'ledger missing' };
    }
    return { ok: true, eventCount: 0, path: resolved };
  }
  const raw = fs.readFileSync(resolved, 'utf8');
  const lines = raw.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  let prevHash = LEDGER_GENESIS_HASH;
  let expectedSeq = 1;
  let count = 0;
  for (const line of lines) {
    if (line.trim().length === 0) {
      return { ok: false, eventCount: count, path: resolved, seq: expectedSeq, reason: 'blank line' };
    }
    let event;
    try {
      event = JSON.parse(line);
    } catch (_err) {
      return { ok: false, eventCount: count, path: resolved, seq: expectedSeq, reason: 'unparseable JSON' };
    }
    if (!event || typeof event !== 'object' || Array.isArray(event)) {
      return { ok: false, eventCount: count, path: resolved, seq: expectedSeq, reason: 'not an object' };
    }
    if (event.schema_version !== LEDGER_SCHEMA_VERSION) {
      return { ok: false, eventCount: count, path: resolved, seq: expectedSeq, reason: 'unsupported schema_version' };
    }
    if (event.seq !== expectedSeq) {
      return { ok: false, eventCount: count, path: resolved, seq: expectedSeq, reason: 'seq mismatch' };
    }
    if (event.prev_hash !== prevHash) {
      return { ok: false, eventCount: count, path: resolved, seq: expectedSeq, reason: 'prev_hash mismatch' };
    }
    if (computeLedgerEventHash(event) !== event.hash) {
      return { ok: false, eventCount: count, path: resolved, seq: expectedSeq, reason: 'hash mismatch' };
    }
    prevHash = event.hash;
    expectedSeq += 1;
    count += 1;
  }
  if (!fs.existsSync(headPath)) {
    return { ok: false, eventCount: count, path: resolved, seq: count > 0 ? count : 1, reason: 'head anchor missing' };
  }
  let head;
  try {
    head = JSON.parse(fs.readFileSync(headPath, 'utf8'));
  } catch (_err) {
    return { ok: false, eventCount: count, path: resolved, seq: count > 0 ? count : 1, reason: 'head anchor corrupt' };
  }
  if (!head || typeof head.seq !== 'number' || typeof head.hash !== 'string') {
    return { ok: false, eventCount: count, path: resolved, seq: count > 0 ? count : 1, reason: 'head anchor corrupt' };
  }
  if (head.seq > count) {
    return { ok: false, eventCount: count, path: resolved, seq: count + 1, reason: 'tail event missing' };
  }
  if (head.seq < count) {
    return { ok: false, eventCount: count, path: resolved, seq: head.seq + 1, reason: 'head behind ledger' };
  }
  if (head.hash !== prevHash) {
    return { ok: false, eventCount: count, path: resolved, seq: count, reason: 'head hash mismatch' };
  }
  return { ok: true, eventCount: count, path: resolved };
}

module.exports = {
  LEDGER_SCHEMA_VERSION,
  LEDGER_GENESIS_HASH,
  LEDGER_EVENT_TYPES,
  LEDGER_AUDIT_ONLY_TYPES,
  LEDGER_ENVELOPE_FIELDS,
  canonicalLedgerJson,
  ledgerEventHashInput,
  computeLedgerEventHash,
  computeEventHash,
  resolveLedgerPaths,
  appendEvent,
  appendRefusedEvent,
  verifyLedger
};
