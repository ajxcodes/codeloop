/**
 * codeloop - CLI flag vocabulary and command capability policy (issue #248)
 *
 * ONE table for the parser diagnostics, the capability gate, the help text and
 * the contract tests. The defect this module exists to stop is drift: the CLI
 * parsed a flag globally and then decided per call site whether to forward it,
 * and a token it did not recognise was silently dropped (`else if
 * (!arg.startsWith('-'))` with no terminal branch). A misspelled `--dry-runn`
 * therefore became "no --dry-run at all", and the command mutated anyway.
 *
 * Deliberately presentation-local and dependency-free: it declares the shape of
 * the invocation STRUCTURALLY (`CapabilitySubject`) instead of importing
 * `CliOptions` from `cli.ts`, which would be a circular import.
 */

import {
  COMMAND_AWAIT_CI,
  COMMAND_IMPLEMENT,
  COMMAND_TRIAGE,
  COMMAND_USAGE,
  COMMAND_MIGRATE_ISSUE,
  COMMAND_PLAN,
  COMMAND_REVIEW,
  COMMAND_YOLO,
  COMMAND_INGEST,
  COMMAND_INTERVIEW,
  FLAG_COMMIT_AFTER,
  FLAG_CONFIG,
  FLAG_CRITIQUE_REPORT,
  FLAG_DEVIATION_FILE,
  FLAG_DEVIATION_STDIN,
  FLAG_ACK,
  FLAG_DRY_RUN,
  FLAG_FORCE,
  FLAG_FORCE_SHORT,
  FLAG_HELP,
  FLAG_HELP_SHORT,
  FLAG_ISSUE,
  FLAG_JSON,
  FLAG_KEEP_WORKTREE,
  FLAG_MESSAGE,
  FLAG_MESSAGE_SHORT,
  FLAG_NO_WORKTREE,
  FLAG_PLAN_DIR,
  FLAG_PLAN_PATH,
  FLAG_QUARANTINE,
  FLAG_REFUTE,
  NOTE_REFUTATION_SCOPE,
  FLAG_REFRESH,
  FLAG_REPORT_FILE,
  FLAG_REPORT_STDIN,
  FLAG_REVIEW_OUTPUT,
  FLAG_SIMPLE,
  FLAG_STAGED,
  FLAG_STAGED_SHORT,
  FLAG_TITLE,
  FLAG_TYPE,
  FLAG_USAGE_FILE,
  FLAG_VERDICT_FILE,
  FLAG_VERDICT_STDIN,
  FLAG_VERSION,
  FLAG_VERSION_SHORT,
  FLAG_WORKTREE,
  FLAG_YES,
  FLAG_YES_SHORT,
  FLAG_YOLO,
  FLAG_NO_INGEST,
  FLAG_INGEST_SOURCE,
  FLAG_INGEST_STATUS,
  FLAG_DIGEST_FILE,
  FLAG_SKIP_INTERVIEW,
  FLAG_ANSWERS_FILE,
  FLAG_ANSWERS_STDIN,
  FLAG_MODE,
  FLAG_CLEAN_ROOM,
  FLAG_CLEAN_ROOM_ALLOW,
  FLAG_CLEAN_ROOM_FORBID,
  SWARM_EXECUTION_MODES
} from '../domain';

/**
 * Every long flag this build recognises (71 entries).
 *
 * The verdict flags come from their domain constants (issue #269) rather than
 * being re-typed here; `--critique-report` is the hermetic Tier 1 evidence
 * channel (issue #297), `--refute` is the operator refutation channel
 * (issue #349), and `--report-file` / `--report-stdin` are the gate evidence
 * channel (issue #284). `--plan-path` / `--plan-dir` are implemented
 * (issue #267): they are accepted by plan/implement/yolo and refused, loudly,
 * by every other command. The eleven migration flags (issue #557) are scoped
 * to `migrate-issue` the same way.
 */
export const KNOWN_LONG_FLAGS: readonly string[] = Object.freeze([
  '--add-label',
  '--action',
  '--all',
  '--base-branch',
  FLAG_COMMIT_AFTER,
  FLAG_CONFIG,
  '--create-plan-dir',
  '--create-pr',
  FLAG_CRITIQUE_REPORT,
  '--dest',
  FLAG_DIGEST_FILE,
  FLAG_DRY_RUN,
  '--feedback',
  FLAG_FORCE,
  FLAG_HELP,
  FLAG_INGEST_SOURCE,
  FLAG_INGEST_STATUS,
  FLAG_ANSWERS_FILE,
  FLAG_ANSWERS_STDIN,
  FLAG_ISSUE,
  '--issues',
  FLAG_JSON,
  '--keep-source',
  FLAG_KEEP_WORKTREE,
  '--keep-worktrees',
  '--map-label',
  FLAG_MESSAGE,
  '--message-file',
  '--milestone',
  FLAG_MODE,
  '--model',
  '--no-comments',
  FLAG_NO_INGEST,
  '--no-quarantine',
  '--no-signal-abort',
  '--no-sync',
  FLAG_NO_WORKTREE,
  '--notes',
  '--out',
  FLAG_PLAN_DIR,
  FLAG_PLAN_PATH,
  '--plans-dir',
  '--prune-stale',
  FLAG_QUARANTINE,
  '--reason',
  FLAG_REFUTE,
  FLAG_REFRESH,
  FLAG_REPORT_FILE,
  FLAG_REPORT_STDIN,
  FLAG_DEVIATION_FILE,
  FLAG_DEVIATION_STDIN,
  FLAG_ACK,
  '--restart',
  '--retry-after',
  FLAG_REVIEW_OUTPUT,
  '--rewrite-ref',
  '--signal-abort',
  FLAG_SIMPLE,
  '--skip-discovery',
  FLAG_SKIP_INTERVIEW,
  '--source',
  FLAG_STAGED,
  '--step',
  '--subagents',
  FLAG_TITLE,
  FLAG_TYPE,
  FLAG_USAGE_FILE,
  FLAG_VERDICT_FILE,
  FLAG_VERDICT_STDIN,
  FLAG_VERSION,
  '--workspace',
  '--workspace-dir',
  FLAG_WORKTREE,
  FLAG_YES,
  FLAG_YOLO,
  FLAG_CLEAN_ROOM,
  FLAG_CLEAN_ROOM_ALLOW,
  FLAG_CLEAN_ROOM_FORBID
]);

/** Every short flag this build recognises (8 entries). */
export const KNOWN_SHORT_FLAGS: readonly string[] = Object.freeze([
  FLAG_HELP_SHORT,
  FLAG_VERSION_SHORT,
  FLAG_YES_SHORT,
  FLAG_STAGED_SHORT,
  FLAG_FORCE_SHORT,
  FLAG_MESSAGE_SHORT,
  '-i',
  '-d'
]);

/** The union, frozen: 71 long + 8 short = 79. */
export const KNOWN_CLI_FLAGS: readonly string[] = Object.freeze([
  ...KNOWN_LONG_FLAGS,
  ...KNOWN_SHORT_FLAGS
]);

/**
 * Flags the parser recognises ON PURPOSE but that this build refuses.
 *
 * Empty as of issue #267: `--plan-path` is now IMPLEMENTED. Kept as the
 * single vocabulary for any future recognised-but-unimplemented flag, so the
 * "unknown vs unimplemented" distinction survives.
 */
export const UNIMPLEMENTED_FLAGS: Readonly<Record<string, string>> = Object.freeze({});

/**
 * The operator-supplied plan inputs (issue #267).
 */
export const PLAN_INPUT_FLAGS: readonly string[] = Object.freeze([
  FLAG_PLAN_PATH,
  FLAG_PLAN_DIR
]);

/** The ONLY commands that execute a plan, and so may accept a supplied one. */
export const COMMANDS_ACCEPTING_PLAN_INPUT: readonly string[] = Object.freeze([
  COMMAND_PLAN,
  COMMAND_IMPLEMENT,
  COMMAND_YOLO,
  '(default)'
]);

/** Commands that execute a task and may carry a clean-room policy (issue #614). */
export const COMMANDS_ACCEPTING_CLEAN_ROOM: readonly string[] = Object.freeze([
  COMMAND_PLAN,
  COMMAND_IMPLEMENT,
  COMMAND_YOLO,
  '(default)'
]);

/**
 * Refuses clean-room flags outside the task-executing commands, list flags
 * without `--clean-room`, `--clean-room` without both lists, and any
 * present-but-valueless list flag (issue #614).
 */
export function validateCleanRoomFlagScope(subject: {
  readonly command: string | null;
  readonly cleanRoom: boolean;
  readonly cleanRoomAllowRequested: boolean;
  readonly cleanRoomForbidRequested: boolean;
  readonly allowedInputs: readonly string[];
  readonly forbiddenPaths: readonly string[];
  readonly valuelessFlags: readonly string[];
}): readonly string[] {
  const key = subject.command === null ? '(default)' : subject.command;
  const lines: string[] = [];
  const accepted = COMMANDS_ACCEPTING_CLEAN_ROOM.filter((c) => c !== '(default)').join('/');
  const anyRequested =
    subject.cleanRoom ||
    subject.cleanRoomAllowRequested ||
    subject.cleanRoomForbidRequested ||
    subject.valuelessFlags.length > 0;
  if (anyRequested && !COMMANDS_ACCEPTING_CLEAN_ROOM.includes(key)) {
    lines.push(
      `✗ '${FLAG_CLEAN_ROOM}' is only supported by ${accepted}. Remove the clean-room flags from '${key}'.`
    );
    return lines;
  }
  if (subject.cleanRoomAllowRequested && !subject.cleanRoom) {
    lines.push(
      `✗ '${FLAG_CLEAN_ROOM_ALLOW}' requires '${FLAG_CLEAN_ROOM}'. Add '${FLAG_CLEAN_ROOM}' or remove the flag.`
    );
  }
  if (subject.cleanRoomForbidRequested && !subject.cleanRoom) {
    lines.push(
      `✗ '${FLAG_CLEAN_ROOM_FORBID}' requires '${FLAG_CLEAN_ROOM}'. Add '${FLAG_CLEAN_ROOM}' or remove the flag.`
    );
  }
  if (subject.cleanRoom) {
    if (subject.allowedInputs.length === 0) {
      lines.push(
        `✗ '${FLAG_CLEAN_ROOM}' requires at least one '${FLAG_CLEAN_ROOM_ALLOW}' path.`
      );
    }
    if (subject.forbiddenPaths.length === 0) {
      lines.push(
        `✗ '${FLAG_CLEAN_ROOM}' requires at least one '${FLAG_CLEAN_ROOM_FORBID}' path.`
      );
    }
  }
  for (const flag of subject.valuelessFlags) {
    lines.push(
      `✗ '${flag}' was provided without a value. Nothing was changed; supply a path (or remove the flag).`
    );
  }
  return lines;
}

/**
 * Refuses a plan input on a command that does not execute one.
 *
 * Without this, the parser would accept `--plan-path` globally and the flag
 * would be silently dropped on `status`/`next`/`transition` — the exact defect
 * class issue #248 removed for `--dry-run`.
 */
export function validatePlanInputScope(subject: {
  readonly command: string | null;
  readonly planPathRequested: boolean;
  readonly planDirRequested: boolean;
}): readonly string[] {
  const key = subject.command === null ? '(default)' : subject.command;
  if (COMMANDS_ACCEPTING_PLAN_INPUT.includes(key)) {
    return [];
  }
  const lines: string[] = [];
  if (subject.planPathRequested) {
    lines.push(
      `✗ '${FLAG_PLAN_PATH}' is only supported by ${COMMANDS_ACCEPTING_PLAN_INPUT.filter((c) => c !== '(default)').join('/')}. Remove the flag from '${key}'.`
    );
  }
  if (subject.planDirRequested) {
    lines.push(
      `✗ '${FLAG_PLAN_DIR}' is only supported by ${COMMANDS_ACCEPTING_PLAN_INPUT.filter((c) => c !== '(default)').join('/')}. Remove the flag from '${key}'.`
    );
  }
  return lines;
}

/** The refutation channel exists on `review` only (issue #349). */
export const COMMANDS_ACCEPTING_REFUTATIONS: readonly string[] = Object.freeze([COMMAND_REVIEW]);

/**
 * Refuses a migration-only flag on a command that is not `migrate-issue`.
 *
 * Same defect class as #248/#267: a globally parsed flag that another command
 * silently ignores. `migrationFlagsRequested` carries the flag NAMES actually
 * seen, in command-line order, so the diagnostic names the offending flag.
 */
export function validateMigrationFlagScope(subject: {
  readonly command: string | null;
  readonly migrationFlagsRequested: readonly string[];
}): readonly string[] {
  if (subject.migrationFlagsRequested.length === 0) {
    return [];
  }
  const key = subject.command === null ? '(default)' : subject.command;
  if (key === COMMAND_MIGRATE_ISSUE) {
    return [];
  }
  return subject.migrationFlagsRequested.map(
    (flag) => `✗ '${flag}' is only supported by migrate-issue. Remove the flag from '${key}'.`
  );
}

/**
 * Refuses triage-only flags (`--feedback`, `--action`, `--notes`) on any
 * command other than `triage` (issue #574), before any adapter is constructed.
 */
export function validateTriageFlagScope(subject: {
  readonly command: string | null;
  readonly flags: readonly string[];
}): readonly string[] {
  if (subject.flags.length === 0 || subject.command === COMMAND_TRIAGE) {
    return [];
  }
  return subject.flags.map(
    (flag) =>
      `✗ '${flag}' is only supported by triage. Remove the flag from '${subject.command ?? '(default)'}'.`
  );
}

/**
 * Refuses `--refute` on any command that does not run a review (issue #349).
 *
 * Same defect class as #248/#267: a globally parsed flag that a command
 * silently ignores. `--refute` is the operator's audited override of a Tier 1
 * finding, so it may only ever reach the one command that resolves findings.
 */
/** Refuses `--simple` on any command other than `status` or `next` (issues #575, #576). */
export function validateSimpleFlagScope(subject: {
  readonly command: string | null;
  readonly simple: boolean;
}): readonly string[] {
  if (!subject.simple) {
    return [];
  }
  const key = subject.command === null ? '(default)' : subject.command;
  if (key === 'status' || key === 'next') {
    return [];
  }
  return [`✗ '--simple' is only supported by status or next. Remove the flag from '${key}'.`];
}

/** Refuses `--usage-file` on commands other than `usage` / `ingest` (issue #604, #609). */
export function validateUsageFileScope(subject: {
  readonly command: string | null;
  readonly usageFileRequested: boolean;
}): readonly string[] {
  if (!subject.usageFileRequested) {
    return [];
  }
  const key = subject.command === null ? '(default)' : subject.command;
  if (key === COMMAND_USAGE || key === COMMAND_INGEST) {
    return [];
  }
  return [
    `✗ '${FLAG_USAGE_FILE}' is only supported by ${COMMAND_USAGE} or ${COMMAND_INGEST}. Remove the flag from '${key}'.`
  ];
}

/** Commands that execute planning and therefore accept `--no-ingest`. */
export const COMMANDS_ACCEPTING_NO_INGEST: readonly string[] = Object.freeze([
  COMMAND_PLAN,
  COMMAND_IMPLEMENT,
  COMMAND_YOLO,
  '(default)'
]);

/** Commands that may honour `--skip-interview` (issue #610). */
export const COMMANDS_ACCEPTING_SKIP_INTERVIEW: readonly string[] = Object.freeze([
  COMMAND_PLAN,
  COMMAND_YOLO,
  COMMAND_INTERVIEW,
  '(default)'
]);

/** Refuses interview-only / skip-interview flags on commands that cannot honour them (#610). */
export function validateInterviewFlagScope(subject: {
  readonly command: string | null;
  readonly skipInterview: boolean;
  readonly answersFileRequested: boolean;
  readonly answersStdin: boolean;
}): readonly string[] {
  const key = subject.command === null ? '(default)' : subject.command;
  const lines: string[] = [];
  if (key !== COMMAND_INTERVIEW) {
    if (subject.answersFileRequested) {
      lines.push(`✗ '${FLAG_ANSWERS_FILE}' is only supported by ${COMMAND_INTERVIEW}. Remove the flag from '${key}'.`);
    }
    if (subject.answersStdin) {
      lines.push(`✗ '${FLAG_ANSWERS_STDIN}' is only supported by ${COMMAND_INTERVIEW}. Remove the flag from '${key}'.`);
    }
  }
  if (subject.skipInterview && !COMMANDS_ACCEPTING_SKIP_INTERVIEW.includes(key)) {
    lines.push(
      `✗ '${FLAG_SKIP_INTERVIEW}' is only supported by ${COMMANDS_ACCEPTING_SKIP_INTERVIEW.filter((c) => c !== '(default)').join('/')}. Remove the flag from '${key}'.`
    );
  }
  return lines;
}

/** Refuses present-but-valueless interview value flags before adapters (#610). */
export function validateInterviewValueFlags(subject: {
  readonly answersFileRequested: boolean;
  readonly answersFile: string | null;
}): readonly string[] {
  if (subject.answersFileRequested && (subject.answersFile === null || subject.answersFile.trim().length === 0)) {
    return [
      `✗ '${FLAG_ANSWERS_FILE}' was provided without a value. Nothing was changed; supply a JSON file path (or remove the flag).`
    ];
  }
  return [];
}

/** Refuses ingest flags on commands that cannot honour them (issue #609). */
export function validateIngestFlagScope(subject: {
  readonly command: string | null;
  readonly ingestSourceRequested: boolean;
  readonly ingestStatusRequested: boolean;
  readonly digestFileRequested: boolean;
  readonly noIngest: boolean;
}): readonly string[] {
  const key = subject.command === null ? '(default)' : subject.command;
  const lines: string[] = [];
  if (key !== COMMAND_INGEST) {
    if (subject.ingestSourceRequested) {
      lines.push(`✗ '${FLAG_INGEST_SOURCE}' is only supported by ${COMMAND_INGEST}. Remove the flag from '${key}'.`);
    }
    if (subject.ingestStatusRequested) {
      lines.push(`✗ '${FLAG_INGEST_STATUS}' is only supported by ${COMMAND_INGEST}. Remove the flag from '${key}'.`);
    }
    if (subject.digestFileRequested) {
      lines.push(`✗ '${FLAG_DIGEST_FILE}' is only supported by ${COMMAND_INGEST}. Remove the flag from '${key}'.`);
    }
  }
  if (subject.noIngest && !COMMANDS_ACCEPTING_NO_INGEST.includes(key)) {
    lines.push(
      `✗ '${FLAG_NO_INGEST}' is only supported by ${COMMANDS_ACCEPTING_NO_INGEST.filter((c) => c !== '(default)').join('/')}. Remove the flag from '${key}'.`
    );
  }
  return lines;
}

/** Refuses present-but-valueless ingest value flags before adapters (issue #609). */
export function validateIngestValueFlags(subject: {
  readonly ingestSourceRequested: boolean;
  readonly ingestSource: string | null;
  readonly ingestStatusRequested: boolean;
  readonly ingestStatus: string | null;
  readonly digestFileRequested: boolean;
  readonly digestFile: string | null;
}): readonly string[] {
  const lines: string[] = [];
  const check = (flag: string, requested: boolean, value: string | null): void => {
    if (requested && (value === null || value.trim().length === 0)) {
      lines.push(
        `✗ '${flag}' was provided without a value. Nothing was changed; supply a value (or remove the flag).`
      );
    }
  };
  check(FLAG_INGEST_SOURCE, subject.ingestSourceRequested, subject.ingestSource);
  check(FLAG_INGEST_STATUS, subject.ingestStatusRequested, subject.ingestStatus);
  check(FLAG_DIGEST_FILE, subject.digestFileRequested, subject.digestFile);
  return lines;
}

/** Refuses `--mode` outside `swarm` / `phase run` and rejects invalid values (#612). */
export function validateModeFlagScope(subject: {
  readonly command: string | null;
  readonly phaseSubcommand?: string | null;
  readonly modeRequested: boolean;
  readonly mode?: string | null;
}): readonly string[] {
  if (!subject.modeRequested) return [];
  const key =
    subject.command === null
      ? '(default)'
      : subject.command === 'phase'
        ? `phase ${subject.phaseSubcommand ?? ''}`.trim()
        : subject.command;
  const allowedCommand =
    subject.command === 'swarm' ||
    (subject.command === 'phase' && subject.phaseSubcommand === 'run');
  if (!allowedCommand) {
    return [
      `✗ '${FLAG_MODE}' is only supported by swarm or phase run. Remove the flag from '${key}'.`
    ];
  }
  const mode = typeof subject.mode === 'string' ? subject.mode.trim() : '';
  if (mode.length === 0) {
    return [
      `✗ '${FLAG_MODE}' requires a value (${SWARM_EXECUTION_MODES.join('|')}).`
    ];
  }
  if (!(SWARM_EXECUTION_MODES as readonly string[]).includes(mode)) {
    return [
      `✗ '${FLAG_MODE}' must be one of: ${SWARM_EXECUTION_MODES.join(', ')}.`
    ];
  }
  return [];
}

/** Refuses `--out` anywhere except `phase prompt` (issue #593). */
export function validateOutFlagScope(subject: {
  readonly command: string | null;
  readonly phaseSubcommand?: string | null;
  readonly outPathRequested: boolean;
  readonly outPath?: string | null;
}): readonly string[] {
  if (!subject.outPathRequested) return [];
  const key =
    subject.command === null
      ? '(default)'
      : subject.command === 'phase'
        ? `phase ${subject.phaseSubcommand ?? ''}`.trim()
        : subject.command;
  const isPhasePrompt = subject.command === 'phase' && subject.phaseSubcommand === 'prompt';
  if (!isPhasePrompt) {
    return [`✗ '--out' is only supported by 'phase prompt'. Remove the flag from '${key}'.`];
  }
  if (subject.outPath === null || subject.outPath === undefined || subject.outPath.trim().length === 0) {
    return [`✗ '--out' was provided without a value. Nothing was changed; supply a file path (or remove the flag).`];
  }
  return [];
}

export function validateRefutationScope(subject: {
  readonly command: string | null;
  readonly refuteRequested: boolean;
}): readonly string[] {
  if (!subject.refuteRequested) {
    return [];
  }
  const key = subject.command === null ? '(default)' : subject.command;
  if (COMMANDS_ACCEPTING_REFUTATIONS.includes(key)) {
    return [];
  }
  return [
    NOTE_REFUTATION_SCOPE.replace('{command}', key)
  ];
}

/** Whether a command simulates (`supported`) or refuses (`refused`) a flag. */
export type FlagSupport = 'supported' | 'refused';

export interface CommandCapability {
  readonly dryRun: FlagSupport;
  readonly json: FlagSupport;
}

/**
 * The single source of truth for `--dry-run` / `--json` support.
 *
 * Keys are `<command>`, `<command>:<subcommand>` or `(default)` for a bare
 * `codeloop`. The gate, the help text and the contract tests all read THIS
 * table, so a command cannot quietly accept a flag it ignores.
 *
 * Unknown commands are absent on purpose: the gate skips them and the existing
 * switch error reports them.
 */
export const COMMAND_CAPABILITIES: Readonly<Record<string, CommandCapability>> = Object.freeze({
  '(default)': { dryRun: 'supported', json: 'refused' },
  init: { dryRun: 'supported', json: 'supported' },
  // `next` is a query that records its context fields (baseBranch, dispatch
  // counters, updatedAt), so `--dry-run` has a real simulation path: read,
  // declare the suppressed writes, write nothing (issue #301, absorbing #304).
  next: { dryRun: 'supported', json: 'supported' },
  'branch-info': { dryRun: 'refused', json: 'supported' },
  status: { dryRun: 'refused', json: 'supported' },
  config: { dryRun: 'refused', json: 'refused' },
  // `usage` records measured per-stage token usage, so it has a real dry-run
  // preview and a machine-readable payload for dispatch hosts (issue #604).
  usage: { dryRun: 'supported', json: 'supported' },
  // `ingest` files per-source inbound digest results at INGEST (issue #609).
  ingest: { dryRun: 'supported', json: 'supported' },
  // `interview` files INTERVIEW spec answers/assumptions/skip (issue #610).
  interview: { dryRun: 'supported', json: 'supported' },
  models: { dryRun: 'refused', json: 'refused' },
  prompt: { dryRun: 'refused', json: 'refused' },
  reset: { dryRun: 'supported', json: 'refused' },
  resume: { dryRun: 'supported', json: 'supported' },
  halt: { dryRun: 'supported', json: 'supported' },
  abort: { dryRun: 'supported', json: 'refused' },
  transition: { dryRun: 'supported', json: 'refused' },
  'worktree:list': { dryRun: 'refused', json: 'refused' },
  'worktree:clean': { dryRun: 'supported', json: 'refused' },
  'worktree:prune': { dryRun: 'supported', json: 'refused' },
  'worktree:remove': { dryRun: 'supported', json: 'refused' },
  'critique:status': { dryRun: 'refused', json: 'supported' },
  'critique:install': { dryRun: 'supported', json: 'refused' },
  'critique:update': { dryRun: 'supported', json: 'refused' },
  'ether:status': { dryRun: 'refused', json: 'supported' },
  'ether:install': { dryRun: 'supported', json: 'refused' },
  'ether:update': { dryRun: 'supported', json: 'refused' },
  // `opencode install` WRITES two files (the skill asset under
  // `~/.config/opencode/skills/codeloop/` and the `/codeloop` command entry in
  // `opencode.json`), so calling it read-only was false (#339 item 4). The
  // dry-run path resolves both target paths read-only and prints them.
  'opencode:install': { dryRun: 'supported', json: 'refused' },
  triage: { dryRun: 'supported', json: 'supported' },
  review: { dryRun: 'supported', json: 'supported' },
  // `gate-report` validates AND persists an evidence block (or clears a stale
  // one), so it has a real simulation path (issue #284).
  'gate-report': { dryRun: 'supported', json: 'supported' },
  // `deviation` files/acknowledges a plan deviation (issue #432), so it has a
  // real simulation path and a machine-readable listing.
  deviation: { dryRun: 'supported', json: 'supported' },
  plan: { dryRun: 'supported', json: 'refused' },
  implement: { dryRun: 'supported', json: 'refused' },
  // `commit --json` used to mean "never prompt" while printing human text. The
  // non-interactive path is `-y/--yes`; `--json` is refused (decision 3).
  commit: { dryRun: 'supported', json: 'refused' },
  release: { dryRun: 'supported', json: 'refused' },
  yolo: { dryRun: 'supported', json: 'refused' },
  sync: { dryRun: 'supported', json: 'refused' },
  // Issue #595: `verify` is read-only; `rebuild-state` writes the cache and has
  // a real read-only simulation path (`--dry-run`). Neither has a JSON surface.
  verify: { dryRun: 'refused', json: 'refused' },
  'rebuild-state': { dryRun: 'supported', json: 'refused' },
  // Issue #607: `mcp` is a stdio JSON-RPC protocol server, not a normal
  // command with a JSON or dry-run surface — its frames are JSON-RPC on
  // stdout, and each tool forwards its own `--dry-run` to the child CLI.
  mcp: { dryRun: 'refused', json: 'refused' },
  // Issue #601: `await-ci status` is read-only, `tick` observes/saves once,
  // and the detached `poll` worker refuses `--json`.
  'await-ci:status': { dryRun: 'refused', json: 'supported' },
  'await-ci:tick': { dryRun: 'refused', json: 'supported' },
  'await-ci:poll': { dryRun: 'refused', json: 'refused' },
  // Issue #606: `lease status` is read-only, `lease heartbeat` renews a lease.
  'lease:status': { dryRun: 'refused', json: 'supported' },
  'lease:heartbeat': { dryRun: 'supported', json: 'supported' },
  // `migrate-issue` (issue #557) writes GitHub (create/comment/close), so it
  // has a real read-only simulation path (`--dry-run`) and no JSON surface.
  'migrate-issue': { dryRun: 'supported', json: 'refused' },
  // First-class phase orchestration (issue #593).
  'phase:init': { dryRun: 'supported', json: 'refused' },
  'phase:status': { dryRun: 'refused', json: 'supported' },
  'phase:next': { dryRun: 'supported', json: 'supported' },
  'phase:prompt': { dryRun: 'supported', json: 'refused' },
  'phase:reset': { dryRun: 'supported', json: 'refused' },
  'phase:resume': { dryRun: 'supported', json: 'refused' },
  'phase:sync': { dryRun: 'supported', json: 'refused' },
  'phase:merge': { dryRun: 'supported', json: 'refused' },
  'phase:release': { dryRun: 'supported', json: 'refused' },
  'phase:merge-release': { dryRun: 'supported', json: 'refused' },
  'phase:verify-release': { dryRun: 'supported', json: 'refused' },
  'phase:post-release': { dryRun: 'supported', json: 'refused' },
  'phase:record-check': { dryRun: 'supported', json: 'refused' },
  // Issue #612: concurrent swarm execution and phase run.
  swarm: { dryRun: 'supported', json: 'supported' },
  'phase:run': { dryRun: 'supported', json: 'supported' }
});

/** The structural shape the gate needs — never `CliOptions` (no cycle). */
export interface CapabilitySubject {
  readonly command: string | null;
  readonly yolo: boolean;
  readonly worktreeSubcommand: string | null;
  readonly critiqueSubcommand: string | null;
  readonly etherSubcommand?: string | null;
  readonly opencodeSubcommand: string | null;
  readonly phaseSubcommand?: string | null;
  readonly leaseSubcommand?: string | null;
  readonly awaitCiSubcommand?: string | null;
}

/** The capability-table key for an invocation. */
export function capabilityKey(subject: CapabilitySubject): string {
  const command = subject.command;
  if (command === null) {
    return '(default)';
  }
  if (command === 'worktree') {
    const sub = subject.worktreeSubcommand ?? 'list';
    return `worktree:${sub === 'rm' ? 'remove' : sub}`;
  }
  if (command === 'critique') {
    return `critique:${subject.critiqueSubcommand ?? 'status'}`;
  }
  if (command === 'ether') {
    return `ether:${subject.etherSubcommand ?? 'status'}`;
  }
  if (command === 'opencode') {
    return `opencode:${subject.opencodeSubcommand ?? 'install'}`;
  }
  if (command === 'phase') {
    return `phase:${subject.phaseSubcommand ?? 'status'}`;
  }
  if (command === 'lease') {
    return `lease:${subject.leaseSubcommand ?? 'status'}`;
  }
  if (command === COMMAND_AWAIT_CI) {
    return `await-ci:${subject.awaitCiSubcommand ?? 'status'}`;
  }
  return command;
}

/** `worktree:list` -> `worktree list`; `(default)` -> `codeloop`. */
export function displayCommandName(key: string): string {
  if (key === '(default)') {
    return 'codeloop';
  }
  return key.split(':').join(' ');
}

/**
 * The closest known long flag within edit distance 2, or null.
 *
 * Long flags only: answering `-q` with "did you mean `-y`" is noise, not a
 * suggestion. Ties are broken by the vocabulary's own order so the answer is
 * deterministic.
 */
export function suggestFlag(token: string): string | null {
  if (!token.startsWith('--')) {
    return null;
  }
  const base = stripValue(token);
  let best: string | null = null;
  let bestDistance = 3;
  for (const known of KNOWN_LONG_FLAGS) {
    const distance = levenshtein(base, known);
    if (distance < bestDistance) {
      best = known;
      bestDistance = distance;
    }
  }
  return bestDistance <= 2 ? best : null;
}

/** `--flag=value` -> `--flag` (no `=` means unchanged). */
function stripValue(token: string): string {
  const eq = token.indexOf('=');
  return eq === -1 ? token : token.slice(0, eq);
}

/** Classic Levenshtein distance over two short ASCII tokens. */
function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;

  let previous: number[] = [];
  for (let j = 0; j <= b.length; j++) {
    previous.push(j);
  }

  for (let i = 1; i <= a.length; i++) {
    const current: number[] = [i];
    for (let j = 1; j <= b.length; j++) {
      const substitution = previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1);
      current.push(Math.min(current[j - 1] + 1, previous[j] + 1, substitution));
    }
    previous = current;
  }
  return previous[b.length];
}

/** `✗ Unknown flag '--bogus'. [Did you mean '--dry-run'? ]Run 'codeloop --help' …` */
export function formatUnknownFlag(token: string, suggestion: string | null): string {
  const hint = suggestion ? ` Did you mean '${suggestion}'?` : '';
  return `✗ Unknown flag '${token}'.${hint} Run 'codeloop --help' for the supported flags.`;
}

/** `✗ Flag '--dry-run' does not take a value. Remove '=true'.` */
export function formatFlagTakesNoValue(flag: string, value: string): string {
  return `✗ Flag '${flag}' does not take a value. Remove '=${value}'.`;
}

/** `✗ '--plan-path' is recognised but not implemented yet (issue #267). …` */
export function formatUnimplementedFlag(flag: string, tracking: string): string {
  return `✗ '${flag}' is recognised but not implemented yet (${tracking}). Nothing was changed; remove the flag.`;
}

/** `✗ '--dry-run' has no effect on 'status': the command does not modify state. …` */
export function formatDryRunRefused(displayName: string): string {
  return `✗ '--dry-run' has no effect on '${displayName}': the command does not modify state. Remove the flag.`;
}

/** `✗ '--json' is not supported by 'transition'. Stdout would not be a JSON document; …` */
export function formatJsonRefused(displayName: string): string {
  return `✗ '--json' is not supported by '${displayName}'. Stdout would not be a JSON document; re-run without --json.`;
}

/**
 * Every diagnostic for an unrecognised token. PURE — callers print the result.
 *
 * Called BEFORE help/version so an unknown flag is never silently discarded,
 * even alongside `--help` (AC-248.9/10).
 */
export function validateUnknownFlags(unknownFlags: readonly string[]): readonly string[] {
  const lines: string[] = [];

  for (const token of unknownFlags) {
    if (token === '-' || token === '--') {
      continue;
    }

    const base = stripValue(token);
    if (Object.prototype.hasOwnProperty.call(UNIMPLEMENTED_FLAGS, base)) {
      lines.push(formatUnimplementedFlag(base, UNIMPLEMENTED_FLAGS[base]));
      continue;
    }

    // `--dry-run=true`: the `=value`-stripped base IS a known flag, so this is a
    // shape error, not an unknown flag (and never a nonsense suggestion).
    if (token !== base && KNOWN_LONG_FLAGS.includes(base)) {
      lines.push(formatFlagTakesNoValue(base, token.slice(token.indexOf('=') + 1)));
      continue;
    }

    // Defensive: a known flag that somehow reached this channel is not an error.
    if (KNOWN_CLI_FLAGS.includes(token)) {
      continue;
    }

    lines.push(formatUnknownFlag(token, suggestFlag(token)));
  }

  return lines;
}

/**
 * Every capability refusal for this invocation. PURE.
 *
 * Called AFTER help/version/issue-token and BEFORE any adapter is constructed,
 * so a refused invocation cannot mutate anything (AC-248.10/11).
 */
export function validateCapability(
  subject: CapabilitySubject & { readonly dryRun: boolean; readonly json: boolean }
): readonly string[] {
  const key = capabilityKey(subject);
  const capability = COMMAND_CAPABILITIES[key];
  if (!capability) {
    // Unknown command: the switch's own error reports it.
    return [];
  }

  const displayName = displayCommandName(key);
  const lines: string[] = [];
  if (subject.dryRun && capability.dryRun === 'refused') {
    lines.push(formatDryRunRefused(displayName));
  }
  if (subject.json && capability.json === 'refused') {
    lines.push(formatJsonRefused(displayName));
  }
  return lines;
}
