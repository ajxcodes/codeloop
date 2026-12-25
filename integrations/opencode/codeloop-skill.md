---
name: codeloop
description: >-
  Multi-subagent development lifecycle orchestrator for OpenCode.
  Coordinates Context Discovery -> Planning -> Approval -> Implementation -> Quality Gates -> AI Review -> Conventional Commit.
  Trigger whenever the user types /codeloop, /codeloop plan, /codeloop implement, /codeloop yolo, or requests to run the CodeLoop development pipeline.
metadata:
  opencode/slash: "true"
---

# CodeLoop Orchestrator Skill for OpenCode

`codeloop` orchestrates autonomous pair programming across specialized, context-isolated subagents to prevent token degradation and guarantee verified, high-quality code changes in OpenCode.

## OpenCode Invocation & Commands

To advance or inspect the CodeLoop pipeline:
1. `codeloop next --json`: Inspect the current pipeline stage and get the next recommended action.
2. `codeloop plan <issue>`: Initiate discovery or architectural planning for a GitHub issue.
3. `codeloop implement`: Begin surgical code implementation inside an isolated worktree. Consumes a persisted `APPROVAL` pause and banks the wait, so `next --json` is immediately actionable.
4. `codeloop next --json`: Invoke the gate subagent, which runs automated typechecking, linting, and test suites. (The former standalone `gates` subcommand was removed - `codeloop next` is the only entry point.)
5. `codeloop review --issue <n> --verdict-file <path>`: As the orchestrator, record the dispatched AI Reviewer Subagent's verdict (`REVIEW_STATUS: APPROVED | CHANGES_REQUESTED`) into the checkpoint. The reviewer is read-only and only emits the block; write its verdict block to a file and pass it with `--verdict-file` (or pipe it with `--verdict-stdin`). Pass `--critique-report <path|->` when a critique JSON report already exists, so the verdict is cross-checked without running the critique CLI again. `codeloop review` refuses to run inside a dispatched subagent session. `codeloop review --issue <n>` with no verdict runs the critique-based AI review instead.
6. `codeloop commit`: Draft and execute conventional commits with interactive approval. Add `--create-pr` to have the tool open the PR itself (base = the collector branch, with the sanitized body, `Closes #<id>` and the milestone). Without it the branch is pushed but the run is **not delivered**; the tool prints the single `gh pr create …` command, and delivery completes only when that PR is **merged**. `--commit-after` (including `yolo --commit-after`) implies `--create-pr`. A PR that targets a collector branch (`phase/*` / `feature/*`) is not a default-branch PR. GitHub's documented **closing keyword** rule covers the default branch only, but delivery here has not been consistent (some collector-branch merges auto-close the issue, some do not; a pre-merge `closingIssuesReferences` read is `0` either way). `commit` therefore states the measured base — a collector branch, not the default branch — and, if `Closes #<id>` does not close the issue on merge, names `codeloop sync`. The advice is printed only when a PR exists.
7. `codeloop yolo <issue>`: Run the end-to-end autonomous lifecycle pipeline.
8. `codeloop resume`: Clear a persisted gate pause with no forward command (e.g. `CIRCUIT_BREAKER`) and checkpoint the wait time. The command that answers a gate clears its own pause: `implement` → `APPROVAL`, `commit` → `COMMIT`, `next` → terminal `TRIAGE`.

## Recording a dispatched verdict

The Reviewer subagent runs read-only and only emits the verdict block. The orchestrator files it — a dispatched subagent session is refused by `codeloop review`, so the write belongs to the root session:

1. The reviewer emits the block as the **last** thing in its response:
   ```
   REVIEW_STATUS: APPROVED | CHANGES_REQUESTED
   REVIEW_SUMMARY: <summary>
   UNFULFILLED_AC:
   - <criterion> (or "None")
   REMEDIATION_GUIDANCE:
   - <action> (or "None")
   AC_EVIDENCE:
   - AC1: met — `src/domain/plan-deviation.ts`
   - AC6: unverifiable — `artifacts/plans/425-task-plan/implementation_plan.md`
   ```
   The `AC_EVIDENCE:` block is mandatory for an `APPROVED` verdict: a `path:line` / `path:start-end` citation is accepted (the suffix is ignored when the path is matched), and `codeloop review` refuses an `APPROVED` verdict that omits the block or whose block parses to no entries.
2. As the orchestrator, write that block to a file and run `codeloop review --issue <n> --verdict-file <path>` (or pipe it into `codeloop review --issue <n> --verdict-stdin`).
3. `codeloop next --json` then reports the **actual** verdict at the COMMIT gate — `Review passed.` for `APPROVED`, and the pipeline reverts to `IMPLEMENT` (exit code `1`) for `CHANGES_REQUESTED`.

When the orchestrator already holds a critique JSON report — a previous `critique --json` run, or a deduped CI artifact — pass it with `codeloop review --issue <n> --verdict-file <path> --critique-report <path|->` instead of letting `review` execute the critique CLI again. That cross-checks the verdict against the already-produced report (hermetic Tier 1: no critique subprocess). Use `-` to read the report from stdin.

Tier 1 runs **in the reviewed worktree** with `--commit <base>` — `git diff <base>`, so the uncommitted change under review is included (`--base` is `git diff <base>...HEAD` and is not used: it is empty at REVIEW time because HEAD IS the base until the commit gate) — and publishes `<report>.provenance.json` beside the report. `codeloop review` records `critiqueVerified: true` only when that sidecar names this review's base and HEAD; an absent or mismatched sidecar is recorded `critiqueVerified: false` and the mismatch is named on stderr.

**What counts as blocking locally.** `codeloop review` counts only `critical`/`error` findings that **request a change**: a finding that asserts no defect (e.g. "correctly pins …") is not counted as blocking and is named on stderr; ambiguous bodies still block.

**Refuting a factually wrong finding.** A critique finding can be **factually wrong** — a change request the operator has verified is false (e.g. "`actions/checkout@v7` does not exist" when the tag exists). For that case only, `codeloop review` accepts `--refute '<path>:<line>[#<severity>]=<reason>'` (repeatable; a **reason is mandatory** and a refutation without one is refused). A refutation suppresses only that finding's Tier 1 escalation: the reviewer's verdict, the recorded source and every count stay as filed, only a filed `APPROVED` verdict can be refuted, and every refuted finding is named on stderr and recorded under `reviewRefutations` in the checkpoint. It is not a way to ignore findings you disagree with — only ones you have checked and found false.

A verdict block that cannot be parsed is a hard failure: the review is recorded or the run fails — a `CHANGES_REQUESTED` is never silently downgraded to a skip.

## Triaging PR Review Comments

When `codeloop next --json` reports the pipeline is at the **TRIAGE** gate, dispatch the triage subagent (its prompt names the propose command). In standard mode (`triage.requireApproval: "always"`, the default), the triage subagent **proposes** and a human approves:

```
codeloop triage propose --action <action> --notes "<reason>" --issue <id>
```

Then `codeloop next --json` returns `actionType: "human_gate"` (`actionable: false`, no `invocationPayload`) and `status --json` exposes `pendingProposal`. After presenting the proposal to the human operator, root runs `codeloop triage approve` (applies once as `approvedBy: "human"` and clears it; a second approve refuses; new PR comments or new `--feedback` notes make it stale — re-run `propose`). Root never runs arbitrary direct routing `<action>` or `propose` in gated mode: root may run bare `codeloop triage` (read-only list), relay operator notes with `codeloop triage --feedback "<text>"`, and run `codeloop triage approve` on human confirmation. `AGY_SUBAGENT=1` may run list and `propose`, never `approve` or `--feedback`.

Valid actions (all five, each with its side effect):

- `implement` — routes to `IMPLEMENT` with the review comments as context.
- `plan` — routes to `PLAN` for structural plan revision.
- `discovery` — routes to `DISCOVERY` for investigative root-cause analysis.
- `completed` — records a disposition and posts nothing to the PR (the non-destructive exit).
- `dismiss` — records a disposition and replies to/resolves the PR threads using `-m "<notes>"` (writes to GitHub; without `-m` nothing is posted and PR dismissal is refused; operator-note-only dismiss requires a non-empty `--notes` reason and posts nothing to GitHub). A PR-only dismissal that handles zero items records nothing and stays at `TRIAGE`; the non-destructive exit is `completed`. A thread is skipped only when the tool's own dismissal marker is present — a merely resolved thread is replied to, never skipped.

Non-actionable operator notes (`note:` evidence) are judged by the triage model and disposed via `dismiss` with a `--notes` reason (or `completed`), recording the covered note keys so the gate never re-opens for them. `triage --feedback` is accepted only at `COMPLETED`, `AWAIT_CI` or `TRIAGE` with an OPEN PR, opens `TRIAGE` from `COMPLETED`, dedups identical normalized text (`note:<sha256>`), refuses with a plan-deviation pointer at other stages, and never creates a task or checkpoint. Policy `triage.requireApproval` in `.codeloop/config.json` is `always` (default) | `operator-notes-only` | `never`; `yolo` mode behaves as `never`. Under non-gated policy (`yolo`, `never`, or non-note evidence under `operator-notes-only`), direct `codeloop triage <action> --issue <id>` is valid and atomically proposes, approves and applies, recording `approvedBy` (`yolo`/`config`) plus an `ASSUMED` note.

A direct routing or propose action requires the checkpoint to be at the **TRIAGE** gate: run `codeloop next --json` first. List mode (`codeloop triage` with no action) is read-only and never mutates state.

**The gate also ends when the pull request is merged or closed**: `codeloop next` then records `COMPLETED` and reports idle — no `codeloop resume` and no disposition are needed. Only an OPEN PR's feedback is actionable; the check is the same one that routes *into* the gate. Fail closed: if GitHub cannot be read, the gate stays.

## Recovering From a Gate Pause

`codeloop next --json` returns `actionable: false` plus a `pause` object (`{ gate, pausedAt, resumeCommand, message }`) when the pipeline is halted. `actionable` means "a subagent may be dispatched right now": it is `true` only for a `subagent` directive with no persisted pause. It is `false` for every human gate (COMMIT included), for a persisted pause, for `COMPLETED` and `INITIALIZED`, and for every stage whose completion condition is already met — those report `actionType: "advance"` with no `invocationPayload` and name the command to run instead. A human gate's `resumeCommand` is `null` — there is nothing to resume; run the command its message names. The most common persisted cause is a provider quota rejection (HTTP 429 / `RESOURCE_EXHAUSTED`, exit code `2`), which is checkpointed — nothing is lost.

Resolve the blocking condition, then run the command that ANSWERS the gate — `codeloop implement` for `APPROVAL`, `codeloop commit` for `COMMIT`, `codeloop next` for a terminal `TRIAGE` — or `codeloop resume` (accepts `--json` and `--dry-run`) for a pause with no forward command, **before** calling `codeloop next --json` again. `next` never clears a pause other than the terminal TRIAGE exit above; `resume` is the way out of a pause that no forward command answers (e.g. `CIRCUIT_BREAKER`), so never loop on `next` to clear it.

## Phase Orchestration

For multi-issue phases, `codeloop phase` drives the invariant workflow above the per-issue lifecycle:

- `codeloop phase init <definition>` validates the tracked definition (`.codeloop/phases/<id>.json` or a `.json` path; see `examples/phases/example.json`), collector/base/milestone/ordered issues and branch inference before creating the collector branch and phase checkpoint. Validation failures exit 1 with named errors and zero writes.
- `codeloop phase status <phaseId> --json` is read-only and reports step, issues, PR/checks, release/tag, post-release results and stops.
- `codeloop phase next <phaseId> --json` (with `--dry-run` for zero writes) re-reads live state and returns the next directive. When an issue is active it embeds the exact per-issue `codeloop next --issue <n> --json` directive; the root still dispatches the stage subagents named there and never edits source or bypasses APPROVAL, QUALITY_GATE, REVIEW, COMMIT or TRIAGE.
- `codeloop phase prompt <definition>` renders one deterministic orchestrator prompt from the phase definition plus a shared invariant template; it prints to stdout unless explicit `--out <path>` is given (`--out` is refused elsewhere and writes nothing with `--dry-run`).
- `codeloop phase merge|sync|release|merge-release|verify-release|post-release|record-check|reset|resume` are idempotent mechanical commands with `--dry-run` support; stop conditions fail closed and persist named stops that `codeloop phase resume` clears.

Operator-owned steps remain: credentials/auth, branch protections, the auto-tag workflow, real deploy/smoke commands in `postRelease.checks`, human approvals, and resolving blocked stops. Never store secrets in a definition; generated prompts, checkpoints, comments and reports redact secrets and configured `redactPatterns`.

## Model Configuration
OpenCode subagent invocations run with `--model <model>`, defaulting to `ollama/ornith:9b-128k` (or overridden via `OPENCODE_MODEL` environment variable or `--model` CLI argument).
