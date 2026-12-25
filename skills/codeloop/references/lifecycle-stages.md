# CodeLoop Lifecycle Stages — Reference

This reference expands the per-stage contract summarised in
[`SKILL.md`](../SKILL.md). The contract and guardrails in `SKILL.md` remain
authoritative.

## 1. Conditional Discovery & Pre-Flight (`DISCOVERY`)

- **Bug / Defect Tasks**: run deep Root Cause Analysis (RCA) and generate
  `[Discovery] - {Title}.md` detailing symptoms, failure mode and reproduction.
- **Feature / Chore Tasks**: bypass RCA and transition directly to `PLAN`.
- **Ambiguous Tasks**: the orchestrator clarifies context with the user first.

Smart pre-flight invariants:

- Issue `CLOSED` on GitHub -> cleanly halts (`Task #<id> is already closed.`).
- Associated PR already `MERGED` into base -> cleanly halts.
- Associated branch or PR already `OPEN` -> enters **Resume Mode** without
  creating duplicate branches.
- **Interactive PR Review Triage Gate**: in Resume Mode on an open PR with
  review comments or `CHANGES_REQUESTED`, the pipeline halts at `TRIAGE`
  instead of jumping straight to `IMPLEMENT`. Categorised comments
  (`[error]`, `[suggestion]`, `[question]`) can route to `IMPLEMENT` (code
  fixes), `PLAN` (architectural rework), `DISCOVERY` (root-cause
  investigation) or `COMPLETED` (dismiss or defer).
- **Dynamic Base Branch Inference**: discovers the collector branch
  (`phase/*` or `feature/*`), auto-creates it from `main` if missing and pushes
  it best-effort. Task branch `task/<id>-<slug>` (or `fix/<id>-<slug>` for bugs)
  roots on the collector branch.
- **Private vs. Public Sanitization**: strips private tracking URLs (e.g.
  `ajxcodes/projects#...`) from public commits and PR markdown.

## 2. PR Review Comments Triage Gate (`TRIAGE`)

- Halts pipeline execution when resuming on an open PR with review feedback
  (`pauseAtGate('TRIAGE')`).
- Bare `codeloop triage` lists categorised comments without mutating state.
- **Standard (approval-gated) mode**:
  - The triage subagent runs `codeloop triage propose --action <action> --notes "<reason>"`
    (requires `TRIAGE`; never transitions or disposes). `dismiss` proposals
    require non-empty `--notes` (or `-m`).
  - While a proposal is pending, `codeloop next --json` returns
    `actionType: "human_gate"` (`actionable: false`, non-null `pause`, no
    `invocationPayload`) naming the proposed action and evidence keys;
    `status --json` exposes `pendingProposal` (`schemaVersion: 1`, `action`,
    `notes`, `evidenceKeys`, `proposedAt`; `approvedBy`/`approvedAt` added on
    approval).
  - The root presents the proposal and, only on human confirmation, runs
    `codeloop triage approve`. A second `approve` refuses; a stale proposal
    (new comments or `--feedback` notes since proposal) is refused untouched
    and the triage subagent re-runs `propose`. `AGY_SUBAGENT=1` may run bare
    `codeloop triage` and `codeloop triage propose`, and is blocked from
    `approve` and `--feedback`.
  - Operator free-text notes: `codeloop triage --feedback "<text>"` is accepted
    only at `COMPLETED`, `AWAIT_CI` or `TRIAGE` with an OPEN delivery PR. It
    records `operator-note` evidence keyed `note:<sha256(normalized text)>`
    (re-entering identical normalized text is a no-op), opens `TRIAGE` from
    `COMPLETED` without a new task/checkpoint, and is refused pointing to plan
    deviation elsewhere.
  - Policy `triage.requireApproval` in `.codeloop/config.json`: `always`
    (default) | `operator-notes-only` | `never`. `yolo` behaves as `never` and
    records `approvedBy: "yolo"` plus an `ASSUMED` note; config-unattended
    routes record `approvedBy: "config"` plus `ASSUMED`.
- **Non-gated direct routing** (`yolo`, `triage.requireApproval: "never"`, or
  non-note evidence under `operator-notes-only`) atomically proposes, approves
  and applies the selected `<action>`:
  - `codeloop triage implement`: directs to `IMPLEMENT` with comments context.
  - `codeloop triage plan`: directs to `PLAN` for structural plan revision.
  - `codeloop triage discovery`: directs to `DISCOVERY` for investigative RCA.
  - `codeloop triage completed`: records a disposition and posts nothing to the
    PR — the non-destructive exit; the gate does not re-open.
  - `codeloop triage dismiss`: directs to `COMPLETED` dismissing comments, and
    **writes to GitHub**. `-m "<notes>"` is **required**: without it the
    command refuses, exits non-zero, writes nothing, and the checkpoint stays at
    `TRIAGE`. A dismissal that handles **zero** items also refuses and records
    nothing. With `-m "<notes>"` it replies to and resolves only the unresolved
    review threads containing the triaged comments, and answers the triaged PR
    conversation comments. "Already answered" is derived from the PR's current
    state: an inline thread is skipped **only** when the tool's own **dismissal
    marker** is present (`Dismissing this inline review thread:`, or the
    historic `— CodeLoop Triage Subagent` signature) — a thread that is merely
    **resolved** is **not** skipped. A conversation comment whose id another
    comment references (`...#issuecomment-<id>`) is skipped, never answered
    twice; a comment whose normalised feedback key matches an inline comment
    replied to in the same run is also skipped. The tool's own dismissal
    replies are ignored. An **unmarked prior answer** is ignored only when it
    predates the newest dismissal answer. A partial or failed dismissal records
    only the feedback it actually answered and is reported as
    `DISMISS (PARTIAL)`, never as unqualified success.
- **The gate also ends when the pull request is merged or closed**: `codeloop next`
  then records `COMPLETED` and reports idle — no `codeloop resume` and no
  disposition are needed. Fail closed: if GitHub cannot be read, the gate stays.

## 3. Planning Subagent (`PLAN`)

- Launch the read-only `planner` subagent via `invoke_subagent`.
- Supports iterative revisions: `userFeedback`, `previousPlanContent`,
  `iterationCount`.
- Writes to the one canonical `artifacts/plans/<issue>-<slug>/` directory:
  - `[Discovery] - {Title}.md` (RCA report for defects)
  - `implementation_plan.md` (the technical specification PLAN, QUALITY_GATE,
    REVIEW and COMMIT resolve)
  - `CodeLoop Summary.md` (cumulative run log)
- For a defect, the RCA report and `implementation_plan.md` are DIFFERENT
  documents; `implementation_plan.md` always starts from the implementation
  template.
- Advance: `codeloop transition APPROVAL` (`codeloop plan` moves DISCOVERY to
  PLAN).

## 4. Human Approval Gate (`APPROVAL`)

- Pause and present the plan to the user.
- Human timer pause: autonomous timers pause while awaiting feedback
  (`pauseAtGate('APPROVAL')`).
- **Iterative Plan Redirection Loop (`APPROVAL <-> PLAN`)**: the developer can
  approve or redirect indefinitely; redirection transitions back to `PLAN` with
  the previous draft and feedback, spawning a fresh planner.
- `codeloop transition APPROVAL` (skipped automatically in `yolo` mode).

## 5. Implementation Subagent (`IMPLEMENT`)

- Verify or auto-provision `.worktrees/<task-id>` on the task branch
  (idempotent).
- Launch the `implementer` subagent targeting `Cwd: .worktrees/<task-id>`.
- Restrict implementer `run_command` to syntax validation (`npx tsc --noEmit`);
  prohibit full test suites or linters.
- Implementer signals `IMPLEMENTATION_DONE` with a clean checklist.
- Advance: `codeloop transition IMPLEMENT` (or `codeloop implement`).

## 6. Quality Gate & Compound Verification (`QUALITY_GATE`)

- **Gate subagent dispatch**: run `codeloop next --json`, then launch the gate
  subagent. `yolo` chains quality gates and Tier 1 critique automatically,
  advancing to `COMMIT` when clean.
- **Standalone gate subagent**: ephemeral micro-agent via `invoke_subagent`
  executing builds, typechecks, tests and linters inside
  `.worktrees/<task-id>`.
- Emits `GATE_STATUS: PASSED | FAILED` plus the machine-readable
  `GATE_REPORT_JSON:` evidence block.
- **Filing gate evidence**: the gate subagent only EMITS `GATE_REPORT_JSON:` as
  the last thing in its response — it never runs `codeloop`. The orchestrator
  writes it to a file and runs `codeloop gate-report --issue <n> --report-file <path>`
  (or `--report-stdin`). `bin/codeloop gate-report` refuses inside a dispatched
  subagent session. `codeloop transition REVIEW` ingests the filed report into
  the checkpoint and summary. **The gate exits with evidence or it does not exit
  at all**: `transition REVIEW` REFUSES when no same-round `GATE_REPORT_JSON`
  block is filed. Filing is legal only at `QUALITY_GATE`; a late file walks back
  `transition IMPLEMENT` -> `transition QUALITY_GATE` -> `gate-report` ->
  `transition REVIEW`.
- **Gate command contract**: the approved plan's `### Quality Gate Targets` run
  in the task worktree, in plan order, before COMMIT, against the **uncommitted
  change**. Every target must pass on that dirty tree. A committed-tree
  **assertion** (`git diff --exit-code`, `git diff --quiet`, or behind `bash -c`)
  is rejected at plan approval. **Listing** forms (`git diff`, `git diff --stat`,
  `git status --porcelain`, `git diff --cached`, `git diff HEAD`) exit 0 and are
  allowed. An entry the parser cannot execute (compound `;` chain or unknown
  runner) is refused at approval. When the change touches `.github/workflows/**`
  the resolved list composes a workflow linter (`act -j <job>` first, then
  `actionlint`) with visible provenance and fails closed when neither resolves.
  Keep committed-tree invariants in CI or a `bash scripts/<name>.sh` target that
  snapshots pre-state.
- **Failure loop**: failed gates transition back to `IMPLEMENT` with isolated
  diagnostics in `selfCorrectionPayload` for a fresh implementer.
- Advance: `codeloop transition QUALITY_GATE` to enter, then `codeloop gate-report`
  and `codeloop transition REVIEW` to leave with evidence.

## 7. Two-Tier Review (`REVIEW`)

- **Tier 1 (Automated Critique Diagnostics)**: executes `critique` from the
  reviewed worktree with `--commit <base>` (`main` or the phase collector).
  `--commit` is `git diff <base>` and includes the uncommitted change under
  review; `--base` is `git diff <base>...HEAD` and is empty at REVIEW time.
  The run publishes the report and its `<report>.provenance.json` sidecar
  naming the base ref and HEAD it read. Inspects code against repository
  standards (`.github/critique.md`, clean architecture boundaries, zero magic
  values). Performed automatically by `codeloop yolo`.
- **Tier 2 (AI Acceptance Criteria & Standards Audit)**: when deep auditing is
  requested, spawns the read-only `reviewer` subagent via `invoke_subagent`
  with raw critique diagnostics, `git diff`, repo standards and approved plan
  ACs. Emits `REVIEW_STATUS: APPROVED | CHANGES_REQUESTED`.
- **Filing the verdict**: the reviewer only EMITS the block. The orchestrator
  files it with `codeloop review --issue <n> --verdict-file <path>`, pipes it
  with `--verdict-stdin`, or passes it inline with `--review-output "<block>"`.
  `bin/codeloop review` refuses inside a dispatched subagent session. `APPROVED`
  advances to COMMIT; `CHANGES_REQUESTED` reverts to IMPLEMENT (exit code `1`).
  Tier 1 critique still runs on the filing path, so a `critical`/`error` finding
  that **requests a change** forces `CHANGES_REQUESTED` even when the reviewer
  approved. `codeloop review` with no verdict flag runs the Tier 1 critique
  review instead. Pass a reviewer's Tier 1 report with `--critique-report <path>`
  (hermetic: no critique subprocess); otherwise `review` runs critique again.
  `codeloop review` records `critiqueVerified: true` only when the report's
  `<path>.provenance.json` sidecar names this review's base and HEAD; a missing
  or mismatched sidecar is recorded `critiqueVerified: false` with the mismatch
  named on stderr.
- **What counts as blocking locally**: `codeloop review` counts only
  `critical`/`error` findings that **request a change**: a finding that asserts
  no defect (e.g. "correctly pins ...") is not counted as blocking and is named
  on stderr; ambiguous bodies still block.
- **Refuting a factually wrong finding**: `codeloop review` accepts
  `--refute '<path>:<line>[#<severity>]=<reason>'` (repeatable; a **reason is
  mandatory**). A refutation suppresses only that finding's Tier 1 escalation:
  the reviewer's verdict, the recorded source and every count stay as filed,
  only a filed `APPROVED` verdict can be refuted, and every refuted finding is
  named on stderr and recorded under `reviewRefutations`. It is not a way to
  ignore findings you disagree with — only ones you have checked and found
  false.
- **Optional `--commit-after`**: `codeloop yolo --commit-after` drafts and
  executes the conventional commit after clean gates and review approval.
- **Failure loop**: any `critical`/`error` finding or unfulfilled AC mandates
  `CHANGES_REQUESTED`; diagnostics revert `REVIEW -> IMPLEMENT` for a fresh
  implementer.
- Advance: `codeloop transition REVIEW`.

## 8. Conventional Commit Gate (`COMMIT`)

- Human timer pause (`pauseAtGate('COMMIT')`).
- Drafts a semantic conventional commit message referencing the issue (`#<id>`)
  and sanitizes private tracker URLs.
- **Rejection loops**: code feedback routes `COMMIT -> IMPLEMENT`; design
  feedback routes `COMMIT -> PLAN`.
- On confirmation: `codeloop commit` executes the commit, pushes the task
  branch, tears down the worktree and opens the PR targeting the base collector
  branch. **The commit gate is not the delivery step**: `--create-pr` opens the
  PR itself with the sanitized body, `Closes #<id>` and the milestone; without
  it the branch is pushed but the run is **NOT delivered** until the printed
  `gh pr create …` command runs and the PR is merged. The default is explicit
  opt-in; `--commit-after` (including `yolo --commit-after`) implies
  `--create-pr`.
- Collector caveat: see `SKILL.md`.
- Advance: `codeloop transition COMMIT`, then `COMPLETED`.

## 9. Ephemeral Subagent Lifecycle Protocol

To prevent context rot, token degradation and hallucination:

1. **Single-Turn Micro-Agents**: every planner/implementer/gate/reviewer
   invocation is a single-turn disposable micro-agent.
2. **Targeted State Handoff**: subagents receive only the relevant task context
   and structured `selfCorrectionPayload` (compiler errors, failing test traces,
   critique violations, or PR review comments).
3. **Fresh Execution Contexts**: correction cycles discard the previous
   conversation and spawn a fresh subagent with the current tree state.

## 10. User Slash Commands

- `/codeloop [task]`: full lifecycle with human approval gates.
- `/codeloop plan`: stops at the `APPROVAL` gate for technical spec sign-off.
- `/codeloop implement`: resumes from an approved plan into worktree edits.
- Quality gate stage: run the `gate` subagent from the `codeloop next --json`
  payload against the active worktree diff.
- `/codeloop yolo`: fast-path auto-approving plan gates while keeping quality
  checks.
- `/codeloop abort`: emergency stop halting subagents and restoring workspace.
