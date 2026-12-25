---
name: codeloop
description: >-
  Multi-subagent development lifecycle orchestrator for Google Antigravity.
  Coordinates Context Discovery -> Planning -> Approval -> Implementation -> Quality Gates -> AI Review -> Conventional Commit.
  Trigger whenever the user types /codeloop, /codeloop plan, /codeloop implement, /codeloop yolo, or requests to run the disciplined CodeLoop development pipeline.
---

# CodeLoop Orchestrator Skill

`codeloop` orchestrates autonomous pair programming across specialized, context-isolated subagents to prevent token degradation and guarantee verified, high-quality code changes.

**Reference docs:** [Lifecycle stages](references/lifecycle-stages.md) · [CLI reference](references/cli-reference.md) · [Invocation payloads](references/invocation-payloads.md)

> [!IMPORTANT]
> ### Mandatory Subagent Execution Contract (Zero Direct Root Mutation)
> The root agent orchestrating `/codeloop` is **STRICTLY PROHIBITED** from:
> 1. Directly editing source code files in the primary repository or worktree (`write_to_file`, `replace_file_content` on project files).
> 2. Directly running quality gate, build, or test commands (`npm test`, `npm run build`, `vitest`, `pytest`, etc.) in the root conversation context.
> 3. Directly committing or pushing from the root working tree.
> 4. Manually forcing stage transitions (e.g. `codeloop transition COMMIT` or `COMPLETED`) that bypass the `QUALITY_GATE` or `REVIEW` stages. Forced transitions that skip these stages are forbidden.
>
> The root agent's ONLY permitted operational actions are:
> 1. Running `codeloop` CLI commands (`codeloop transition ...`, `codeloop next [--json]`, `codeloop resume`, `codeloop branch-info`, `codeloop implement`, `codeloop commit`).
> 2. Querying pipeline next steps via `codeloop next --json` to retrieve pre-configured `invoke_subagent` payloads.
> 3. Spawning context-isolated subagents via `invoke_subagent`.
> 4. Communicating with subagents via `send_message`.
> 5. Presenting plans, status, and approval gates to the user.
> 6. In automated contexts the orchestrator MUST use `codeloop commit -y` or `codeloop commit -y -m "<msg>"` after user confirmation; interactive mode aborts in non-TTY environments.
> 7. Triage root boundary: the root may run bare `codeloop triage` (read-only list mode), relay operator input with `codeloop triage --feedback "<text>"`, and run `codeloop triage approve` only after presenting the pending proposal and obtaining the human operator's approval. The root must NEVER run arbitrary routing `codeloop triage <action>` or `codeloop triage propose` on the operator's behalf in approval-gated modes — proposing belongs to the triage subagent.
>
> ### Worker Subagent Contract (Anti-Inception Guardrails)
> Subagents spawned by CodeLoop are leaf workers and are STRICTLY PROHIBITED from acting as the orchestrator. Subagents must NEVER call `invoke_subagent`, `define_subagent`, or spawn duplicate subagents. Subagents must execute their designated task directly using only their permitted tools and report results back to the caller.

---

## Dual-Branch Architecture & Worktree Guardrails

```
main (stable production)
  └── phase/1-collector (collector branch: auto-created & pushed best-effort)
        └── task/41-subagent-contracts (isolated in .worktrees/41)
```

1. **Dual-Branching Lifecycle**: collector branch (`phase/*` or `feature/*`) discovered via issue labels (`phase:1`) or title regex; task branch (`task/<id>-<slug>` or `fix/<id>-<slug>`) is branched from the collector; PR target defaults to the collector branch.
2. **Collector caveat**: a PR that targets a collector branch (`phase/*` / `feature/*`) is not a default-branch PR. GitHub's documented **closing keyword** rule covers the default branch only, but delivery here has not been consistent (some collector-branch merges auto-close the issue, some do not; a pre-merge `closingIssuesReferences` read is `0` either way). `commit` therefore states the measured base — a collector branch, not the default branch — and, if `Closes #<id>` does not close the issue on merge, names `codeloop sync`. The advice is printed only when a PR exists.
3. **Worktree Isolation Guardrails**: `transition IMPLEMENT` and `start-implementation` strictly mandate worktree isolation and auto-provision `.worktrees/<task-id>` on the task branch; a transition to `IMPLEMENT` without an active worktree errors with `WorktreeCreationError` unless explicitly bypassed with `--no-worktree`. `.worktrees/` and `.agyloop/` are kept in `.gitignore`; the root working directory stays clean on its original branch.
4. **Automated Teardown**: `codeloop commit` prompts to clean up the worktree (or cleans automatically in `-y`/`yolo` mode); `--keep-worktree` preserves it for inspection.

---

## Lifecycle Contract

`DISCOVERY` (conditional) <-> `INTERVIEW` (features/chores) <-> `PLAN` <-> `APPROVAL` <-> `IMPLEMENT` <-> `QUALITY_GATE` <-> Two-Tier `REVIEW` <-> `COMMIT` -> `COMPLETED`. Open PR feedback enters the `TRIAGE` gate, which routes to `IMPLEMENT`, `PLAN`, `DISCOVERY` or `COMPLETED`.

- **DISCOVERY**: bugs run Root Cause Analysis (`[Discovery] - {Title}.md`); features/chores go to `INTERVIEW`; ambiguous tasks are clarified first. Pre-flight halts on `CLOSED` issues or `MERGED` PRs, resumes on an `OPEN` branch/PR, and enters `TRIAGE` when an open PR carries review feedback. Private tracking URLs are stripped from public commits and PR markdown.
- **INTERVIEW**: features/chores answer spec questions before `PLAN` via `codeloop interview --issue <n> --answers-file <path>`/`--answers-stdin`; `--skip-interview` bypasses it and `yolo` writes `## ASSUMPTIONS` in `spec.md`. Bugs keep `DISCOVERY -> PLAN`; `--skip-discovery` does not skip `INTERVIEW`. The plan records `- **Spec Hash:** <hash>` and review checks each `SCn` criterion.
- **TRIAGE**: bare `codeloop triage` lists comments read-only. In standard (approval-gated) mode the triage subagent runs `codeloop triage propose --action <action> --notes "<reason>"` (requires `TRIAGE`; `dismiss` requires non-empty `--notes`/`-m`) and the root runs `codeloop triage approve` only after human confirmation. Non-gated direct routing (`yolo`, `triage.requireApproval: "never"`, or non-note evidence under `operator-notes-only`) accepts actions `implement`, `plan`, `discovery`, `completed`, `dismiss`: `completed` records a disposition and posts nothing to the PR (the non-destructive exit); `dismiss` writes to GitHub and requires `-m "<notes>"`, replying to and resolving only the triaged unresolved threads, skipping an inline thread **only** when the tool's **dismissal marker** is present (a merely resolved thread is **not** skipped), and skipping already-referenced conversation comments. A partial or failed dismissal records only what it answered and reports `DISMISS (PARTIAL)`.
- **TRIAGE exit**: the gate also ends when the pull request is merged or closed: `codeloop next` then records `COMPLETED` and reports idle — no `codeloop resume` and no disposition are needed. Fail closed: if GitHub cannot be read, the gate stays.
- **PLAN / APPROVAL**: the read-only planner writes the one canonical `artifacts/plans/<issue>-<slug>/` (`implementation_plan.md`, the RCA report for defects, `CodeLoop Summary.md`); `codeloop transition APPROVAL` pauses for human sign-off; redirections loop `APPROVAL <-> PLAN`; `yolo` skips the gate.
- **IMPLEMENT**: the implementer edits strictly inside `.worktrees/<task-id>` and signals `IMPLEMENTATION_DONE`; root `run_command` stays read-only.
- CLEAN_ROOM: `--clean-room-allow`/`--clean-room-forbid`; `CLEAN_ROOM_VIOLATION` -> CHANGES_REQUESTED
- **QUALITY_GATE**: the gate subagent runs the approved plan's Quality Gate Targets in the task worktree against the uncommitted change. **Filing gate evidence**: the gate subagent only EMITS the `GATE_REPORT_JSON:` block as the last thing in its response — it never runs `codeloop`; the orchestrator files it with `codeloop gate-report --issue <n> --report-file <path>` (or `--report-stdin`). **The gate exits with evidence or it does not exit at all**: `codeloop transition REVIEW` refuses when no same-round `GATE_REPORT_JSON` block is filed. **Gate command contract**: every target must pass on the dirty tree before the commit gate; a committed-tree assertion (`git diff --exit-code`, `git diff --quiet`) is rejected at plan approval, listing forms (`git diff`, `git diff --stat`, `git status --porcelain`) are allowed, and an entry the parser cannot execute is refused at approval. Declaring targets replaces the act container gate; `.github/workflows/**` changes compose a workflow linter (`act -j <job>` then `actionlint`) and fail closed when neither resolves. Keep committed-tree invariants in CI or a `bash scripts/<name>.sh` target that snapshots the pre-state.
- **REVIEW**: Tier 1 critique runs from the reviewed worktree with `--commit <base>` and publishes `<report>.provenance.json` naming the base ref and HEAD it read; `codeloop review` records `critiqueVerified: true` only when the sidecar names this review's base and HEAD. Tier 2 reviewer emits `REVIEW_STATUS: APPROVED | CHANGES_REQUESTED`; the orchestrator files it with `codeloop review --issue <n> --verdict-file <path>` (or `--verdict-stdin` / `--review-output`), passing `--critique-report <path>` to reuse a report (hermetic, no critique subprocess). `APPROVED` advances to COMMIT; `CHANGES_REQUESTED` reverts to IMPLEMENT. Only `critical`/`error` findings that request a change block; a finding that asserts no defect is not counted as blocking and is named on stderr; ambiguous bodies still block.

- **Refuting a factually wrong finding**: `codeloop review` accepts `--refute '<path>:<line>[#<severity>]=<reason>'` (repeatable; a **reason is mandatory** and a refutation without one is refused). A refutation suppresses only that finding's Tier 1 escalation: the reviewer's verdict, the recorded source and every count stay as filed, only a filed `APPROVED` verdict can be refuted, and every refuted finding is named on stderr and recorded under `reviewRefutations`. It applies only to findings you have checked and found false (verified false).
- **COMMIT**: `codeloop commit` drafts a Conventional Commit referencing `#<id>`, sanitizes private tracker URLs, and pauses for human sign-off. `--create-pr` opens the PR with the sanitized body, `Closes #<id>` and the milestone; without it the branch is pushed but the run is **NOT delivered** until the printed `gh pr create …` command runs and the PR is merged. `--commit-after` (including `yolo --commit-after`) implies `--create-pr`. Rejection loops route `COMMIT -> IMPLEMENT` (code) or `COMMIT -> PLAN` (design).
- **Ephemeral subagents**: every planner, implementer, gate and reviewer invocation is a single-turn disposable micro-agent; hand off only relevant context and `selfCorrectionPayload`; correction cycles spawn fresh contexts.

---

## CLI Command Reference & Cheatsheet

> [!CAUTION]
> **Anti-Hallucination Directive**: never guess subcommands or run `codeloop --help` during automated workflows. The old `start` command does **NOT** exist. Use `codeloop [issue]` or `codeloop plan --issue <id>`.

| Command / Invocation | Description & Primary Use Case | Key Flags & Arguments |
| :--- | :--- | :--- |
| `codeloop [issue]` | Standard lifecycle orchestrator: Discovery -> Plan -> [Approval] -> Implement -> Gates -> Review -> [Commit]. | `[issue]`, `--yolo`, `--commit-after`, `--no-worktree`, `--clean-room`, `--dry-run` (`--json` refused) |
| `codeloop plan [--issue <id>]` | Plan-only mode; scaffolds/reuses `artifacts/plans/<issue>-<slug>/` and leaves the checkpoint at INTERVIEW for features/chores (or INGEST when configured ingest is active; `--skip-interview` lands at PLAN). | `--issue <id>`, `--title <text>`, `--type <discovery\|implementation\|auto>`, `--plan-path <file>`, `--plan-dir <dir>`, `--skip-interview`, `--no-ingest`, `--clean-room`, `--dry-run` |
| `codeloop implement [--issue <id>]` | Resumes implementation from an approved plan inside the isolated worktree; consumes an `APPROVAL` pause and syncs the collector branch best-effort (`--no-sync` skips it). | `--issue <id>`, `--plan-path <file>`, `--plan-dir <dir>`, `--no-worktree`, `--no-sync`, `--base-branch <branch>`, `--clean-room`, `--dry-run` |
| `codeloop triage` | Read-only list mode (bare `codeloop triage`): lists current PR review comments without changing state. | `--issue <id>`, `--json` |
| `codeloop triage propose` | Writes a pending `triageProposal` at TRIAGE without transitioning; `--action` required, `dismiss` requires `--notes`/`-m`. | `--action <action>`, `--notes "<reason>"`, `-m "<notes>"`, `--issue <id>`, `--json`, `--dry-run` |
| `codeloop triage approve` | Root/human-only: applies the pending proposal once as `approvedBy: "human"` and clears it. | `--issue <id>`, `--json`, `--dry-run` |
| `codeloop triage --feedback <text>` | Operator-only free-text note evidence (`note:` dedup) at `COMPLETED` (opens TRIAGE), `AWAIT_CI` or `TRIAGE` with an OPEN PR. | `--feedback "<text>"`, `--issue <id>`, `--json`, `--dry-run` |
| `codeloop commit` | Drafts a Conventional Commit and prompts for approval (or `-y`). `--create-pr` opens the PR with the sanitized body, `Closes #<id>` and the milestone; `--commit-after` implies `--create-pr`. Collector caveat above applies. | `-y` / `--yes`, `-m` / `--message "<msg>"`, `-s` / `--staged`, `--keep-worktree`, `--create-pr`, `--dry-run` (`--json` refused) |
| `codeloop yolo [--issue <id>]` | Unattended fast-path; auto-approves plan gate and chains gates/review. Re-running while parked at `DISCOVERY` holds the park until the report is populated; `INGEST` parks until sources are terminal; `INTERVIEW` writes an `## ASSUMPTIONS` spec and advances to PLAN. | `--issue <id>`, `--plan-path <file>`, `--plan-dir <dir>`, `--commit-after`, `--no-worktree`, `--skip-discovery`, `--skip-interview`, `--no-ingest`, `--clean-room`, `--dry-run` |
| `codeloop interview` | Records INTERVIEW answers into `spec.md` and advances to `PLAN`; `--skip-interview` bypasses the gate. | `--issue <id>`, `--answers-file <path\|->`, `--answers-stdin`, `--skip-interview`, `--json`, `--dry-run` |
| `codeloop ingest` | Files a per-source inbound INGEST result into `artifacts/plans/` and the task checkpoint, or lists reconciled source statuses (read-only); legal only at `INGEST`. `mcp` operators are read-only; `cli` operators run read-only commands via `CommandExecutorPort`. | `--ingest-source <name>`, `--ingest-status <COMPLETED\|FAILED\|SKIPPED>`, `--digest-file <path\|->`, `--reason <text>`, `--usage-file <path\|->`, `--issue <id>`, `--title <text>`, `--json`, `--dry-run` |
| `codeloop next [--json]` | Inspects current state and outputs the next action or machine-readable `invoke_subagent` payload. Reports a gate pause without clearing it, **except** the documented TRIAGE exit: a `MERGED`/`CLOSED` pull request records `COMPLETED` and consumes the TRIAGE pause. Read-only by default: plain `next` never advances or resets a checkpoint **except** that same TRIAGE exit. `--json` carries `actionType` (`subagent`, `human_gate`, `completed`, `preflight`, `advance`), `actionable`, and `pause`. | `--json`, `--issue <id>`, `--restart` (COMPLETED only: reset and re-open — at TRIAGE when the PR carries undispositioned review feedback, otherwise at DISCOVERY), `--dry-run` (reads and declares suppressed writes in `wouldWrite`) |
| `codeloop resume` | Clears a persisted gate pause that has **no forward command** (e.g. `CIRCUIT_BREAKER`) and checkpoints the wait time. | `--json`, `--dry-run` |
| `codeloop branch-info [--json]` | Displays base collector branch, active task branch, worktree directory, and PR target. | `--json` |
| `codeloop sync` | Fast-forwards the collector branch and closes issues whose PRs merged into it; scans every merged PR and fails closed at the 1000-PR ceiling. | `--dry-run` (no fetch, pull, or issue close) |
| `codeloop phase <subcommand>` | First-class phase orchestration: `init`, `status`, `next`, `prompt`, `merge`, `sync`, `release`, `merge-release`, `verify-release`, `post-release`, `record-check`, `reset`, `resume`. `phase next --json` is the root-orchestrator directive loop and never bypasses gates/review/triage. `phase prompt` renders a deterministic prompt (write only with `--out <path>`). Operator-owned steps: credentials, branch protections, auto-tag workflow, real deploy/smoke hooks, human approvals, and resolving blocked stops. | `--json` (only `phase status` / `phase next`), `--dry-run` (all mutating phase subcommands), `--out <path>` (only `phase prompt`, refused elsewhere) |
| `codeloop review` | Records the Reviewer verdict (`APPROVED` advances to COMMIT; `CHANGES_REQUESTED` reverts to IMPLEMENT). `--critique-report` re-checks against an already-produced critique JSON report (hermetic, no critique subprocess; certified only when `<report>.provenance.json` names this review's base and HEAD). Only findings that request a change block; `--refute` releases one you have verified is false. | `--issue <id>`, `--verdict-file <path>`, `--review-output "<block>"`, `--verdict-stdin`, `--critique-report <path\|->`, `--refute <path>:<line>[#<severity>]=<reason>` (repeatable; reason mandatory), `--json`, `--dry-run` |
| `codeloop gate-report` | Files the Quality Gate subagent's `GATE_REPORT_JSON:` evidence block; `transition REVIEW` ingests it. Refused to dispatched subagents. | `--issue <id>`, `--report-file <path\|->`, `--report-stdin`, `--json`, `--dry-run` |
| `codeloop deviation` | Files a `PLAN_DEVIATION:` block, acknowledges one with a mandatory reason, or lists recorded deviations. `transition REVIEW` and `commit` refuse while unacknowledged. Refused to dispatched subagents. | `--issue <id>`, `--deviation-file <path\|->`, `--deviation-stdin`, `--ack <id> --reason "<text>"`, `--json`, `--dry-run` |
| `codeloop status [--json]` | Displays current pipeline stage, execution mode, active issue, worktree list, and transition history. | `--json` (single JSON document) |
| `codeloop worktree <subcommand>` | Manages isolated git worktrees. Valid subcommands: `list`, `clean`, `prune`, `remove <id>`, `rm <id>`. | `list`, `clean`, `prune`, `remove <task-id>`, `rm <task-id>`, `--all`, `--subagents`, `--dry-run` (clean/prune/remove; `list` refuses it) |
| `codeloop critique <subcommand>` | Manages Critique CLI integration and version status. Valid subcommands: `status`, `install`, `update`. | `status`, `install`, `update`, `--force`, `--json` (status only), `--dry-run` (install/update) |
| `codeloop triage <action>` | Direct routing only under non-gated policy (`yolo`, `triage.requireApproval: "never"`, or non-note evidence under `operator-notes-only`); under `always` (default) it refuses with guidance to use `propose` then `approve`. Valid actions: `implement`, `plan`, `discovery`, `completed`, `dismiss`. `completed` posts nothing to the PR (non-destructive exit); `dismiss` replies to/resolves PR threads (writes to GitHub) and requires `-m "<notes>"`. | `implement`, `plan`, `discovery`, `completed`, `dismiss`, `--issue <id>`, `-m "<notes>"`, `--json`, `--dry-run` |
| `codeloop release [phaseBranch]` | Creates a Milestone Release PR from phase collector to main with automated SemVer labeling and changelog. | `[phaseBranch]`, `--base-branch <branch>`, `--dry-run`, `--refresh` |
| `codeloop reset` | Resets the `.agyloop/state.json` checkpoint (or a task checkpoint with `--issue`); appends a `RESET` event instead of deleting history. | `--issue <id>`, `--all`, `--dry-run` (`--json` refused) |
| `codeloop verify [--issue <id>]` | Re-walks the append-only hash-chained event ledger and exits non-zero naming the first bad `seq`. Read-only. | `--issue <id>` (`--json` and `--dry-run` refused) |
| `codeloop rebuild-state [--issue <id>]` | Derives the checkpoint cache from the event ledger and prints the rebuilt stage and `pausedAtGate`. | `--issue <id>`, `--dry-run` (`--json` refused) |
| `codeloop transition <TARGET_STAGE>` | Moves the state machine to the TARGET stage (the stage you want to enter). Sequence: DISCOVERY -> PLAN -> APPROVAL -> IMPLEMENT -> QUALITY_GATE -> REVIEW -> COMMIT -> COMPLETED. Calling `transition X` while already in stage `X` throws `InvalidTransitionError`. | `<TARGET_STAGE>` (e.g. `PLAN`, `IMPLEMENT`, `QUALITY_GATE`, `REVIEW`, `COMMIT`) |
| `codeloop abort` / `bin/codeloop abort` | Emergency stop: terminates active subagents, clears git index locks, quarantines uncommitted changes, shuts down test sandboxes. | `-f` / `--force`, `--quarantine`, `--no-quarantine`, `--reason "<text>"`, `--dry-run`, `--signal-abort`, `--no-signal-abort` |
| `codeloop migrate-issue` | Cross-repo issue migration replacing `migrate.sh`: copies title, body (`Migrated from <source>#<n>` marker), comments with dedupe markers, labels and milestone; idempotent and resumable. `--source` defaults to the current repository. | `-i` / `--issues <n[,n]>`, `-d` / `--dest <owner/repo>`, `--source <owner/repo>`, `--milestone <title>`, `--add-label <label>`, `--map-label FROM=TO`, `--rewrite-ref OLD=NEW`, `--no-comments`, `--keep-source`, `--plans-dir <dir>`, `--create-plan-dir`, `--dry-run` (`--json` refused) |

### Stale-Build Refusal

`dist/` is git-ignored, so `git pull` refreshes `src/` but not the compiled CLI. `npm run build` writes `dist/build-stamp.json` (a SHA-256 of every TypeScript file under `src/`); when missing, the launcher compares mtimes against `dist/presentation/cli.js`.

When the build is stale, every git/gh-writing command refuses with exit 1, naming `npm run build`, before `dist/` is loaded:

- the release path: `codeloop sync` (including `sync --dry-run`), `codeloop release`, and `codeloop commit`;
- **any** invocation carrying `--commit-after` (e.g. `codeloop yolo <issue> --commit-after`), because the flag implies `--create-pr`;
- the other git/gh-writing families: `codeloop abort`, `codeloop triage <action>` for every routing action (`implement`, `plan`, `discovery`, `completed`, `dismiss` — `codeloop triage dismiss` replies to and resolves PR threads), plus `codeloop triage propose`, `codeloop triage approve`, `codeloop triage --feedback`, `codeloop worktree clean`, `codeloop worktree prune`, `codeloop worktree remove <id>` / `codeloop worktree rm <id>`, and `codeloop migrate-issue`.

Read-only commands (`codeloop next`, `codeloop status`, bare `codeloop triage`, `codeloop triage --help`, `codeloop worktree list`), `--help`/`--version`, and `codeloop yolo <issue>` **without** `--commit-after` keep the warning and run normally.

A **missing build** is its own state: when `dist/presentation/cli.js is missing`, every non-help invocation refuses with the same `npm run build` diagnostic, and `--help` / `--version` print a static usage block and exit 0.

`codeloop sync` re-checks freshness after its fast-forward: a `sync` whose `pull` advances `src/` past `dist/` refuses as stale before scanning or writing, naming `npm run build`. `codeloop implement` runs its best-effort collector sync after the checkpoint and plan guards and accepts `implement --no-sync` to skip the history walk. An npm-installed copy has no `.git` but its stamp matches, so it is never refused; a tarball with a stale `dist/` is refused like any checkout.

### Gate Pause Recovery (summary)

`codeloop next` **reports** a pause; the command that answers the gate clears it (`codeloop implement` for APPROVAL, `codeloop commit` for COMMIT, `codeloop next` for a terminal TRIAGE gate). `codeloop resume` is only for a pause with no forward command (e.g. `CIRCUIT_BREAKER`). Read `actionable`, `actionType` and `pause` from `codeloop next --json`; a non-null `pause` means the payload is not a directive to execute. See [CLI reference](references/cli-reference.md) for the full recovery protocol, phase orchestration, cross-repo migration differences, and ledger/verify/rebuild-state detail.
