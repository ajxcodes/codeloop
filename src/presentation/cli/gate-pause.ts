import { PersistedGatePause } from './types';
import { COMMIT_GATE_COMMAND, APPROVAL_GATE_COMMAND, RESUME_COMMAND } from './parsing';
import { StateMachineSnapshot, GATE_COMMIT, GATE_APPROVAL } from '../../domain';
import type { StateRepository } from '../../ports';

/**
 * The pause OBJECT a `human_gate` directive carries (issue #315, AC-7).
 *
 * A human gate is a wait on a person, not a persisted checkpoint pause, so
 * there is nothing to `resume`: `resumeCommand` is `null` and `pausedAt` is the
 * timestamp of the stage entry that opened the gate. Returning `null` instead
 * (the old behaviour) forced every consumer to special-case COMMIT.
 */
export function synthesiseHumanGatePause(
  action: { readonly currentStage: string; readonly humanSummary: string },
  pausedAt: string | null
): PersistedGatePause {
  return {
    gate: action.currentStage,
    pausedAt,
    resumeCommand: null,
    message: `Human gate at ${action.currentStage}: ${action.humanSummary}`
  };
}

/** The timestamp of the checkpoint's most recent history entry, or `null`. */
export function lastHistoryTimestamp(snapshot: StateMachineSnapshot | null | undefined): string | null {
  const history = snapshot?.history;
  if (!Array.isArray(history) || history.length === 0) {
    return null;
  }
  return history[history.length - 1]?.timestamp ?? null;
}

/**
 * Reads the persisted gate pause, or `null` when the pipeline is not paused.
 *
 * Never throws: a missing, unreadable or corrupt checkpoint must not take down a
 * command whose real job is to report state (issue #218 AC4).
 *
 * `snapshotOverride` lets a caller that has ALREADY resolved the authoritative
 * checkpoint hand that exact snapshot in, so the pause block cannot be read from
 * a different file than the header was built from (#226 D5). Omitted, the
 * behaviour is unchanged and the repository is read directly — which is why all
 * pre-existing call sites needed no edit.
 */
export async function readPersistedGatePause(
  stateRepo: StateRepository,
  snapshotOverride?: StateMachineSnapshot | null
): Promise<PersistedGatePause | null> {
  try {
    const snapshot = snapshotOverride !== undefined ? snapshotOverride : await stateRepo.load();
    const gate = snapshot?.pausedAtGate ?? null;
    if (!gate) {
      return null;
    }

    // Issue #315 (AC-7 / AC-13): the COMMIT gate is a HUMAN GATE, not a
    // resumable blocker. `run-review` persists `pausedAtGate: 'COMMIT'` so the
    // confirmation wait is measurable, but the operator's next step is
    // `codeloop commit --create-pr` — never `codeloop resume`. Presenting it as
    // a resumable pause printed a 🛑 "run codeloop resume" banner next to a
    // humanSummary that said "run codeloop commit --create-pr": two conflicting
    // next steps, one of them wrong. The pause stays (accounting), the resume
    // guidance goes.
    if (gate === GATE_COMMIT) {
      return {
        gate,
        pausedAt: snapshot?.pausedAtTimestamp ?? null,
        resumeCommand: null,
        message: `Pipeline rests at the ${gate} human gate. This is not a resumable blocker: run \`${COMMIT_GATE_COMMAND}\` (add \`--create-pr\` to open the delivery PR).`
      };
    }

    // Issue #362 (Finding 3): APPROVAL is the same human-gate class as COMMIT.
    // Entering APPROVAL persists `pausedAtGate: 'APPROVAL'`
    // (`transition-stage.ts`), and the persisted pause shadowed the synthesised
    // human-gate pause, so `next --json` returned a `humanSummary` saying "run
    // codeloop implement" beside a pause saying "run codeloop resume" — two
    // conflicting next steps, one of them wrong (the `resume` half of #315,
    // left unfixed). The pause stays (wait accounting — `resumeFromGate()`
    // banks `totalHumanWaitMs`), only the false guidance goes.
    if (gate === GATE_APPROVAL) {
      return {
        gate,
        pausedAt: snapshot?.pausedAtTimestamp ?? null,
        resumeCommand: null,
        message: `Pipeline rests at the ${gate} human gate. This is not a resumable blocker: once the plan is approved, run \`${APPROVAL_GATE_COMMAND}\` (or \`codeloop transition IMPLEMENT\`).`
      };
    }

    return {
      gate,
      pausedAt: snapshot?.pausedAtTimestamp ?? null,
      resumeCommand: RESUME_COMMAND,
      message: `Pipeline is paused at the ${gate} gate. Resolve the blocking condition, then run \`${RESUME_COMMAND}\`.`
    };
  } catch {
    return null;
  }
}
