# CodeLoop CLI Reference — Detail

Expanded operational detail moved out of [`SKILL.md`](../SKILL.md). The
command table in `SKILL.md` remains the cheatsheet.

## Inbound Ingest Stage (`INGEST`)

When `.codeloop/config.json` declares `ingest.enabled: true` with one or more
`mcp` or read-only `cli` sources, a fresh `INITIALIZED` run enters `INGEST`
before `DISCOVERY`/`PLAN`. `codeloop next` fans out one isolated operator per
source, bounded by `circuitBreakers.maxConcurrentSubagents`; `mcp` operators run
with read-only MCP tools and `enable_write_tools: false`, and `cli` commands run
argv-only through `CommandExecutorPort` with the bounded, redacted stdout given
only to the isolated distiller.

The root orchestrator files each operator's `INGEST_DIGEST:` output with
`codeloop ingest --issue <n> --ingest-source <name> --ingest-status
COMPLETED|FAILED|SKIPPED [--digest-file <path|->] [--reason <text>]
[--usage-file <path|->] [--title <text>] [--json] [--dry-run]`; list mode
(`codeloop ingest --issue <n> --json`) is read-only. `ingest` is root-only and
legal only at `INGEST`. Omitting `ingest`, disabling it, or passing
`--no-ingest` on `plan`/`implement`/`yolo`/default preserves the existing
`INITIALIZED -> DISCOVERY/PLAN` flow. Completed digests are wired read-only into
`DISCOVERY` and `PLAN` prompts as `### Ingest Digests (Read-Only External
Context)`; raw CLI stdout never reaches downstream prompts. Per-source status is
surfaced by `codeloop status` (text and `--json`) and the `## Ingest Sources`
section of `Summary.md`.

## INTERVIEW Stage (`INTERVIEW`)

Features and chores enter `INTERVIEW` after any configured `INGEST` and before
`PLAN`; bugs keep the `DISCOVERY -> PLAN` RCA route. The stage asks a
deterministic five-question interview (acceptance criteria, non-goals,
constraints, risks, definition of done) and persists the result beside the plan
as `artifacts/plans/<issue>-<slug>/spec.md` with `## Answers` (or
`## ASSUMPTIONS` in `yolo`) and `## Criteria` (`- **SC1:** …`).

`codeloop next --json` reports `actionType: "human_gate"` at `INTERVIEW` until
the spec is complete. Record answers non-interactively with `codeloop interview
--issue <n> --answers-file <path|-> [--json] [--dry-run]` or `--answers-stdin`;
`codeloop interview --skip-interview` and `codeloop plan --skip-interview`
bypass the gate without writing `spec.md`. `yolo` writes an `## ASSUMPTIONS`
section instead of blocking. The plan records `- **Spec Hash:** <sha256>` and
the Tier 2 reviewer checks delivered evidence against each `SCn` criterion,
naming every unmet or unverified one in `UNFULFILLED_AC`. `--skip-discovery`
does not skip `INTERVIEW` unless `--skip-interview` is also passed.

## Clean Room Input Restriction

`--clean-room` limits what agents may read during reimplementation work. It is
accepted by `plan`, `implement`, `yolo`, and the default continuous run, and is
refused on every other command. Supply at least one `--clean-room-allow <path>`
(permitted specs, screenshots, or public behaviour references) and at least one
`--clean-room-forbid <path>` (the reference source tree that must not be read);
both flags are repeatable and support `--flag=<value>`.

The policy is stored on the task checkpoint under `cleanRoom` as
`{ "enabled": true, "allowedInputs": [...], "forbiddenPaths": [...] }` and is
recorded in the event ledger via `CONTEXT` snapshot payloads. The planner,
implementer, gate, and reviewer prompts all carry the allowed and forbidden
lists. The reviewer reports forbidden-path access with
`CLEAN_ROOM_VIOLATION: <forbidden-path> | <evidence>`; `codeloop review` then
forces `REVIEW_STATUS: CHANGES_REQUESTED`, exposes `cleanRoomViolations` in
`review --json`, and appends audit-only `CLEAN_ROOM_VIOLATION` ledger events.

**This is a policy, not an OS sandbox.** CodeLoop does not enforce filesystem
permissions, intercept tool calls, or block reads; detection relies on the
reviewer's inspection and explicit marker reporting. Use OS permissions,
containers, or a separate checkout without the reference tree for hard
isolation. See [`docs/clean-room.md`](../../../docs/clean-room.md).

## Cross-Repo Issue Migration

`codeloop migrate-issue` is the first-class, typed, tested replacement for the
standalone Bash script `ajxcodes/projects/scripts/migrate.sh` (symlinked as
`~/.local/bin/migrate-issue`, root commit `897b492`). **The Bash script is
deprecated once this command ships** — it is retained only until the CLI has
been exercised on a real migration. The command is resumable: an issue created
before a comment/close failure is reported as `partial` (exit 1) and a re-run
completes only the missing steps, without duplicates.

Deliberate differences from `migrate.sh`:

1. `--source` defaults to the current repository (resolved from the git remote)
   instead of the hardcoded `ajxcodes/projects`; pass `--source ajxcodes/projects`
   for exact Bash parity.
2. The issue list is `-i` / `--issues`; the long form is renamed because
   `--issue` is CodeLoop's global single-issue checkpoint flag (digits only, so
   `1,2` would be rejected).
3. `-m`, `-s` and `-n` are **not** aliases here: `-m` is `--message`, `-s` is
   `--staged`, and dry run is the global `--dry-run`. Use the long forms
   `--milestone`, `--source`, `--dry-run`.
4. Copied comments gain an attribution header and a `<!-- migrated-comment … -->`
   dedupe marker (the Bash script copied bodies verbatim); a re-run therefore
   resumes instead of re-posting.

## Stale-Build Refusal

`dist/` is git-ignored, so `git pull` refreshes `src/` but not the compiled
CLI. `npm run build` writes `dist/build-stamp.json`, a SHA-256 of every
TypeScript file under `src/`; the launcher compares the current `src/` hash
with that stamp. When the stamp is missing (a `dist/` built before the stamp
existed) it falls back to the older mtime rule: any `src/**/*.ts` newer than
`dist/presentation/cli.js`.

When the build is stale, every command whose body performs git/gh work refuses
with exit 1, naming `npm run build`, **before `dist/` is loaded** — so no `git`
or `gh` command runs:

- the release path: `codeloop sync` (including `sync --dry-run`),
  `codeloop release`, and `codeloop commit`;
- **any** invocation carrying `--commit-after`, whatever the command:
  `codeloop yolo <issue> --commit-after`, `codeloop <issue> --commit-after`, and
  `codeloop --yolo --commit-after`. The flag implies `--create-pr`, so the stale
  run would draft, commit, push and open the delivery PR;
- the other git/gh-writing families (issue #497): `codeloop abort` (halts
  subagents, clears locks, quarantines worktrees), `codeloop triage <action>`
  for every routing action (`implement`, `plan`, `discovery`, `completed`,
  `dismiss` — `codeloop triage dismiss` replies to and resolves PR threads),
  plus `codeloop triage propose`, `codeloop triage approve` and
  `codeloop triage --feedback` (checkpoint-writing triage routes),
  `codeloop worktree clean`, `codeloop worktree prune`,
  `codeloop worktree remove <id>` / `codeloop worktree rm <id>`, and
  `codeloop migrate-issue` (creates, comments on and closes GitHub issues).

Read-only commands (`codeloop next`, `codeloop status`, bare
`codeloop triage`, `codeloop triage --help`, `codeloop worktree list`),
`--help`/`--version`, and `codeloop yolo <issue>` **without** `--commit-after`
keep the warning and run normally: plain `yolo` stops at the COMMIT gate and
never drafts or commits.

A **missing build** is its own state (issue #474): when
`dist/presentation/cli.js is missing` — whether or not `src/` is present — every
non-help invocation refuses with the same `npm run build` diagnostic instead of
a raw `MODULE_NOT_FOUND` stack, and `--help` / `--version` print a static usage
block (which also names `npm run build`) and exit 0.

`codeloop sync` re-checks freshness **after its own fast-forward** (issue
#516). A `sync` whose own `pull` advances `src/` past `dist/` refuses before it
scans or writes: the build it would continue with is stale, so the refusal
names the pull as the cause and `npm run build` as the remedy. A pull that
leaves `src/` unchanged completes normally.

`codeloop implement` runs its best-effort collector sync only after the
checkpoint load and plan guards, prints `Syncing <base> before implementation…`,
and accepts `implement --no-sync` to skip the history walk entirely (issue
#514).

An **npm-installed** copy has no `.git`, but its stamp matches — extraction
order cannot make it stale — so it is never refused. A tarball or extracted
checkout that ships a stale `dist/` is treated like any other checkout: a stamp
mismatch refuses it. Run `npm run build` after pulling or merging, then re-run
the command.

## Phase Orchestration

For a multi-issue phase, declare `.codeloop/phases/<id>.json` (see
`examples/phases/example.json`) and drive the phase from the root orchestrator:

1. Run `codeloop phase init <definition> --dry-run` to validate branches,
   milestone, ordered issues and branch inference with zero writes; drop
   `--dry-run` to create the collector branch and phase checkpoint.
2. Loop on `codeloop phase next <phaseId> --json` (add `--dry-run` to preview
   with zero writes). The directive names the next step (`start_issue`,
   `resume_issue`, `await_checks`, `merge_pr`, `sync_issue`, `release`,
   `merge_release`, `verify_release`, `await_tag`, `post_release`, `complete`,
   `blocked`, `human_gate`). When it returns `issueDirective`, dispatch stage
   subagents from that per-issue `codeloop next --json` payload — the root never
   edits source, runs gates, or commits.
3. Mechanical subcommands (`merge`, `sync`, `release`, `merge-release`,
   `verify-release`, `post-release`, `record-check`, `reset`, `resume`) run
   idempotently and honor `--dry-run`; failures persist a named stop and exit 1.
   `codeloop phase status <phaseId> --json` is read-only, and
   `codeloop phase prompt <definition>` renders the deterministic orchestrator
   prompt (write only with explicit `--out <path>`).
4. Operator-owned: credentials, branch protections, auto-tag workflow, real
   deploy/smoke hooks in `postRelease.checks`, human approvals, and resolving
   blocked stops with `codeloop phase resume <phaseId>`. Never put secrets in a
   definition; prompts, checkpoints, comments and reports redact tokens and
   configured patterns.

## Swarm Execution (`codeloop swarm`) & Fleet Budget

`phase.execution` in `.codeloop/config.json` configures the concurrent execution
mode shared by `codeloop swarm <milestone>` and
`codeloop phase run <phaseId> [--mode serial|swarm|hybrid]`:

- `mode` (`serial | swarm | hybrid`), `maxConcurrentIssues`, and
  `maxConcurrentSubagents` (never above `circuitBreakers.maxConcurrentSubagents`).
- `tokenBudget` (null falls back to `circuitBreakers.tokenBudgetThreshold`) is a
  fleet cap over the sum of per-issue #604 task token ledgers; exhaustion stops
  new dispatches and appends `FLEET_BUDGET_EXCEEDED` (one event per exhaustion
  transition). `onBudgetExhausted` is
  `stop_new_dispatches | pause_for_human | abort`.
- `leaseTtlSeconds` / `heartbeatSeconds` drive `StageLease` worker leases with
  heartbeat renewal and expired-lease reclaim.
- `eventsFile` defaults to `.codeloop/swarm.events.jsonl`; events use the shared
  schema-v1 envelope and are verified by `codeloop verify`.
- `checkpointRoot` defaults to `.codeloop/swarm` and holds run-level
  `run.json` plus per-issue `issues/<issue>.json`; task checkpoints stay at
  `.agyloop/tasks/<issue>.json` and worktrees at `.worktrees/<issue>`.
- `waves` are ordered concurrency batches and `serialGroups` are mutual-exclusion
  sets. Dependencies (`Depends on #n`, `Blocked by:`, `Requires #n`) are hard
  barriers; merges/sync stay serialized in queue order (`mergeCandidate`).

`codeloop swarm <milestone> --json` and `codeloop phase run <phaseId> --json`
emit one ANSI-free document (`dryRun`, `dispatched`, `budget`, `eventsFile`,
`checkpointPath`); `--dry-run` writes nothing and lists `wouldWrite`.

## Gate Pause Recovery

`next` **reports** a pause; the command that **answers** the gate clears it.
They are not interchangeable — with two exceptions: a `TRIAGE` pause whose pull
request is `MERGED`/`CLOSED` is cleared by `next` itself, because the gate is
already over, and the forward commands `implement` (`APPROVAL`) and `commit`
(`COMMIT`) consume the pause of the gate they answer.

1. Read `actionable`, `actionType` and `pause` from `codeloop next --json`.
   **`actionable` means "a subagent may be dispatched right now"** — it is
   `true` only for a `subagent` directive with no persisted pause. It is
   `false` for every `human_gate` directive (COMMIT, the DISCOVERY
   plan-directory park, the missing-worktree gate), for every persisted pause,
   for `COMPLETED` and `INITIALIZED`, and for every stage whose completion
   condition is already met — those report `actionType: "advance"` with **no
   `invocationPayload`** and name the command to run instead. A human gate
   carries a synthesised `pause` object (`{ gate, pausedAt, resumeCommand: null,
   message }`) because it is a wait on a person, not a checkpoint pause: there
   is nothing to `resume`. A persisted pause carries the real `resumeCommand`
   (`codeloop resume`). Either way, a non-null `pause` means the returned
   payload is **not** a directive to execute.
2. Run the command that ANSWERS the gate — that is what clears its pause:
   `codeloop implement` for `APPROVAL`, `codeloop commit` for `COMMIT`, and
   `codeloop next` for a terminal `TRIAGE` gate. `codeloop resume` is for a
   pause with **no forward command**: wait out the blocking condition first
   (e.g. the provider quota window behind a `CIRCUIT_BREAKER`, exit code `2`,
   nothing is lost), then run it.
3. Re-run `codeloop next --json` after the answering command (or after
   `codeloop resume`) to obtain the directive.

Never re-run `next` in a loop to clear a pause that is not the TRIAGE gate over
a terminal PR — for every other pause it only reads the checkpoint and will
keep reporting the same halt. Non-human gates (`CIRCUIT_BREAKER`) are consumed
automatically once the pipeline transitions again; human gates (`APPROVAL`,
`COMMIT`, `TRIAGE`) are cleared by the command that answers them.
`codeloop status` surfaces the same state as `Paused At Gate`, `Paused At`, and
a `Recovery:` hint.

## AWAIT_CI Background Poller (`AWAIT_CI`)

Entering `AWAIT_CI` for an OPEN delivery PR (via `next`, `commit`, `transition`,
`yolo`, or the default lifecycle) ensures one durable detached background job
polls GitHub for CI completion and Critique PR feedback. The poller is
**observation-only**: it never merges, comments on, labels, closes, or otherwise
mutates the PR, and never advances a stage or bypasses `TRIAGE`. Its named
outcome is persisted under `ciWatch.poll`/`ciWatch.critique` and surfaced
additively as `ciOutcome` on `next --json`.

- `codeloop await-ci status [--issue <n>] [--json]` inspects the persisted watch,
  Critique state, and the lock (`active`, `ownerJobId`, `pid`, `stale`). It is
  read-only and exits 0 even when no poll has started.
- `codeloop await-ci tick [--issue <n>] [--json]` performs one observation-only
  tick, increments `poll.attempts`, refreshes the heartbeat, records the
  actionable/skipped Critique counts and evidence, and saves the checkpoint.
- `codeloop await-ci poll [--issue <n>]` is the detached worker loop. It claims
  the atomic lock at `<workspace>/.agyloop/ci-poll/<issue>.lock`, sleeps at
  least one second between ticks (honouring `ci.intervalSeconds` and the
  remaining `ci.timeoutSeconds` window), renews the lease after each tick, and
  releases the lock on any terminal outcome. A concurrent worker exits silently
  without polling; stale leases are reclaimed and `startedAt`/`attempts` are
  preserved so restarts resume the same job id (`ci-poll:<issue>:<headSha>`).
- CI completion treats `pass`, `fail`, `skipping` and `cancel` buckets as
  terminal. `skipped` checks are ignored for pass/fail; pending checks keep the
  watch open until they settle or `ci.timeoutSeconds` expires
  (`outcome: "timed_out"`, `stopReason: "timeout"`). Primary failures record
  `ci_failed` with the specific failed check names and links; pass without
  actionable feedback records `passed`.
- The Critique workflow/check is matched case-insensitively by name containing
  `critique`. When it completed successfully, PR comments/reviews are inspected:
  only `critical`, `error`, and `warning` findings are actionable TRIAGE
  evidence, while `suggestion`, `info`, `nit`, `question`, and `general` are
  counted as skipped and excluded from evidence, payloads, and gate text.
- Critique non-success is explicit and bounded: a missing check records
  `critique_unavailable` and completion carries a visible warning (never
  `completed`/clean); a failed/skipped/cancelled check records
  `critique_failed`/`critique_skipped`/`critique_cancelled` and produces an
  `AWAIT_CI` human gate naming the outcome (even under `yolo`). All of these
  integrate with the existing `AWAIT_CI -> TRIAGE/COMPLETED` contract.
- `await-ci` is root/operator-only (listed in the state-mutating command guard);
  a dispatched subagent cannot tick or inspect-poll it. `--json` is supported by
  `status` and `tick` and refused by `poll`.

## MCP Server (`codeloop mcp`)

`codeloop mcp` runs a stdio Model Context Protocol server speaking
newline-delimited JSON-RPC 2.0 on stdout only. It advertises exactly seven
tools (`next`, `status`, `branch-info`, `triage-list`, `gate-report`, `review`,
`deviation`; `transition` is never exposed) and spawns the workspace's own CLI
per call, with the child inheriting `AGY_SUBAGENT` guardrails. `--json` and
`--dry-run` are refused. See [`docs/mcp-server.md`](../../../docs/mcp-server.md)
for the transport, schema catalog, error codes and `AgentAdapter` contract.

## Event Ledger, Verify and Rebuild-State

The append-only, hash-chained event ledger (`docs/event-ledger.md`, schema v1)
is the source of truth for derived state; `.agyloop/state.json` and
`.agyloop/tasks/<n>.json` are rebuildable caches.

- `codeloop verify [--issue <id>]` re-walks the ledger (all scopes or one) and
  exits non-zero naming the first bad `seq`. Read-only; `--json` and `--dry-run`
  are refused.
- `codeloop rebuild-state [--issue <id>] [--dry-run]` derives the checkpoint
  cache from the ledger (stage, pauses, history) and prints the rebuilt stage
  and `pausedAtGate`. `--json` is refused.
- `codeloop reset` appends a `RESET` event instead of truncating history.
