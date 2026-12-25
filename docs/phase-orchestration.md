# Phase Orchestration

`codeloop phase` adds a first-class **phase** layer above the per-issue
lifecycle. A phase is declared once in a tracked JSON definition; `codeloop`
validates it, persists phase progress separately from per-issue checkpoints,
emits truthful next directives, renders one deterministic orchestrator prompt
from a shared invariant policy, and offers idempotent mechanical commands.

The phase layer never replaces or weakens the existing single-issue lifecycle:
`APPROVAL`, `QUALITY_GATE`, `REVIEW`, `COMMIT`, `TRIAGE`, their checkpoints and
their subagent invocation payloads remain the source of truth for one issue.

## Phase Definition

Store definitions under `.codeloop/phases/<id>.json` (tracked). A `.json` path
may also be passed directly. See `examples/phases/example.json`.

```json
{
  "schemaVersion": 1,
  "id": "example",
  "title": "Example Phase",
  "collectorBranch": "phase/example",
  "baseBranch": "main",
  "milestone": { "title": "Phase 1 Example" },
  "label": "phase:1",
  "umbrellaIssue": 1,
  "excludedIssues": [],
  "issues": [
    { "number": 2, "rationale": "First ordered issue", "mode": "auto", "risks": [] }
  ],
  "mergePolicy": { "method": "merge", "allowNoChecks": false },
  "waitPolicy": {
    "checkTimeoutSeconds": 900,
    "checkIntervalSeconds": 30,
    "noChecksGraceSeconds": 30,
    "commentGraceSeconds": 30,
    "maxTriageRounds": 3,
    "maxReviewRounds": 3
  },
  "release": {
    "targetVersion": "0.2.0",
    "baseBranch": "main",
    "expectedSemVerLabel": "release:minor",
    "tagPolicy": "optional",
    "tagPrefix": "v",
    "tagWaitTimeoutSeconds": 900,
    "versionSource": { "kind": "json", "file": "package.json", "field": "version" }
  },
  "postRelease": { "checks": [] },
  "standingRules": [],
  "stopConditions": [],
  "reporting": { "updateUmbrella": true, "redactPatterns": [] }
}
```

### Schema summary

- `schemaVersion` must be `1`. Unknown fields are rejected with a field path.
- `id` matches `^[a-z0-9][a-z0-9._-]*$`.
- `collectorBranch` must start with `phase/` or `feature/` and differ from
  `baseBranch` (default `main`).
- `milestone` requires a `title` and/or positive `number`.
- `umbrellaIssue` is a positive issue number and must never appear in `issues`
  or `excludedIssues`.
- `issues` is a non-empty, duplicate-free, dependency-ordered list. Each entry
  supports `rationale`, `mode` (`auto|bug|discovery|enhancement|plan`) and
  `risks`. `bug`/`discovery` hint `codeloop plan --type discovery`;
  `enhancement`/`plan` hint `codeloop plan --type implementation`; `auto`
  leaves the type implicit.
- `mergePolicy.method` is `merge` (default), `squash` or `rebase`;
  `allowNoChecks` defaults to `false`. No admin/force options exist.
- `waitPolicy` bounds check waits, no-check grace, comment grace, triage rounds
  and review rounds.
- `release` requires strict SemVer `targetVersion`, the same `baseBranch` as the
  phase, a defined `expectedSemVerLabel` (`release:major|minor|patch`),
  `tagPolicy` (`optional|required|forbidden`), `tagPrefix` (default `v`),
  `tagWaitTimeoutSeconds`, and `versionSource` (`json` field or `regex`
  capture in a safe relative file). Optional `preBumpCommand`,
  `verifyCommand` and `verifyTimeoutSeconds` (default 300) are supported.
- `postRelease.checks` are generic:
  - `type: "command"` requires `command`; executes with a bounded timeout.
  - `type: "checklist"` requires non-empty `items`; recorded manually via
    `record-check`.
  - `readOnly` defaults to `true`; `readOnly: false` requires a non-empty
    `restoreCommand`, executed after the check and recorded as `blocked` when
    restoration fails.
- `reporting.updateUmbrella` defaults to `true`; `redactPatterns` must compile
  as regular expressions.

## Validation before writes

`codeloop phase init <definition>` performs all validation before any write:

1. schema validation (unknown fields, policies, duplicates);
2. git branch context (workspace root, current branch, merged collectors);
3. GitHub milestone resolution and issue reads;
4. milestone membership and ordered issue validation;
5. branch inference against the collector branch.

Failures are named (`malformed_definition`, `definition_missing`,
`collector_already_merged`, `milestone_missing`, `issue_missing`,
`issue_outside_milestone`, `branch_mismatch`) and create no checkpoint,
directory, branch or checkout change.

## Phase state and progression

Phase checkpoints live at
`.agyloop/phases/<workspaceHash12>-<phaseId>.json`, where the hash is
`sha256(realpath(workspaceRoot))` truncated to 12 hex characters. The directory
is git-ignored in this repository and scaffolded into consumer `.gitignore`
rules. Writes are atomic (temp file + fsync + rename). A corrupt checkpoint
fails closed with `corrupt_state` naming the path and the scoped recovery
command `codeloop phase reset <phaseId>`.

Checkpoint steps: `ISSUE -> AWAIT_CHECKS -> MERGE -> SYNC -> RELEASE ->
RELEASE_CHECKS -> RELEASE_MERGE -> VERIFY_RELEASE -> POST_RELEASE -> COMPLETE`,
plus `BLOCKED` with a persisted stop `{ code, reason, humanGate, recordedAt }`.

Each issue summary records status, PR number/URL, head SHA, base/head branches,
merge commit, checks result/detail/start, triage/review round counts and any
stop reason. The release summary records PR/merge, label/version, tag state
and verification evidence. Post-release records `pending|passed|failed|skipped|blocked`
with redacted reason/evidence and timestamp.

`codeloop phase next <phaseId> --json` re-reads live state on every call. It
delegates issue-stage directives through `PhaseIssueDirectiveReader` (the same
`GetNextActionUseCase` wiring as `codeloop next`) and embeds the exact issue
directive, so the phase layer can never contradict `codeloop next --issue N --json`
or invent a completed stage. Repeated calls are idempotent; `--dry-run` performs
zero writes and lists suppressed writes in `wouldWrite`.

## Phase execution modes

A phase can execute its ordered issues one at a time (`serial`, the default),
concurrently (`swarm`), or with ordered wave/hybrid batches (`hybrid`). The
execution mode lives in `.codeloop/config.json`:

```json
{
  "phase": {
    "execution": {
      "mode": "swarm",
      "maxConcurrentIssues": 2,
      "maxConcurrentSubagents": 4,
      "tokenBudget": null,
      "onBudgetExhausted": "stop_new_dispatches",
      "leaseTtlSeconds": 900,
      "heartbeatSeconds": 30,
      "eventsFile": ".codeloop/swarm.events.jsonl",
      "checkpointRoot": ".codeloop/swarm",
      "waves": [],
      "serialGroups": []
    }
  }
}
```

- `mode` is `serial | swarm | hybrid`; `serial` forces one issue at a time.
- `maxConcurrentIssues` bounds concurrent dispatches; `maxConcurrentSubagents`
  must not exceed `circuitBreakers.maxConcurrentSubagents`.
- `tokenBudget: null` falls back to `circuitBreakers.tokenBudgetThreshold`.
  The governor aggregates every queue issue's existing #604 task token ledger
  and, on exhaustion, halts new dispatches and records a
  `FLEET_BUDGET_EXCEEDED` event. `onBudgetExhausted` is
  `stop_new_dispatches | pause_for_human | abort` (default drains in-flight work
  and dispatches nothing new).
- `leaseTtlSeconds` / `heartbeatSeconds` drive worker dispatch leases
  (`StageLease`); a pending launch renews its lease on the heartbeat timer and
  an expired lease is reclaimed and re-dispatched with an incremented attempt.
- `waves` are ordered concurrency batches; `serialGroups` are mutual-exclusion
  sets. Dependencies parsed from issue bodies (`Depends on #n`, `Blocked by: #n`,
  `Requires #n`) are hard barriers.
- `eventsFile` receives schema-v1 hash-chained events (see
  `docs/event-ledger.md` §9) and `checkpointRoot` holds per-run, per-issue
  worker checkpoints (`.codeloop/swarm/<runKey>/run.json` and
  `issues/<issue>.json`). Per-issue task checkpoints stay at
  `.agyloop/tasks/<issue>.json` and isolated worktrees at `.worktrees/<issue>`.

Run the concurrent execution layer with:

```bash
codeloop swarm <milestone> [--mode serial|swarm|hybrid] [--dry-run] [--json]
codeloop phase run <phaseId> [--mode serial|swarm|hybrid] [--dry-run] [--json]
```

`codeloop swarm <milestone>` resolves the milestone's dependency-ready issues
(ascending issue order by default) and dispatches up to the configured
concurrency; `codeloop phase run <phaseId>` uses the phase definition's ordered
issues, collector/base branches and configured mode. Every dispatched issue gets
a distinct worktree, task checkpoint, swarm worker checkpoint and lease id.
Implementation is concurrent, while merges / `sync` / issue-close verification
remain serialized in queue order: the result exposes only the earliest completed
queue issue as `mergeCandidate` once every earlier issue is closed/merged/synced.
`--json` emits one ANSI-free document containing `dryRun`, `dispatched`,
`budget`, `eventsFile` and `checkpointPath`; `--dry-run` computes the schedule
and `wouldWrite` list with zero writes and no worker launches.

## CLI commands

| Command | Writes? | Notes |
|---|---|---|
| `codeloop phase init <definition>` | yes (branch + checkpoint) | Idempotent if checkpoint exists; `--dry-run` zero writes |
| `codeloop phase status <phaseId> [--json]` | no | Single JSON document includes `dryRun: false` |
| `codeloop phase next <phaseId> [--json] [--dry-run]` | mechanical | Emits `actionType` (`start_issue`, `resume_issue`, `await_checks`, `merge_pr`, `sync_issue`, `release`, `merge_release`, `verify_release`, `await_tag`, `post_release`, `complete`, `blocked`, `human_gate`), `actionable`, optional `retryAfterSeconds`/`humanGate` |
| `codeloop phase prompt <definition> [--out <path>] [--dry-run]` | only explicit `--out` on real run | stdout by default; deterministic; redacted |
| `codeloop phase run <phaseId> [--mode serial\|swarm\|hybrid] [--json] [--dry-run]` | swarm checkpoints + worktrees | Dispatches the phase's ordered issues through the swarm coordinator; mode defaults to `phase.execution.mode` |
| `codeloop swarm <milestone> [--mode serial\|swarm\|hybrid] [--json] [--dry-run]` | swarm checkpoints + worktrees | Concurrent milestone dispatcher; `--json` one document; honors fleet budget and appends schema-v1 events |
| `codeloop phase merge <phaseId>` | PR merge + checkpoint | Requires green checks (or configured `allowNoChecks`), matching head SHA/base/head and configured method |
| `codeloop phase sync <phaseId>` | collector + closure + umbrella | Fast-forwards, runs `codeloop sync`, verifies close, idempotent progress comment marker |
| `codeloop phase release <phaseId>` | release PR + checkpoint | Requires all ordered issues closed; validates expected label before label/PR writes |
| `codeloop phase merge-release <phaseId>` | release PR merge + checkpoint | Revalidates base/head/label/head SHA/checks |
| `codeloop phase verify-release <phaseId>` | verification evidence + checkpoint | Fetches base, checks exact target version, tag policy, runs optional verify command |
| `codeloop phase post-release <phaseId>` | command checks + checkpoint | Runs pending command checks, restores non-read-only checks |
| `codeloop phase record-check <phaseId> <checkId> <status> [--reason <text>]` | checklist check + checkpoint | Only checklist items; non-passed requires reason; conflicting rerun refuses |
| `codeloop phase reset <phaseId> [--dry-run]` | deletes only this phase checkpoint | Explicit recovery; never touches `.agyloop/tasks/*` |
| `codeloop phase resume <phaseId> [--dry-run]` | clears stop | Idempotent; never resets issue/release/smoke progress |

`--json` is supported only by `phase status` and `phase next`. `--dry-run` is
supported by all mutating phase subcommands (`phase status` refuses it).
Exit codes: `0` on success/directive, `1` on named error or refusal.

## Prompt generation

`codeloop phase prompt` renders:

- phase-specific sections (`Phase Metadata`, `Ordered Issues`,
  `Merge & Wait Policy`, `Release Policy`, `Post-Release Checks`,
  `Standing Rules`, `Stop Conditions`, `Reporting`) from the definition only;
- all invariant sections from one shared template: host-driven orchestration,
  per-issue lifecycle, pull requests, sync & closure, release, post-release
  hooks, stop conditions & reporting, secrets hygiene.

Changing a phase field changes only its corresponding section. There are no
timestamps, hostnames or absolute workspace paths in the rendered prompt. The
whole prompt passes through `SecretRedactor` (tokens, Bearer headers, URL
credentials, secret query parameters and configured `redactPatterns`), and no
secrets are stored in checkpoints, comments, status output or reports.

## Milestone Release & SemVer Workflow

Milestone releases are labeled from the conventional commits between `main`
and the collector branch:

- `release:major` — breaking changes (`!` marker or `BREAKING CHANGE` footer);
- `release:minor` — at least one `feat` commit (with no breaking change);
- `release:patch` — otherwise.

Precedence is `major > minor > patch`. `codeloop release [phaseBranch]` and
`codeloop phase release <phaseId>` compile the changelog and open the
SemVer-labeled release PR to `main`. The phase path continues through
`merge-release` -> `verify-release` -> `post-release`; the expected release
label is validated before any label or PR write, and published tags are never
moved or deleted.

After the release PR merges, the `tag` job in `.github/workflows/ci.yml`
publishes the release. It runs only on a `push` to `main`
(`github.ref == 'refs/heads/main'`), uses the pinned `ajxcodes/auto-tag` action
with `default-bump: patch`, `package-json: 'true'` and `create-release: 'true'`,
and pushes the floating `MAJOR`, `${MAJOR}.x` and `latest` tags.

The Phase 7 finality contract lives in `.codeloop/phases/phase-7.json`:
collector branch `phase/7`, base branch `main`, target version `0.8.0`,
expected label `release:minor`, `tagPolicy: "required"`, and a post-release
checklist that verifies `v0.8.0` and its auto-tag release workflow result.
Before release sign-off, run `codeloop verify`: it re-walks every task ledger
and the configured swarm events ledger, naming the first bad `seq` on tamper.
`codeloop rebuild-state` derives the checkpoint cache from the event ledger.

## Operator-owned steps

`codeloop` deliberately does not own:

- credentials or `gh` authentication;
- branch protection rules or repository permissions;
- the auto-tag workflow that publishes tags after a release PR merges;
- real deploy/smoke commands or hosts — declare them only in `postRelease.checks`;
- human approvals at `APPROVAL`, `COMMIT`, `TRIAGE`, and manual checklist
  recording;
- resolving blocked stops with `codeloop phase resume`.

The root orchestrator still dispatches stage subagents from `codeloop next --json`
directives; the phase CLI performs only mechanical orchestration and never edits
tracked source, auto-approves plans, or merges with pending/failing checks.
