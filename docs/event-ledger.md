# CodeLoop Event Ledger — Schema v1

The event ledger is CodeLoop's append-only, hash-chained record of every
lifecycle mutation. It is the source of truth for derived state: the
`.agyloop/state.json` and `.agyloop/tasks/<n>.json` files are rebuildable
caches written after each ledger append.

This document is the normative reference for the shared envelope. Other
streams in the ecosystem (Ether #121/#116, swarm streams) adopt the same
envelope so one canonicalizer and one verifier can read all of them.

## 1. Envelope (`schema_version: 1`)

Every event is one JSON object with exactly these fields:

| Field | Type | Meaning |
|---|---|---|
| `schema_version` | `number` | Envelope schema version. Currently `1` (pinned in `LEDGER_SCHEMA_VERSION`). |
| `seq` | `number` | 1-based contiguous sequence number within one ledger. |
| `ts` | `string` | ISO-8601 emission timestamp (UTC). |
| `actor` | `string` | Emitter identity, e.g. `cli:transition`, `cli:next`, `cli:reset`, `cli:review`, `cli:gate-report`, `bin:stale-dist`, `smoke-swarm`. |
| `stage` | `string` | Lifecycle stage at emission, or `UNKNOWN`. |
| `type` | `string` | One of the event types in §2. |
| `payload` | `object` | Type-specific data. State-bearing events carry `payload.snapshot`. |
| `prev_hash` | `string` | `hash` of `seq - 1`, or 64 hex zeros for `seq: 1`. |
| `hash` | `string` | SHA-256 hex of the canonical event **without** `hash` (§3). |

Envelope constants live in `src/domain/value-objects/ledger-event.ts`:

- `LEDGER_SCHEMA_VERSION = 1`
- `LEDGER_GENESIS_HASH = '0'.repeat(64)`
- `LEDGER_EVENT_TYPES`

### Versioning

Adding a new event `type` is backwards compatible and does **not** bump
`schema_version`. Changing the field set, canonicalization, or hash input
requires bumping `LEDGER_SCHEMA_VERSION`; readers must fail closed on an
unsupported version (naming the first bad `seq`) rather than guess.

## 2. Event type catalogue

| Type | State-bearing? | Payload (minimum) | Meaning |
|---|---|---|---|
| `INIT` | yes | `{ snapshot }` | Initial snapshot (fresh write or legacy checkpoint migration seed). |
| `STATE` | yes | `{ snapshot }` | Fallback state write when no more specific diff category matched. |
| `TRANSITION` | yes | `{ snapshot, from?, to? }` | Stage and/or latest history entry changed. |
| `CONTEXT` | yes | `{ snapshot }` | Context field changed (issue/baseBranch/worktree/plan/counters/ciWatch/etc.). |
| `PAUSE` | yes | `{ snapshot }` | `pausedAtGate`/`pausedAtTimestamp` set or changed. |
| `RESUME` | yes | `{ snapshot }` | Pause cleared. |
| `GATE_REPORT` | no (audit) | Gate report fields + `issue` | Gate evidence filed. |
| `REVIEW_VERDICT` | yes | `{ snapshot }` | Review metadata/verdict recorded on the latest history entry. |
| `REFUTATION` | no (audit) | Applied refutation record | One operator `--refute` applied during `review`. |
| `DEVIATION` | yes | `{ snapshot }` | Plan deviation filed or acknowledged. |
| `TRIAGE_DISPOSITION` | yes | `{ snapshot }` | `triageDisposition` changed. |
| `CLEAN_ROOM_VIOLATION` | no (audit) | `{ path, evidence, issue }` | Reviewer reported a forbidden-path access under an active clean-room policy (issue #614). |
| `FAILOVER` | no (audit) | `{ from, to, attempt, trigger, breaker, action, retryAfterSeconds, provider, model? }` | Runner handoff decision (quota or token budget). |
| `RESET` | yes | `{ scope, issue, snapshot: null }` | Explicit reset; derived state becomes `null`. History is never truncated. |
| `REFUSED` | no (audit) | `{ subject, argv, message }` | Stale-build refusal logged by the launcher before exit 1. |
| `LEASE_ACQUIRED` | yes | `{ snapshot, lease }` | A stage dispatch lease was acquired or replaced. |
| `LEASE_HEARTBEAT` | yes | `{ snapshot, lease }` | A live stage lease was renewed (same `leaseId`, new expiry). |
| `LEASE_RECLAIMED` | yes | `{ snapshot, reclaimedLease, leaseAbandonCount }` | An expired stage lease was reclaimed automatically. |
| `LEASE_RELEASED` | yes | `{ snapshot, releasedLease }` | A stage lease was cleared because the directive is no longer dispatchable or the stage advanced. |
| `SWARM_RUN_STARTED` | no (audit) | `{ runKey, milestone, mode, queueOrder, maxConcurrentIssues, maxConcurrentSubagents }` | A swarm run checkpoint was initialized (issue #612). |
| `SWARM_ISSUE_DISPATCHED` | no (audit) | `{ runKey, issue, attempt, leaseId, worktreePath, taskCheckpointPath, workerCheckpointPath, dependsOn }` | A worker launch succeeded for an issue. |
| `SWARM_ISSUE_COMPLETED` | no (audit) | `{ runKey, issue, status }` | A task checkpoint reached COMPLETED (or the issue closed). |
| `SWARM_ISSUE_FAILED` | no (audit) | `{ runKey, issue, attempt, leaseId, error }` | A worker launch failed (lease released). |
| `SWARM_LEASE_ACQUIRED` | no (audit) | `{ runKey, issue, attempt, leaseId, lease }` | The coordinator acquired a worker dispatch lease. |
| `SWARM_LEASE_HEARTBEAT` | no (audit) | `{ runKey, issue, leaseId, attempt, lease }` | A pending worker lease was renewed by the heartbeat timer. |
| `SWARM_LEASE_RECLAIMED` | no (audit) | `{ runKey, issue, reclaimedLease, attempt, leaseAbandonCount, blocked }` | An expired worker lease was reclaimed on the next tick. |
| `SWARM_LEASE_RELEASED` | no (audit) | `{ runKey, issue, releasedLease }` | A worker lease was released (completion, failure or abort). |
| `SWARM_RUN_STOPPED` | no (audit) | `{ runKey, stop, action }` | The swarm run recorded a hard stop (`pause_for_human` / `abort`). |
| `FLEET_BUDGET_EXCEEDED` | no (audit) | `{ runKey, milestone, tokenBudget, spentTokens, action, message }` | The aggregate fleet token ledger exceeded the resolved fleet budget. |

Audit-only events (`GATE_REPORT`, `REFUTATION`, `FAILOVER`, `REFUSED`,
`CLEAN_ROOM_VIOLATION`, `SWARM_RUN_STARTED`, `SWARM_ISSUE_DISPATCHED`, `SWARM_ISSUE_COMPLETED`,
`SWARM_ISSUE_FAILED`, `SWARM_LEASE_ACQUIRED`, `SWARM_LEASE_HEARTBEAT`,
`SWARM_LEASE_RECLAIMED`, `SWARM_LEASE_RELEASED`, `SWARM_RUN_STOPPED`,
`FLEET_BUDGET_EXCEEDED`) never change replayed state, even if a payload
unexpectedly carries a `snapshot`.

## 3. Canonical JSON and hashing

`canonicalLedgerJson(value)`:

1. Recursively sorts object keys lexicographically.
2. Preserves array order.
3. Omits `undefined` object properties (standard `JSON.stringify` behavior).
4. Emits no whitespace.

`ledgerEventHashInput(event)` is `canonicalLedgerJson(event without hash)`.
`hash = sha256_hex(utf8(ledgerEventHashInput(event)))`.

Worked example (the exact bytes that are hashed):

```json
{"actor":"cli:transition","payload":{"snapshot":{"currentStage":"TRIAGE","issue":595,"mode":"standard"}},"prev_hash":"0000000000000000000000000000000000000000000000000000000000000000","schema_version":1,"seq":1,"stage":"TRIAGE","ts":"2026-12-23T00:00:00.000Z","type":"INIT"}
```

SHA-256: `a9f8e8f1692eadea3c4b7971ce0b19fa6b0e93bccfaddd1a949ab595a6a36d57`

The TypeScript adapter (`src/infrastructure/file-event-ledger.ts`) and the
standalone launcher writer (`bin/ledger-append.js`) implement the same bytes;
a given envelope produces the same hash from both.

## 4. JSONL framing and paths

One event per line, UTF-8, terminated by `\n`. Ledgers are derived 1:1 from
the checkpoint path:

| Checkpoint cache | Ledger | Head anchor | Lock |
|---|---|---|---|
| `.agyloop/state.json` | `.agyloop/ledger/state.jsonl` | `.agyloop/ledger/state.head.json` | `.agyloop/ledger/state.jsonl.lock` |
| `.agyloop/tasks/<n>.json` | `.agyloop/ledger/tasks/<n>.jsonl` | `.agyloop/ledger/tasks/<n>.head.json` | `.agyloop/ledger/tasks/<n>.jsonl.lock` |

Custom checkpoint paths map to a sibling `ledger/` directory using the same
stem.

## 5. Append protocol (atomic, concurrent-safe)

Writers must hold the sibling `<ledger>.lock` for the whole read-modify-write:

1. Create the lock with `open(..., 'wx')` (exclusive). On contention retry with
   short synchronous backoff; break a stale lock (age > 30s or dead pid).
2. Read the last event to compute `seq = prev.seq + 1` and
   `prev_hash = prev.hash` (or genesis for seq 1).
3. Canonicalize and hash.
4. Append the complete line with **one** `writeSync` on an `O_APPEND` fd, then
   `fsyncSync`, then close.
5. Atomically replace the head anchor (`write temp + fsync + rename`).
6. Unlink the lock in `finally`.

No writer may read-modify-write the chain without the lock, so concurrent
processes/worktrees cannot interleave lines or lose events.

## 6. Verification and tamper model

`verify()` walks the chain in order and fails at the first bad or missing
`seq`:

- line fails to parse or is not an object → fail at that expected `seq`;
- unsupported `schema_version` → fail at expected `seq`;
- `seq` not contiguous from 1 → fail naming the expected/missing `seq`;
- `prev_hash` does not equal previous `hash` (genesis zeros for seq 1) → fail;
- recomputed hash differs from recorded `hash` (edit) → fail at that `seq`;
- missing/corrupt head anchor after a ledger exists → fail closed naming the
  expected `seq`;
- head anchor ahead of the ledger (tail deletion) → fail naming the missing
  tail `seq`;
- head anchor hash/seq disagrees with the last event → fail at that `seq`.

Because the anchor names the last `seq` and `hash`, deleting the tail cannot
hide behind a shorter valid prefix.

Error text is deterministic and always contains `seq <n>`; see
`formatLedgerChainError`.

## 7. Replay, reset and cache derivation

Replay is pure (`deriveSnapshotFromLedger`):

- Start with derived state `null`.
- `RESET` sets derived state to `null`.
- Audit-only events do not change derived state.
- Any other event whose `payload.snapshot` is a valid snapshot replaces derived
  state with that full snapshot.

When a ledger exists, `load()`/`status`/`next` derive state from it and the
checkpoint cache is ignored; a hand-edited cache cannot override the chain. A
pre-ledger checkpoint is migrated on first write/append with a synthetic `INIT`
event carrying its current snapshot (earlier history cannot be reconstructed).

`RESET` is an appended event, never a truncation: the cache file is removed (so
`stateFileExists:false` and existing reset output hold) while `verify` still
validates the full pre-reset chain.

`codeloop rebuild-state [--issue <id>] [--dry-run]` re-derives the snapshot from
the ledger and atomically writes the checkpoint cache (or prints what it would
write under `--dry-run`). `codeloop verify [--issue <id>]` re-checks the chain
and exits non-zero naming the first bad `seq`.

## 8. Adoption contract for Ether / swarm streams

Ether (#121/#116) and swarm streams reuse this envelope without a second
format. The shared executable conformance contract is
`tests/fixtures/event-envelope/conformance.json`: it pins the ordered envelope
fields, the event-type and audit-only catalogues, the §3 worked example, and a
fixed-timestamp chain that every producer must serialize identically.

Producer register:

- **CodeLoop TypeScript adapter** — `FileEventLedger` (`src/infrastructure/file-event-ledger.ts`) over `src/domain/value-objects/ledger-event.ts`.
- **CodeLoop standalone launcher writer** — `bin/ledger-append.js` (must run before `dist/` is loaded; pinned to the same fixture).
- **swarm** — adopts the §1 envelope and the shared conformance fixture.
- **Ether** (#121/#116) — adopts the §1 envelope and the shared conformance fixture.

All four producers emit the §1 envelope and are held to the same conformance
fixture:

1. Emit the exact fields in §1 with `schema_version: 1`.
2. Use `canonicalLedgerJson` / `ledgerEventHashInput` semantics (sorted keys,
   stable arrays, no whitespace) and SHA-256 over the event without `hash`.
3. Append one JSON line per event under the lock-then-single-fsync protocol in
   §5 (or an equivalent durable append that guarantees the same linearization).
4. Keep `seq` 1-based contiguous within each ledger and maintain an atomic head
   anchor so tail deletion is detectable.
5. Consumers must tolerate unknown future `type` values (ignoring them for
   replay unless they carry `payload.snapshot`) and must fail closed on an
   unsupported `schema_version`.

## 9. Swarm event stream

The swarm coordinator (issue #612) appends its fleet events to the schema-v1
ledger configured by `phase.execution.eventsFile` (default
`.codeloop/swarm.events.jsonl`), with actor `cli:swarm`. The stream uses the
same `FileEventLedger` append protocol and derives its head anchor and lock
beside the ledger:

- ledger: `<workspace>/<eventsFile>` (default `.codeloop/swarm.events.jsonl`)
- head anchor: `.codeloop/swarm.events.head.json`
- lock: `.codeloop/swarm.events.jsonl.lock`

The producer adapter is `src/infrastructure/file-swarm-repository.ts`
(`FileSwarmEventStream`), wrapped by `FileSwarmArtifactsFactory`.
`codeloop verify` includes the configured swarm events ledger whenever the file
exists, so editing or deleting a line exits non-zero naming the first bad
`seq`. Swarm events are audit-only: replaying them never changes derived task
state, and the #604 per-issue token ledgers remain owned by the single-run
breaker.
