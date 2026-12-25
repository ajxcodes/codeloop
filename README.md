# CodeLoop (`codeloop`)

[![Release](https://img.shields.io/github/v/release/ajxcodes/codeloop?label=Release&color=0e8a16)](https://github.com/ajxcodes/codeloop/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Google Antigravity Plugin](https://img.shields.io/badge/Antigravity-Plugin%20v2-purple.svg)](https://github.com/ajxcodes/codeloop)
[![OpenCode Compatible](https://img.shields.io/badge/OpenCode-Skill%20%2B%20CLI-00ADD8.svg)](integrations/opencode/codeloop-skill.md)
[![Project Tracking](https://img.shields.io/badge/Roadmap-ajxcodes%2Fprojects%2347-brightgreen.svg)](https://github.com/ajxcodes/projects/issues/47)

> **Multi-Subagent Development Lifecycle Orchestrator for Google Antigravity (`agy`) and OpenCode (`opencode`)**

`codeloop` (formerly `agyloop`) transforms autonomous coding agents from single-prompt chat assistants into a governed, context-isolated software delivery pipeline with isolated Git worktrees, cryptographic plan locking, two-tier code review, and resilient circuit breakers:

$$\text{Discovery (Bugs)} \longrightarrow \text{Plan} \longrightarrow \text{Approve} \longrightarrow \text{Implement} \longrightarrow \text{Quality Gate} \longrightarrow \text{Two-Tier Review} \longrightarrow \text{Commit \& PR} \longleftrightarrow \text{Triage}$$

---

## 🎯 Why CodeLoop?

1. **Context Saturation & Token Degradation**: Cramming deep repository exploration, multi-file edits, compiler output, test logs, and code review into one conversational context bloats tokens, degrades reasoning, and causes agent drift. `codeloop` dispatches single-turn, role-scoped leaf subagents with fresh context windows at every stage.
2. **Ephemeral Planning & Unpinned Specs**: Chat-only plans vanish across IDE reloads or branch switches, and agents silently rewrite requirements mid-flight. `codeloop` persists artifacts in `artifacts/plans/<issue>-<slug>/`, freezes approved plans by SHA-256 digest, and requires explicit `PLAN_DEVIATION` records if an approved literal must change.
3. **One-Size-Fits-All Model Spend**: Running frontier reasoning models to parse test logs wastes quota, while lightweight models underperform on architectural design. `codeloop` routes each lifecycle stage (`discovery`, `planner`, `implementer`, `gate`, `reviewer`, `triage`) to its optimal model tier, with automatic quota failover and checkpointed `429` pauses.
4. **Ungoverned Verdicts & Silent Commits**: Autonomous agents frequently claim tests passed without running them, edit the root workspace directly, or commit without review. `codeloop` isolates every task in `.worktrees/<issue>`, enforces orchestrator-only `gate-report` and `review` channels backed by measured evidence, and gates delivery on two-tier verification.

---

## ✨ Core Capabilities

- **Dual-Host Agent Orchestration**: Native plugin and subagent directives for **Google Antigravity (`agy`)** and first-class skill + slash-command integration for **OpenCode (`opencode`)**, emitting host-aware tool vocabularies per role.
- **Polyglot & Monorepo Project Scaffolder (`codeloop init`)**: Detects Node (`npm`/`pnpm`/`yarn`/`bun` workspaces), TypeScript, Python (`uv`/`pytest`), Go, Rust (`cargo`), Java/Kotlin (Gradle/Maven), .NET, Docker Compose, Playwright/Cypress E2E, and `nektos/act` GitHub Actions workflows to generate `.codeloop/config.json` and symlink-safe `.gitignore` rules.
- **Multi-Task State Machine & Worktree Isolation**: Concurrent per-issue checkpoints (`.agyloop/tasks/<issue>.json`), dual-branch collector routing (`main` $\rightarrow$ `phase/*` or `feature/*` $\rightarrow$ `task/<id>-<slug>` / `fix/<id>-<slug>`), and mandatory `.worktrees/<id>` isolation.
- **Governed Verification Evidence**:
  - **Approved Plan Locking**: SHA-256 digest verification, pre-approval `### Baseline Evidence` execution, static sandboxing checks for `### Manual Smoke Test Protocol`, and audited `PLAN_DEVIATION` tracking.
  - **Measured Quality Gates**: Plan-derived `### Quality Gate Targets`, vacuous-diff refusal, workflow lint composition (`act` / `actionlint`), and mandatory `GATE_REPORT_JSON` filing.
  - **Two-Tier Code Review**: Automated **Critique CLI** static/AI diff diagnostics pinned via `<report>.provenance.json` sidecars + read-only **Reviewer Subagent** Acceptance Criteria verification (`AC_EVIDENCE:`), with audited false-positive refutation (`--refute`).
- **Closed-Loop PR Triage & Milestone Releases**: Inspects inline review threads, PR conversation comments and operator free-text notes (`codeloop triage --feedback "<text>"`); in standard mode the triage subagent proposes and a human approves (`codeloop triage propose` then `codeloop triage approve`), reconciles collector-branch merges (`codeloop sync`), and compiles SemVer-labeled milestone release PRs (`codeloop release`).
- **Operational Safety & Resilience**: Configurable circuit breakers, HTTP `429` / `RESOURCE_EXHAUSTED` quota halting (`exit 2`) with lossless `codeloop resume`, stale-build execution guards (`bin/stale-dist.js`), and emergency quarantine (`codeloop abort`).

---

## 🏗️ Architecture & Lifecycle Contract

`codeloop` coordinates specialized, context-isolated leaf subagents across an 8-stage state machine:

```text
[GitHub Issue / Task Context]
              │
              ▼
┌──────────────────────────────────────────────────────────────┐
│ 1. Pre-Flight & Conditional Discovery (`DISCOVERY`)          │
│    • Halts cleanly on CLOSED issues or MERGED PRs            │
│    • Routes OPEN PRs with feedback directly to `TRIAGE`      │
│    • Bug issues park for empirical RCA (`[Discovery] - ...`) │
│    • Feature/chore issues advance straight to `PLAN`         │
└──────────────────────────────┬───────────────────────────────┘
                               │
                               ▼
┌──────────────────────────────────────────────────────────────┐
│ 2. Planning Subagent (`PLAN` — Scoped Read-Only)             │
│    • Inspects codebase without mutating tracked files        │
│    • Writes persistent spec to `artifacts/plans/<id>-<slug>` │
│      - `[Discovery] - {Title}.md` (for defects)              │
│      - `implementation_plan.md`                              │
│      - `CodeLoop Summary.md`                                 │
└──────────────────────────────┬───────────────────────────────┘
                               │
                               ▼
       [🛑 Human Approval Gate (`APPROVAL`) + Digest Lock]
                               │ (Interactive or auto in `yolo`)
                               ▼
┌──────────────────────────────────────────────────────────────┐
│ 3. Implementation Subagent (`IMPLEMENT` — Isolated Worktree) │
│    • Provisions `.worktrees/<id>` off collector branch       │
│    • Executes approved plan with syntax-only local checks    │
│    • Files explicit `PLAN_DEVIATION` if a literal must shift │
└──────────────────────────────┬───────────────────────────────┘
                               │
                               ▼
┌──────────────────────────────────────────────────────────────┐
│ 4. Quality Gate Subagent (`QUALITY_GATE` — Isolated Shell)   │
│    • Runs plan's `Quality Gate Targets` or detected suite    │
│    • Refuses vacuous (zero-diff) or unmeasured test runs     │
│    • Emits `GATE_STATUS: PASSED | FAILED`,                   │
│      `TEST_METRICS: X passed, 0 failed, 0 skipped`,          │
│      and `GATE_REPORT_JSON` filed via `codeloop gate-report` │
└──────────────────────────────┬───────────────────────────────┘
                               │
                               ▼
┌──────────────────────────────────────────────────────────────┐
│ 5. Two-Tier Review (`REVIEW` — Critique + AI Audit)          │
│    • Tier 1: `critique --commit <base>` + provenance sidecar │
│    • Tier 2: Read-only Reviewer audits ACs (`AC_EVIDENCE:`)  │
│    • Verdict filed by orchestrator via `codeloop review`     │
└──────────────────────────────┬───────────────────────────────┘
                               │
                               ▼
┌──────────────────────────────────────────────────────────────┐
│ 6. Conventional Commit & PR Delivery (`COMMIT`)              │
│    • Drafts semantic commit (`feat:`, `fix:`) & strips URLs  │
│    • `codeloop commit --create-pr` pushes, opens collector   │
│      PR with `Closes #<id>`, and tears down `.worktrees/<id>`│
└──────────────────────────────┬───────────────────────────────┘
                               │
                               ▼
┌──────────────────────────────────────────────────────────────┐
│ 7. PR Review Triage (`TRIAGE`) ──► `COMPLETED`               │
│    • Routes open PR review threads (`implement`, `plan`,     │
│      `discovery`, `completed`, or `dismiss -m "<notes>"`)    │
│    • Automatically exits to `COMPLETED` once PR merges       │
└──────────────────────────────────────────────────────────────┘
```

### Governed Verification Invariants

- **Measured Test Evidence (`TEST_METRICS`)**: A gate report may declare the test count its runner does not print (such as `go test ./...` or `ctest`): append `TEST_METRICS: <n> passed, <n> failed, <n> skipped` to the command output. A `PASSED` report whose executed test command has no measured positive total (`"testsPassed": null` or `0`) is refused at `codeloop gate-report` filing and again at `codeloop transition REVIEW`.
- **Plan Integrity & `PLAN_DEVIATION` Governance**: At `APPROVAL`, `codeloop` locks the plan's SHA-256 digest, verifies `### Baseline Evidence`, lints `### Manual Smoke Test Protocol` fences for temp-sandbox isolation, and validates `### Quality Gate Targets` (rejecting committed-tree-only assertions like `git diff --exit-code` that cannot pass pre-commit). If an approved plan literal cannot be satisfied as written, the implementer emits a `PLAN_DEVIATION:` block (`planSection`, `planLiteral`, `implementedAssertion`, `reason`, optional `files`), which the orchestrator files via `codeloop deviation --issue <n> --deviation-file <path>`. Both `transition REVIEW` and `codeloop commit` refuse while any deviation remains unacknowledged (`codeloop deviation --issue <n> --ack PD-1 --reason "<why>"`).
- **Two-Tier Review, `AC_EVIDENCE`, & Audited Refutations**: Tier 1 runs `critique` in the task worktree against `--commit <base>` and verifies its `<report>.provenance.json` sidecar against the active base and `HEAD`. Tier 2 requires every `APPROVED` verdict to include an `AC_EVIDENCE:` block citing delivered files; citations outside the delivered change set mark criteria `unverifiable` and block certification. Non-actionable critique affirmations are separated from blocking findings automatically, and factually false findings verified by the operator can be refuted on the audit trail via `codeloop review --refute '<path>:<line>[#<severity>]=<reason>'`.
- **Subagent Session Boundary**: Dispatched leaf subagents (`planner`, `implementer`, `gate`, `reviewer`, `triage`) are prohibited from mutating pipeline state or spawning nested subagents; `codeloop gate-report` and `codeloop review` reject invocations from inside a worker subagent environment.
- **Clean Room Input Restriction (`--clean-room`)**: Per-task policy for reimplementation work. `--clean-room` with repeatable `--clean-room-allow <path>` and `--clean-room-forbid <path>` lists records allowed inputs and forbidden reference paths on the checkpoint and event ledger; all four role prompts carry the lists, and a reviewer-reported `CLEAN_ROOM_VIOLATION` forces `CHANGES_REQUESTED` and is recorded in the ledger. It is an agent policy, not an OS sandbox — see [`docs/clean-room.md`](docs/clean-room.md).

---

## 📦 Installation & Host Setup

### Prerequisites
- **Node.js** `>= 18.0.0` (Node 22/24 LTS recommended)
- **Git** `>= 2.38+` (for isolated `git worktree` management)
- **GitHub CLI (`gh`)** `>= 2.40.0` (authenticated via `gh auth status`)
- **`jq`** (recommended for POSIX shell verification scripts)

### 1. Clone & Build CodeLoop
```bash
git clone https://github.com/ajxcodes/codeloop.git ~/code/codeloop
cd ~/code/codeloop
npm ci
npm run build

# Link the CLI into ~/.local/bin (ensure ~/.local/bin is on your PATH)
mkdir -p ~/.local/bin
ln -sfn ~/code/codeloop/bin/codeloop.js ~/.local/bin/codeloop
codeloop --version   # prints the version from package.json
```
*(Cross-platform launchers are included in `bin/`: POSIX `/bin/sh` scripts `bin/codeloop` & deprecated shim `bin/agyloop`, Node entrypoints `.js`, plus Windows `.cmd` and `.ps1` wrappers.)*

### 2. Register with Google Antigravity (`agy`)
Symlink the repository into the global Antigravity plugins directory (`~/.gemini/config/plugins/codeloop`) and validate the Plugin V2 manifest contract:
```bash
./bin/setup-symlink.sh
./bin/verify-install.sh
```
*`setup-symlink.sh` idempotently links `{project-root}` to `~/.gemini/config/plugins/codeloop`.*

### 3. Register with OpenCode (`opencode`)
Install the OpenCode skill (`~/.config/opencode/skills/codeloop/SKILL.md`) and idempotently register the `/codeloop` slash command in `opencode.json` / `opencode.jsonc`:
```bash
codeloop opencode install
```

### 4. Install or Update the Critique CLI (Tier 1 Review)
```bash
codeloop critique install
codeloop critique status
```

### 5. Optional Ether Sandbox Provider (Pre-flight, Quality Gates, Abort)
CodeLoop is a thin consumer of [Ether](https://github.com/ajxcodes/ether) (`>= 0.1.5`): Ether owns runtime detection, MiniStack, nested services, and sandbox cleanup. Resolve `ether` via `sandbox.ether.etherBinary`, `ETHER_BIN`, the managed install path, or `PATH`; manage it with:
```bash
codeloop ether status [--json]
codeloop ether install [--dry-run]
codeloop ether update [--dry-run]
```
Pre-flight surfaces `ether doctor` health/warnings without failing when Ether is absent; eligible projects (`.ether.toml` or cloud signals) run `ether --json --worktree <task-id> up` before quality gates, merge every `data.env` binding into gate commands and the frozen smoke protocol, and always teardown with `down` + sandbox-scoped `prune --sandbox <id>`. Emergency abort delegates orphan cleanup to Ether (`abort --dry-run` plans without mutation). See [`docs/sandbox-integration.md`](docs/sandbox-integration.md) and Ether's consumer contract [`docs/codeloop-smoke-hooks.md`](https://github.com/ajxcodes/ether/blob/main/docs/codeloop-smoke-hooks.md).

---

## 🚀 Operational Modes & CLI Reference

### Initialize Any Target Repository
```bash
# Interactive setup: detects ecosystems, workspaces, test/lint/smoke profiles, and updates .gitignore
codeloop init

# Non-interactive / preview modes
codeloop init --yes
codeloop init --dry-run --json
```

### End-to-End Lifecycle Commands
```bash
# Standard interactive lifecycle (pauses at [APPROVAL] and [COMMIT] human gates)
codeloop --issue 320

# Plan-only mode: scaffolds artifacts/plans/<id>-<slug>/ and parks at [PLAN] (or [DISCOVERY] for bugs)
codeloop plan --issue 320

# Resume implementation from an approved plan inside an isolated .worktrees/<id> checkout
codeloop implement --issue 320

# Unattended fast-path: auto-approves plan gate and runs quality gates + Tier 1 review
codeloop yolo --issue 320

# Full hands-off delivery: plan -> implement -> gates -> review -> commit -> open PR
codeloop yolo --issue 320 --commit-after

# Commit, push task branch, and open PR targeting the collector/base branch
codeloop commit --issue 320 --create-pr
```
*(Inside Antigravity or OpenCode chat sessions, invoke `/codeloop`, `/codeloop plan`, `/codeloop implement`, or `/codeloop yolo`.)*

### Subagent Orchestration & Governance Commands

| Command | Purpose |
|---|---|
| `codeloop next [--issue <n>] [--json]` | Inspect state and emit the next `invoke_subagent` payload (`actionable`, `actionType`, `pause`, additive `ciOutcome` at `AWAIT_CI`) |
| `codeloop await-ci [status\|tick\|poll] [--issue <n>] [--json]` | Inspect (`status`) or execute one observation (`tick`) of the durable `AWAIT_CI` background poller; `poll` is the detached worker loop. Skips `skipped` checks, surfaces Critique `warning`/`error`/`critical` findings as TRIAGE evidence, ignores `suggestion`/`info`, and records named `critique_unavailable`/`critique_failed`/`critique_skipped`/`timed_out` outcomes without mutating or merging the PR |
| `codeloop status [--issue <n>] [--json]` | Render multi-task status matrix, active worktrees, PR delivery state, and gate pauses |
| `codeloop branch-info [--issue <n>] [--json]` | Read-only inspection of base collector branch, task branch, and PR target |
| `codeloop transition <STAGE> [--issue <n>]` | Advance or walk back the state machine across legal stage transitions |
| `codeloop gate-report --issue <n> --report-file <f>` | File a Quality Gate subagent's `GATE_REPORT_JSON` evidence block (`--report-stdin` supported) |
| `codeloop review --issue <n> [--verdict-file <f>]` | File Reviewer `AC_EVIDENCE` verdict, cross-check `--critique-report`, or `--refute` false positives |
| `codeloop deviation --issue <n> [...]` | File (`--deviation-file`), list, or acknowledge (`--ack <id> --reason <text>`) plan deviations |
| `codeloop ingest [--ingest-source <name> --ingest-status COMPLETED\|FAILED\|SKIPPED --digest-file <path\|->]` | File per-source inbound INGEST results into `artifacts/plans/` and the task checkpoint (or list reconciled sources with `--json`); legal only at `INGEST`; `--no-ingest` on plan/implement/yolo/default bypasses the stage |
| `codeloop interview [--answers-file <path\|-> \| --answers-stdin]` | Record INTERVIEW spec answers into `artifacts/plans/<issue>-<slug>/spec.md`, record the spec hash in the plan and advance `INTERVIEW -> PLAN`; `--skip-interview` bypasses the gate without writing a spec. `yolo` writes an `## ASSUMPTIONS` spec instead of blocking; `next --json` reports `human_gate` until answered |
| `codeloop triage [action] [--issue <n>]` | Bare `codeloop triage` lists PR comments (read-only). Standard mode: `codeloop triage propose --action <a> [--notes ...]` → human `codeloop triage approve`; operator notes via `codeloop triage --feedback "<text>"` (COMPLETED/AWAIT_CI/TRIAGE with OPEN PR). Direct `<action>` (`implement`, `plan`, `discovery`, `completed`, `dismiss -m "<notes>"`) routes unattended under `yolo`, `triage.requireApproval: "never"`, or non-note evidence under `operator-notes-only` (default is `always` in `.codeloop/config.json`) and records `approvedBy` plus `ASSUMED` |
| `codeloop sync [--dry-run]` | Fast-forward collector branch and reconcile/auto-close issues for merged collector PRs |
| `codeloop migrate-issue -i <n[,n]> -d <owner/repo>` | Cross-repo issue migration: copies title/body/comments with attribution, maps/filters labels, assigns a destination milestone, and closes the source with a back-link (`--dry-run`, `--keep-source`) |
| `codeloop release [branch] [--dry-run]` | Compile deliverable changelog and open a SemVer-labeled (`release:*`) PR to `main` |
| `codeloop phase <subcommand> [...]` | First-class phase orchestration: `init`, `status`, `next`, `prompt`, `run`, `merge`, `sync`, `release`, `merge-release`, `verify-release`, `post-release`, `record-check`, `reset`, `resume`. `phase status`/`phase next`/`phase run` support `--json`; mutating subcommands support `--dry-run`; `phase prompt` renders one deterministic orchestrator prompt and writes only with explicit `--out`; `phase run <phaseId> [--mode serial\|swarm\|hybrid]` executes ordered issues through the swarm coordinator (mode defaults to `phase.execution.mode`) |
| `codeloop swarm <milestone> [--mode serial\|swarm\|hybrid] [--json] [--dry-run]` | Concurrent multi-issue swarm coordinator (issue #612): resolves dependency-ready milestone issues, leases and dispatches up to `phase.execution` concurrency into isolated worktrees/checkpoints, aggregates the fleet token budget (`FLEET_BUDGET_EXCEEDED` on exhaustion), and appends schema-v1 events to `.codeloop/swarm.events.jsonl` (verified by `codeloop verify`) |
| `codeloop verify [--issue <n>]` | Re-walk the append-only event ledger (all scopes or one issue) and exit non-zero naming the first bad `seq`; includes the configured swarm events ledger (see [`docs/event-ledger.md`](docs/event-ledger.md)) |
| `codeloop rebuild-state [--issue <n>] [--dry-run]` | Derive the `.agyloop/` checkpoint cache from the event ledger and report the rebuilt stage and pause |
| `codeloop worktree [list\|clean\|prune\|remove <id>]` | Manage isolated `.worktrees/<id>` checkouts (`--prune-stale`, `--subagents`, `--all`) |
| `codeloop ether [status\|install\|update]` | Manage the Ether sandbox provider (`>= 0.1.5`), checksum-verified managed install, doctor diagnostics, and pre-flight/gate/abort integration ([docs](docs/sandbox-integration.md)) |
| `codeloop resume [--issue <n>]` | Clear a persisted gate pause (e.g. `CIRCUIT_BREAKER`) and bank human/quota wait duration |
| `codeloop halt --reason quota [--issue <n>]` | Record an external HTTP `429` / quota exhaustion at `CIRCUIT_BREAKER` and exit with code `2` |
| `codeloop abort [--issue <n>] [--quarantine]` | Emergency stop: terminate subagents, clear locks, and quarantine dirty task worktrees |
| `codeloop reset [--issue <n> \| --all]` | Reset a specific task checkpoint or clear workspace checkpoints |
| `codeloop config` / `codeloop models` / `codeloop prompt [role]` | Inspect resolved configuration, Gemini/OpenCode model mappings, and role tool whitelists |

### MCP Server (`codeloop mcp`)

`codeloop mcp` runs a stdio Model Context Protocol server exposing seven CodeLoop control-surface tools: `next`, `status`, `branch-info`, `triage-list`, `gate-report`, `review`, and `deviation`. It spawns the worktree's own CLI per call, inherits `AGY_SUBAGENT` guardrails, and serves generated JSON-schema tool definitions. See [`docs/mcp-server.md`](docs/mcp-server.md) for the launch options, stdio transport, tool mapping, result/error semantics, guardrails, and the CodeDeck `AgentAdapter` contract.

### Phase Orchestration

`codeloop phase` lets an operator declare an entire milestone phase once in a tracked definition (`.codeloop/phases/<id>.json` or a `.json` path; see [`examples/phases/example.json`](examples/phases/example.json) and [`docs/phase-orchestration.md`](docs/phase-orchestration.md)) and lets codeloop own the invariant workflow, durable progress, deterministic prompt rendering, and mechanical commands:

- `codeloop phase init <definition>` validates schema, collector/base branches, milestone, umbrella/ordered issues, branch inference and duplicate ordering before writing anything; any failure exits 1 with a named error and zero writes.
- `codeloop phase status <phaseId> [--json]` is read-only and reports the phase step, ordered issues, PR/check state, release/tag verification, post-release results, stop/human-gate state and planned next action.
- `codeloop phase next <phaseId> [--json] [--dry-run]` re-reads live GitHub/git state and emits a single truthful, resumable directive (`start_issue`, `resume_issue`, `await_checks`, `merge_pr`, `sync_issue`, `release`, `merge_release`, `verify_release`, `await_tag`, `post_release`, `complete`, `blocked`, `human_gate`). For active issues it embeds the exact per-issue `codeloop next --issue <n> --json` directive through the same use-case wiring, so gates, review, approval and triage are never bypassed. `--dry-run` performs zero writes and lists suppressed writes in `wouldWrite`.
- `codeloop phase prompt <definition> [--out <path>]` renders one deterministic orchestrator prompt: phase-specific sections come from the definition and all invariant rules come from one shared template (host-driven subagent dispatch, per-issue lifecycle, PR policy, sync/closure, release, post-release hooks, stop conditions and secrets hygiene). Nothing is written unless an explicit `--out` path is supplied, and `--out` is refused on every other command; `--dry-run` writes no file.
- `codeloop phase run <phaseId> [--mode serial|swarm|hybrid] [--json] [--dry-run]` executes the phase's ordered issues through the swarm coordinator (default mode from `phase.execution.mode`) and `codeloop swarm <milestone> [--mode ...] [--json] [--dry-run]` resolves the milestone's dependency-ready issues directly. Each dispatched issue receives a distinct worktree (`.worktrees/<issue>`), task checkpoint (`.agyloop/tasks/<issue>.json`), swarm worker checkpoint (`.codeloop/swarm/<runKey>/issues/<issue>.json`), and `StageLease`. `phase.execution` configures concurrency (`maxConcurrentIssues`, `maxConcurrentSubagents`), fleet budget (`tokenBudget` / `onBudgetExhausted`), lease TTL/heartbeat, ordered `waves`, `serialGroups`, `eventsFile` (default `.codeloop/swarm.events.jsonl`) and `checkpointRoot` (default `.codeloop/swarm`). Budget exhaustion halts new dispatches and records `FLEET_BUDGET_EXCEEDED`; events use the shared schema-v1 envelope and are included in `codeloop verify`; merges/sync stay serialized in queue order via the exposed `mergeCandidate`.
- Mechanical commands (`merge`, `sync`, `release`, `merge-release`, `verify-release`, `post-release`, `record-check`, `reset`, `resume`) are idempotent, honor `--dry-run`, fail closed on ambiguity, and never move/delete published tags or use admin/force merge options.
- Phase checkpoints live in the git-ignored `.agyloop/phases/<workspaceHash12>-<phaseId>.json`, separate from per-issue checkpoints; corrupt state fails closed naming `codeloop phase reset <phaseId>`.
- Operator-owned: credentials, branch protections, auto-tag workflow, real deploy/smoke commands (declare them in `postRelease.checks`), human approvals, and resolving blocked stops. Do not put secrets in a phase definition; generated prompts, reports and checkpoints redact tokens, credentials, URL secrets and configured `redactPatterns`.

### Milestone Releases & Verification

Milestone releases use three SemVer labels: `release:major` (breaking changes, an `!` commit marker, or `BREAKING CHANGE`), `release:minor` (`feat` commits), and `release:patch` (otherwise), with precedence `major > minor > patch`. `codeloop release` and `codeloop phase release` open the SemVer-labeled PR to `main`; after merge, the main-only pinned `ajxcodes/auto-tag` workflow in `.github/workflows/ci.yml` publishes the tag and GitHub Release and updates the floating tags. Phase 7 targets `0.8.0` / `release:minor` from the `phase/7` collector.

Verification and release mechanics are documented in [`docs/phase-orchestration.md`](docs/phase-orchestration.md), [`docs/event-ledger.md`](docs/event-ledger.md), [`docs/architecture-audit-phase-7.md`](docs/architecture-audit-phase-7.md), and [`docs/mcp-server.md`](docs/mcp-server.md). `codeloop verify` re-walks the task ledgers and the configured swarm events ledger; `codeloop rebuild-state` derives the `.agyloop/` cache from the ledger.

### Cross-Repo Issue Migration

`codeloop migrate-issue` replaces the standalone Bash script `ajxcodes/projects/scripts/migrate.sh` (symlinked as `~/.local/bin/migrate-issue`). **The Bash script is deprecated once this command ships.**

```bash
# Preview the migration plan without creating, commenting on, or closing anything
codeloop migrate-issue -i 1,2 -d owner/repo --source ajxcodes/projects --dry-run

# Real run: map/filter labels, assign a destination milestone, rewrite cross-repo refs
codeloop migrate-issue -i 1,2 -d owner/repo --source ajxcodes/projects \
  --milestone "Phase 1: MVP" --add-label enhancement --map-label feature=enhancement \
  --rewrite-ref '#161=ajxcodes/projects#161'
```

The migration is resumable: a run that creates the destination issue but fails a later step is reported as `partial` and exits 1, and a re-run finishes only the missing steps. The `Migrated from <source>#<n>` marker is the idempotency key, and each copied comment carries a `<!-- migrated-comment … -->` dedupe marker.

Deliberate differences from `migrate.sh`:

1. `--source` defaults to the current repository (resolved from the git remote) instead of the hardcoded `ajxcodes/projects`; pass `--source ajxcodes/projects` for exact Bash parity.
2. The issue list is `-i` / `--issues`; the long form is renamed because `--issue` is CodeLoop's global single-issue checkpoint flag.
3. `-m`, `-s` and `-n` are **not** aliases here: `-m` is `--message`, `-s` is `--staged`, and dry run is the global `--dry-run`; use `--milestone`, `--source`, `--dry-run`.
4. Copied comments gain an attribution header and a dedupe marker (the Bash script copied bodies verbatim), so a re-run resumes instead of re-posting.

### Dual-Branch Collector PRs & Closing Keyword Semantics

`codeloop` routes phase and feature work through a two-tier branch topology (`main` $\leftarrow$ `phase/*` or `feature/*` collector $\leftarrow$ `task/<id>-<slug>` or `fix/<id>-<slug>`).

- **Delivery Requires a Merged PR**: Running `codeloop commit` without `--create-pr` pushes the branch and prints the exact `gh pr create …` command, leaving the run undelivered until that PR is opened and merged. Passing `--create-pr` (implied automatically by `--commit-after`) opens the PR directly with sanitized descriptions, milestone metadata, and `Closes #<id>`.
- **Collector-Branch `Closes #N` Behavior**: A PR that targets a collector branch (`phase/*` / `feature/*`) is not a default-branch PR. GitHub's documented **closing keyword** rule (`Closes #N`) covers the default branch only, and collector-branch merges do not consistently auto-close issues across GitHub workflows (some collector merges auto-close immediately, while others remain open). `codeloop commit` therefore states the measured base — a collector branch, not the default branch — and prints conditional guidance: if `Closes #N` does not close the issue on merge, run `codeloop sync` to close it.
- **Automatic `TRIAGE` Exit**: Once an associated PR is merged or closed on GitHub, `codeloop next` automatically transitions `TRIAGE` $\rightarrow$ `COMPLETED` and reports idle without requiring a manual `codeloop resume`.
- **Model-Proposed, Human-Approved Triage**: With `triage.requireApproval: "always"` (default) in `.codeloop/config.json`, direct `codeloop triage <action>` is refused with guidance to run `propose` then `approve`. While a proposal is pending, `next --json` returns `actionType: "human_gate"` and `status --json` exposes `pendingProposal`. `triage.requireApproval` also supports `operator-notes-only` (only operator-note evidence requires approval) and `never` (unattended `approvedBy: "config"` + `ASSUMED`); `yolo` mode behaves as `never` with `approvedBy: "yolo"` + `ASSUMED`. New evidence after a proposal makes `approve` refuse as stale until re-proposed; non-actionable notes dispose as `dismiss` with notes reason without livelocking.

### Strict `--issue` Resolution & Exit Codes

- **Strict Positive-Integer `--issue`**: `--issue <num>` accepts digits only (with an optional `#` prefix, e.g. `--issue 250` or `--issue #250`). Malformed tokens such as `--issue 999abc` fail closed with exit code `1` before reading or mutating any checkpoint. Every stateful command resolves the same authoritative task checkpoint (`.agyloop/tasks/<n>.json`), preventing cross-task or root-checkpoint bleed; use `--workspace <dir>` to target another repository root explicitly.
- **Process Exit Codes**:
  - `0` — Success.
  - `1` — Gate failure, review `CHANGES_REQUESTED`, validation refusal, or usage error.
  - `2` — Recoverable provider quota exhaustion (`HTTP 429` / `RESOURCE_EXHAUSTED`). State is safely checkpointed at `CIRCUIT_BREAKER`; run `codeloop resume` once the quota window resets.

---

## ⚡ Configuration, Model Routing & Circuit Breakers

Running `codeloop init` scaffolds `.codeloop/config.json` (and seamlessly migrates legacy `.agyloop/config.json` or `.agyloop.json` files):

```json
{
  "$schema": "https://antigravity.google/schemas/v1/agyloop.json",
  "runner": "auto",
  "opencode": {
    "model": "ollama/ornith:9b-128k"
  },
  "models": {
    "planner": "pro",
    "implementer": "inherit",
    "gate": "flash_lite",
    "reviewer": "flash"
  },
  "options": {
    "commitAfter": false,
    "gateTimeoutSeconds": 300,
    "autoApproveInYolo": true,
    "enableMcpInPlanner": true
  },
  "circuitBreakers": {
    "maxTurnsPerSubagent": 15,
    "maxGateRetries": 3,
    "maxConcurrentSubagents": 4,
    "maxWallClockDurationSeconds": 900,
    "tokenBudgetThreshold": 150000,
    "actionOnTrip": "pause_for_human"
  }
}
```

| Subagent Role | Default Model Tier | Primary Responsibility |
|---|---|---|
| **`discovery`** | `pro` / `inherit` | Empirical bug reproduction and structured Root Cause Analysis (RCA) |
| **`planner`** | `pro` / `inherit` | Read-only architectural design, Test Register authoring, and smoke protocol specs |
| **`implementer`** | `inherit` / `flash` | Scoped code changes and refactoring inside isolated `.worktrees/<id>` |
| **`gate`** | `flash_lite` | Fast build, lint, typecheck, test suite, and containerized `act` execution |
| **`reviewer`** | `flash` / `pro` | Two-tier `critique` correlation and `AC_EVIDENCE` acceptance criteria verification |
| **`triage`** | `inherit` | PR review thread & conversation comment classification and lifecycle routing |

### Per-Role Runner Routing & Failover Chains

Routing is opt-in and absent by default. Add a `routing` section to `.codeloop/config.json` to pin a concrete runner/model chain per role (`planner`, `implementer`, `ingester`, `gate`, `reviewer`, `triage`; `discovery` inherits `planner`). Hops are tried in declaration order on quota exhaustion (`429` / `RESOURCE_EXHAUSTED`) or when the token budget is exceeded; an exhausted chain still checkpoints at `CIRCUIT_BREAKER` (exit code 2). `routing.localFirst: true` resolves an unconfigured role to local Ollama (`opencode` + `ollama/ornith:9b-128k`) before a paid fallback, while explicit per-role routes win:

```json
{
  "routing": {
    "localFirst": true,
    "roles": {
      "planner": {
        "runner": "antigravity",
        "model": "pro",
        "fallback": ["opencode:cloud", "opencode:ollama/ornith:9b-128k"]
      }
    }
  }
}
```

Each handoff is recorded as an audit-only `FAILOVER` event in the event ledger. `codeloop config` prints the resolved chains when routing is configured.

### Monorepo Workspace Scoping (opt-in)

Repositories with multiple independently-developed packages can declare a `workspace` section in `.codeloop/config.json`:

```json
{
  "workspace": {
    "defaultPackage": "web",
    "packages": [
      {
        "name": "web",
        "path": "apps/web",
        "collectorBranch": "phase/7-web",
        "verification": {
          "gates": ["pnpm --filter web test"],
          "fastCheck": ["pnpm --filter web run typecheck"]
        }
      },
      {
        "name": "api",
        "path": "apps/api",
        "verification": {
          "gates": [
            "dotnet test projects/dotnet/App.csproj",
            "docker compose -f projects/compose/web.yml config"
          ]
        }
      }
    ]
  }
}
```

When the section is present, codeloop becomes package-scoped while the git root stays the repository/worktree root: checkpoints and gate evidence live under `<package>/.agyloop/`, plans under `artifacts/plans/<package>/`, and worktrees at `.worktrees/<package>/<taskId>` on package-qualified task branches (`task/<id>-<package>-<slug>`). Package verification commands are overlaid onto the effective config and are used by the quality gate when the approved plan does not declare its own Quality Gate Targets; a package's optional `collectorBranch` overrides repo-wide collector inference.

Package selection precedence is (1) the invocation directory or `--workspace <dir>` inside a declared package path (longest match), then (2) the package segment of a linked worktree under `.worktrees/<package>/<taskId>`, then (3) `workspace.defaultPackage`. No new CLI flag is introduced. `codeloop init` detects pnpm workspaces and polyglot `projects/*` layouts and scaffolds the section automatically.

**Zero-migration default:** a repository without a `workspace` section behaves exactly as before — the root `.agyloop/`, root `artifacts/plans/`, and `.worktrees/<taskId>` locations are unchanged.

---

## 📂 Persistent Workspace Layout

```text
<project-root>/
├── .codeloop/
│   ├── config.json                         # Tracked project & verification profile (from `codeloop init`)
│   └── phases/<id>.json                    # Tracked phase orchestration definitions (issue #593)
├── .agyloop/                               # Gitignored runtime checkpoints (symlinked safely in worktrees)
│   ├── state.json                          # Root workspace checkpoint
│   ├── tasks/<issue>.json                  # Isolated per-issue state machine checkpoints
│   └── phases/<hash12>-<phaseId>.json      # Phase-level checkpoints (gitignored; workspace + phase keyed)
├── .worktrees/
│   └── <issue>/                            # Isolated task branch checkout (`task/<id>-*` or `fix/<id>-*`)
└── artifacts/plans/<issue>-<slug>/         # Gitignored persistent task specifications & telemetry
    ├── [Discovery] - {Title}.md            # Empirical RCA report (bug/defect workflows)
    ├── implementation_plan.md              # Approved technical plan (frozen by SHA-256 digest)
    └── CodeLoop Summary.md                 # Cumulative stage timings, dispatch counts, and gate metrics
```

---

## 🛠️ Troubleshooting

1. **Check Antigravity Plugin Symlink**:
   Ensure `~/.gemini/config/plugins/codeloop` resolves to your `codeloop` checkout and passes verification:
   ```bash
   ls -la ~/.gemini/config/plugins/codeloop
   ./bin/verify-install.sh
   ```
2. **Stale Build Refusal (`stale-dist`)**:
   If `codeloop` refuses to run after pulling new TypeScript commits in a development checkout of `codeloop` itself, rebuild `dist/` and refresh the build stamp:
   ```bash
   npm run build
   ```
3. **Plugin Enabled State**:
   Confirm `codeloop` is enabled in `~/.gemini/antigravity-cli/config.json` (and reload your Antigravity window or OpenCode session after first install):
   ```json
   {
     "plugins": {
       "codeloop": { "enabled": true }
     }
   }
   ```

---

## 🗺️ Roadmap & Tracking

Track ongoing development in [ajxcodes/projects](https://github.com/ajxcodes/projects):
- **Parent Epic**: [#47 — CodeLoop: Multi-Subagent Development Lifecycle Orchestrator](https://github.com/ajxcodes/projects/issues/47)
- **Project Board**: [GitHub Project #9 (CodeLoop)](https://github.com/users/ajxcodes/projects/9)

---

## 📄 License

Distributed under the [MIT License](LICENSE). Copyright (c) 2026 Alvin Jorrel Pascual ([ajxcodes](https://github.com/ajxcodes)).
