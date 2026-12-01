import { PersistedPauseAdvisory } from './types';
import { StartPlanningResult } from '../start-planning';
import { formatDiscoveryParkAwaitingRca, StateMachine, QUOTA_RESUME_COMMAND } from '../../domain';
import type { LifecycleModeRunner } from './types';

/**
 * The DISCOVERY park message, naming the missing evidence and the paths that
 * were actually read (issues #283, #306). Falls back to the base note when
 * nothing is known.
 */
export function formatDiscoveryParkMessage(runner: LifecycleModeRunner,
  planResult?: StartPlanningResult | null,
  pausedAtGate?: string | null
): string {
  const evidence = planResult?.discoveryReportEvidence;
  return formatDiscoveryParkAwaitingRca(
    (evidence?.checkedPaths ?? []).join(', '),
    evidence?.missingEvidence ?? null,
    evidence?.evaluatedPath ?? null,
    pausedAtGate,
    // #339 (item 3): a title-rejected report gets the kind headline naming
    // the first line the gate saw, never the generic "does not yet contain
    // RCA evidence" claim its content disproves.
    evidence?.kindRejection ?? null
  );
}

/**
 * Builds the "you are resuming from a paused checkpoint" notice, or undefined
 * when the loaded checkpoint is not paused.
 *
 * Why this exists: `handleCircuitBreakerTrip` is only reachable from the
 * quality-gate retry path, `GetNextActionUseCase` never reads `pausedAtGate`,
 * and the CLI's `persistedHaltExitCode` only inspects the result of the run
 * that *just* happened. A breaker pause persisted by an earlier invocation was
 * therefore invisible — the next `codeloop plan` / `implement` / `yolo` / bare
 * run silently proceeded as if nothing had ever halted.
 *
 * Advisory by construction: this only *reports*, it never blocks and never
 * mutates state, so the documented resume path (`codeloop implement`) keeps
 * working and a fresh trip keeps its existing exit code.
 */
export function buildPersistedPauseAdvisory(runner: LifecycleModeRunner, sm: StateMachine): PersistedPauseAdvisory | undefined {
  const gate = sm.pausedAtGate;
  if (!gate) {
    return undefined;
  }

  const pausedAtTimestamp = sm.pausedAtTimestamp;
  const since = pausedAtTimestamp ? ` since ${pausedAtTimestamp}` : '';
  return {
    gate,
    pausedAtTimestamp,
    resumeCommand: QUOTA_RESUME_COMMAND,
    message:
      `Checkpoint is paused at the ${gate} gate${since}. ` +
      `Resolve the blocking condition, then run \`${QUOTA_RESUME_COMMAND}\` to clear the pause. ` +
      `Continuing anyway — this notice is advisory and nothing is lost.`
  };
}
