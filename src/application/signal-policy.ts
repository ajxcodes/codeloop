/**
 * codeloop - POSIX signal policy (issue #542)
 *
 * ONE pure decision function for the process's `SIGINT` / `SIGTERM` /
 * `SIGUSR1` handlers. Before #542 every one of those signals ran the FULL
 * emergency abort with `force: true`, so a caller-imposed timeout (`timeout(1)`,
 * a CI cancellation, a harness reaping a slow command) quarantined a live
 * worktree mid-implementation exactly like an operator's explicit stop.
 *
 * The policy separates the two dispositions:
 *   - `preserve` (default for `SIGINT` / `SIGTERM`): passive termination. The
 *     checkpoint and the dirty worktree are left byte-identical, and the caller
 *     learns what survived.
 *   - `abort` (default for `SIGUSR1`, or any signal when explicitly opted in):
 *     the existing emergency abort, with `force` and quarantine gated on a
 *     second, explicit condition.
 *
 * No I/O, no `process`, no `Date`: every input is explicit so the matrix is
 * unit-testable.
 */

import {
  StateMachineSnapshot,
  STAGE_IMPLEMENT,
  STAGE_QUALITY_GATE,
  STAGE_REVIEW,
  STAGE_COMMIT
} from '../domain';

/** The wrapper opt-out / opt-in environment variable (issue #542). */
export const SIGNAL_ABORT_ENV = 'CODELOOP_SIGNAL_ABORT' as const;

/**
 * `default` keeps the per-signal defaults (`SIGUSR1` aborts, the rest
 * preserve); `abort` opts every signal into the emergency abort; `off` makes
 * every signal passive.
 */
export type SignalAbortMode = 'default' | 'abort' | 'off';

/** POSIX signal numbers; `128 + signo` is the shell's exit code for the signal. */
const SIGNAL_NUMBERS: Readonly<Record<string, number>> = Object.freeze({
  SIGINT: 2,
  SIGTERM: 15,
  SIGUSR1: 10
});

/**
 * The exit code a signal-terminated process reports: `128 + signo` (`130` for
 * `SIGINT`, `143` for `SIGTERM`, `138` for `SIGUSR1`). An unknown signal
 * degrades to `143` (the caller-timeout default) rather than `1`, which would
 * be indistinguishable from an ordinary command failure.
 */
export function signalExitCode(signal: string): number {
  const signo = SIGNAL_NUMBERS[signal];
  return signo === undefined ? 143 : 128 + signo;
}

/**
 * Resolves the signal mode. Precedence is flag > env > default, and no other
 * value changes the default (AC5).
 */
export function resolveSignalAbortMode(input: {
  readonly flag?: 'abort' | 'off' | null;
  readonly env?: string | null;
}): SignalAbortMode {
  if (input.flag === 'abort' || input.flag === 'off') return input.flag;

  const env = (input.env ?? '').trim().toLowerCase();
  if (env === 'abort' || env === 'on' || env === 'force' || env === '1' || env === 'true') {
    return 'abort';
  }
  if (env === 'off' || env === 'none' || env === 'passive' || env === '0' || env === 'false') {
    return 'off';
  }
  return 'default';
}

/**
 * Stages whose checkpoint can own uncommitted implementation work. Only these
 * may be force-aborted or quarantined by a signal (AC6/AC7): a termination
 * during DISCOVERY/PLAN has nothing worth destroying.
 */
const ABORT_CAPABLE_STAGES: ReadonlySet<string> = new Set([
  STAGE_IMPLEMENT,
  STAGE_QUALITY_GATE,
  STAGE_REVIEW,
  STAGE_COMMIT
]);

export function canOwnImplementationWork(stage?: string | null): boolean {
  return typeof stage === 'string' && ABORT_CAPABLE_STAGES.has(stage);
}

/** The checkpoint descriptor's `worktreePath`, narrowed to a non-empty string. */
export function recordedWorktreePath(snapshot: StateMachineSnapshot | null): string | null {
  const worktree = snapshot?.worktree;
  if (!worktree || typeof worktree !== 'object') return null;
  const candidate = (worktree as Record<string, unknown>).worktreePath;
  return typeof candidate === 'string' && candidate.length > 0 ? candidate : null;
}

export interface SignalDispositionInput {
  readonly signal: string;
  readonly mode?: SignalAbortMode;
  readonly stage?: string | null;
  readonly hasWorktree?: boolean;
  readonly forceRequested?: boolean;
  readonly noQuarantineRequested?: boolean;
}

export interface SignalDisposition {
  readonly kind: 'preserve' | 'abort';
  readonly force: boolean;
  readonly quarantine: boolean;
  readonly exitCode: number;
  readonly reason: string;
}

function stageLabel(stage?: string | null): string {
  return typeof stage === 'string' && stage.length > 0 ? stage : 'unknown';
}

/**
 * The one decision every signal goes through (invariants 1, 4 and 5 of the
 * approved plan).
 */
export function decideSignalDisposition(input: SignalDispositionInput): SignalDisposition {
  const mode = input.mode ?? 'default';
  const exitCode = signalExitCode(input.signal);
  const shouldAbort =
    mode === 'abort' || (mode === 'default' && input.signal === 'SIGUSR1');

  if (!shouldAbort) {
    return {
      kind: 'preserve',
      force: false,
      quarantine: false,
      exitCode,
      reason: `External termination (${input.signal}); checkpoint preserved, no abort protocol`
    };
  }

  const abortCapable = canOwnImplementationWork(input.stage);
  const hasWorktree = input.hasWorktree === true;
  const noQuarantineRequested = input.noQuarantineRequested === true;
  const quarantine = !noQuarantineRequested && hasWorktree && abortCapable;
  const force = input.forceRequested === true && abortCapable;

  const notes: string[] = [];
  if (hasWorktree && !abortCapable) {
    notes.push(`quarantine skipped: stage ${stageLabel(input.stage)} cannot own implementation work`);
  }
  if (hasWorktree && abortCapable && noQuarantineRequested) {
    notes.push('quarantine disabled by --no-quarantine');
  }
  if (input.forceRequested === true && !abortCapable) {
    notes.push(`force downgraded: stage ${stageLabel(input.stage)} cannot own implementation work`);
  }

  const reason = [`Operator abort (${input.signal})`, ...notes].join('; ');
  return { kind: 'abort', force, quarantine, exitCode, reason };
}
