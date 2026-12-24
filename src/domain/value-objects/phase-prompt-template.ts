/**
 * codeloop - Phase invite prompt template (issue #593)
 *
 * The ONE shared invariant policy rendered into every phase orchestrator
 * prompt. Phase-specific values live in PhaseDefinition; this file contains
 * generic codeloop policy only.
 */

export const PHASE_PROMPT_HEADINGS = Object.freeze({
  HOST: '## Invariant Policy: Host-Driven Orchestration',
  ISSUE: '## Invariant Policy: Per-Issue Lifecycle',
  PR: '## Invariant Policy: Pull Requests',
  SYNC: '## Invariant Policy: Sync & Closure',
  RELEASE: '## Invariant Policy: Release',
  POST_RELEASE: '## Invariant Policy: Post-Release Hooks',
  STOP: '## Invariant Policy: Stop Conditions & Reporting',
  SECRETS: '## Invariant Policy: Secrets Hygiene'
});

export interface PhaseInvariantSection {
  readonly heading: string;
  readonly body: string;
}

export const PHASE_INVARIANT_SECTIONS: readonly PhaseInvariantSection[] = Object.freeze([
  {
    heading: PHASE_PROMPT_HEADINGS.HOST,
    body: [
      'The root orchestrator owns host-driven dispatch. It reads phase directives with `codeloop phase next <phaseId> --json` and dispatches the stage subagents named by the per-issue `codeloop next --json` payload.',
      'Never edit tracked source files, run quality gates, draft or create commits, or bypass APPROVAL, QUALITY_GATE, REVIEW, COMMIT or TRIAGE as the root orchestrator. Code changes belong to the implementer subagent and the normal gates.',
      'The `codeloop phase` CLI performs mechanical orchestration only; it never silently executes stage work in-process or weakens the subagent invocation contract.'
    ].join('\n')
  },
  {
    heading: PHASE_PROMPT_HEADINGS.ISSUE,
    body: [
      'Run `codeloop phase init <definition>` to validate the definition and ensure the collector branch exists. Validate base branches with `codeloop branch-info --issue <n>` before each issue and never push to the base branch.',
      'For each ordered issue, start clean on the collector branch. Resume an existing non-COMPLETED checkpoint with `codeloop next --issue <n> --json`; never reset another issue checkpoint.',
      'Validate the inferred task branch base equals the collector branch. Support both bug/discovery-first and enhancement/plan-first paths; an empty plan is never auto-approved.',
      'Require the plan-integrity guard. Finish each issue with a committed task branch and an open pull request whose base is the collector branch.'
    ].join('\n')
  },
  {
    heading: PHASE_PROMPT_HEADINGS.PR,
    body: [
      'Locate the PR unambiguously by exact head branch and base branch. Never guess from a title-only match; refuse ambiguous or missing PRs.',
      'Validate PR base equals the collector branch and head equals the task branch, and capture its head SHA. Wait for checks with the configured bounded timeout; handle pending, failed, no-check and infrastructure-failure outcomes explicitly.',
      'Apply comment grace. Route actionable comments and failed checks to TRIAGE through the existing lifecycle; enforce the configured triage and review round caps.',
      'Merge only with green checks (or configured no-check allowance), disposed items, a matching head SHA and the configured merge method. Never force-push, never use admin merge, and never push to the base branch.'
    ].join('\n')
  },
  {
    heading: PHASE_PROMPT_HEADINGS.SYNC,
    body: [
      'After merge, fast-forward the collector branch and run `codeloop sync` to reuse merged-PR evidence and closure logic.',
      'Verify the issue closed. If it is still open and the merge is verified, close it manually with a merge-commit comment; never close without verified merge evidence.',
      'Update the configured umbrella/reporting target. Stop on merge conflict, non-fast-forward collector, or ambiguous state.'
    ].join('\n')
  },
  {
    heading: PHASE_PROMPT_HEADINGS.RELEASE,
    body: [
      'Verify every implementation issue is merged and closed, and only the tracking umbrella or excluded issues may remain open. Run the configured pre-bump/release hook through the executor when present.',
      'Reuse the existing milestone release/SemVer logic, enforce the configured expected release label and base branch, wait for release PR checks and merge safely.',
      'Verify the base branch carries the exact target version. Honor the configured tag policy and auto-tag guards; never delete or move a published tag, and stop on any tag/version mismatch.',
      'Verify published release artifacts where configured, recording redacted evidence.'
    ].join('\n')
  },
  {
    heading: PHASE_PROMPT_HEADINGS.POST_RELEASE,
    body: [
      'Post-release deploy and smoke checks are generic and configured in the phase definition: command items execute through the command executor, checklist items are recorded manually.',
      'Record each check as passed, failed, skipped or blocked with a redacted reason/evidence. Checks are read-only by default; a non-read-only check declares an explicit restoration command.',
      'Post-release results feed the phase status, reporting and stop conditions.'
    ].join('\n')
  },
  {
    heading: PHASE_PROMPT_HEADINGS.STOP,
    body: [
      'Enforce configured round caps and timeouts and fail closed on ambiguity or missing capability.',
      'Emit a concise progress report after each merged/synced issue and a final phase summary covering issues, PRs, merge commits, checks, triage/review rounds, release/tag verification, post-release results and stop reasons.',
      'A blocked or human-gate stop must be reported truthfully and idempotently; never invent completion.'
    ].join('\n')
  },
  {
    heading: PHASE_PROMPT_HEADINGS.SECRETS,
    body: [
      'Never place tokens, credentials, private stream URLs or secret evidence in prompts, state files, comments or CLI output.',
      'Redact secrets and configured redaction patterns before persisting or posting any evidence, report or summary.'
    ].join('\n')
  }
]);
