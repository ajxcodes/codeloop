import { CliOptions } from './types';
import { QuotaExhaustedError, QUOTA_RESUME_COMMAND, EXIT_CODE_QUOTA_EXHAUSTED, CircuitBreakerTrippedError, EXIT_CODE_FAILURE, PreFlightHaltError, GATE_CIRCUIT_BREAKER, EXIT_CODE_SUCCESS } from '../../domain';

/**
 * Zero-Hang Invariant (issue #218 AC6): prompts are permitted only when a human is
 * attached to BOTH stdin and stdout AND machine-readable output was not requested.
 * Pure so it is unit-testable without touching the real process streams.
 */
export function computePromptsAllowed(
  options: Pick<CliOptions, 'json'>,
  stdinIsTTY: boolean,
  stdoutIsTTY: boolean
): boolean {
  return !options.json && stdinIsTTY && stdoutIsTTY;
}

/**
 * Shared diagnostic for lifecycle halts caused by provider quota exhaustion or a
 * tripped circuit breaker (issue #218 AC4). Returns the exit code when the error
 * was handled, or `null` so the caller keeps its existing handling.
 *
 * Quota failures get a dedicated exit code so CI can distinguish "provider said
 * no" from an ordinary lifecycle failure.
 */
export function lifecycleHaltExitCode(err: unknown): number | null {
  if (err instanceof QuotaExhaustedError) {
    console.error(`\n🛑 Provider quota exhausted.\n${err.message}\n`);
    console.error(`State is checkpointed — re-run \`${QUOTA_RESUME_COMMAND}\` once the quota window resets.\n`);
    return EXIT_CODE_QUOTA_EXHAUSTED;
  }

  if (err instanceof CircuitBreakerTrippedError) {
    console.error(`\n🛑 ${err.message}\n`);
    console.error(`State is checkpointed — re-run \`${QUOTA_RESUME_COMMAND}\` after the blocking condition clears.\n`);
    return EXIT_CODE_FAILURE;
  }

  // Issue #554, AC5: a pre-flight refusal is a FAILURE, not a clean no-op. It
  // still prints the operator-facing refusal line, but the process must say so
  // in its exit status.
  if (err instanceof PreFlightHaltError) {
    console.log(`\n🛑 CodeLoop Pre-Flight Check: ${err.message}\n`);
    return EXIT_CODE_FAILURE;
  }

  return null;
}

/**
 * Reports a persisted circuit-breaker halt (quota exhaustion or exhausted retries)
 * from a lifecycle result and returns its exit code, or `null` when the pipeline is
 * not halted at the breaker gate.
 */
export function persistedHaltExitCode(
  result: {
    readonly pausedAtGate?: string | null;
    readonly quotaExhausted?: boolean;
    readonly message?: string;
  }
): number | null {
  if (result.pausedAtGate !== GATE_CIRCUIT_BREAKER) {
    return null;
  }
  console.error(`\n🛑 ${result.message ?? 'Circuit breaker halted the pipeline.'}`);
  console.error(`State is checkpointed — re-run \`${QUOTA_RESUME_COMMAND}\` after the blocking condition clears.\n`);
  return result.quotaExhausted ? EXIT_CODE_QUOTA_EXHAUSTED : EXIT_CODE_FAILURE;
}

/**
 * Issue #315 (Defect A): a human report piped into a short consumer is normal
 * usage — `codeloop status | head -n 1`, `| less` (quit early) — and until now
 * the second write after the reader closed threw an unhandled `EPIPE` and
 * killed the process with a stack trace and exit 1.
 *
 * The guard is installed ONCE, here in the entrypoint, so it covers every human
 * report rather than `status` alone. It reacts to the stream-level error only:
 *
 * - `EPIPE` / `ECONNRESET` — the consumer went away. The report has nowhere
 *   left to go, and refusing to exit 0 would turn a pager into a failure.
 * - Any other write error (`EIO`, `ENOSPC`, …) is a REAL failure and is
 *   re-thrown on the next tick, exactly as Node would have done — the guard
 *   must never swallow it into a success exit.
 */
let streamErrorGuardsInstalled = false;

export function installStreamErrorGuards(): void {
  if (streamErrorGuardsInstalled) {
    return;
  }
  streamErrorGuardsInstalled = true;

  const handleStreamError = (err: NodeJS.ErrnoException): void => {
    if (err && (err.code === 'EPIPE' || err.code === 'ECONNRESET')) {
      process.exitCode = EXIT_CODE_SUCCESS;
      process.exit(EXIT_CODE_SUCCESS);
    }
    process.nextTick(() => {
      throw err;
    });
  };

  process.stdout.on('error', handleStreamError);
  process.stderr.on('error', handleStreamError);
}
