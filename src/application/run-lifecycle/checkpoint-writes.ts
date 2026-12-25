import { ValidationError, PreFlightHaltError, InvalidTransitionError, STAGE_INITIALIZED, StateMachine, CleanRoomPolicy } from '../../domain';
import type { LifecycleModeRunner } from './types';

/**
 * Rolls back a checkpoint this invocation created when a refusal prevents the
 * first lifecycle leg from running (issue #554, AC4).
 *
 * The guards are the contract: only a refusal type, only a checkpoint that
 * still rehydrates at `INITIALIZED`, only when the repository path is exactly
 * that issue's task path, and only when `resetTask` exists. A legitimately
 * parked `INITIALIZED` checkpoint (created by an earlier invocation) is
 * protected by `createdNewCheckpoint` at the call site; this helper's other
 * guards catch a file that has since moved past INITIALIZED.
 */
export async function rollbackRefusedNewCheckpoint(runner: LifecycleModeRunner, err: unknown): Promise<void> {
  if (
    !(err instanceof ValidationError) &&
    !(err instanceof PreFlightHaltError) &&
    !(err instanceof InvalidTransitionError)
  ) {
    return;
  }
  if (typeof runner.stateRepo.resetTask !== 'function') return;
  if (typeof runner.stateRepo.forIssue !== 'function') return;
  try {
    const onDisk = await runner.stateRepo.load();
    if (!onDisk || onDisk.currentStage !== STAGE_INITIALIZED) return;
    const issue = onDisk.issue;
    if (typeof issue !== 'number' || !Number.isInteger(issue)) return;
    const taskRepo = runner.stateRepo.forIssue(issue);
    if (taskRepo.getStateFilePath() !== runner.stateRepo.getStateFilePath()) return;
    await runner.stateRepo.resetTask(issue);
  } catch {
    // Swallow: the refusal remains the operator's message.
  }
}

/**
 * Applies and persists a clean-room policy before mode dispatch (issue #614).
 * `--dry-run` keeps the policy in memory for previewed prompts but writes nothing.
 */
export async function applyCleanRoomPolicy(
  runner: LifecycleModeRunner,
  sm: StateMachine,
  cleanRoom: CleanRoomPolicy | null | undefined,
  dryRun?: boolean
): Promise<void> {
  if (!cleanRoom) return;
  const changed = sm.setCleanRoomPolicy(cleanRoom);
  if (changed && !dryRun) {
    await runner.stateRepo.save(sm.toSnapshot());
  }
}

/**
 * Shared checkpoint helper. A storage failure must never replace the lifecycle
 * diagnostic that triggered it (a read-only mount or full disk must not mask a
 * circuit-breaker trip or a quota halt).
 */
export async function persistCheckpoint(runner: LifecycleModeRunner, sm: StateMachine, dryRun?: boolean): Promise<void> {
  if (dryRun) {
    return;
  }
  try {
    await runner.stateRepo.save(sm.toSnapshot());
  } catch {
    // Non-fatal by design — the in-memory pause and the returned diagnostic stand.
  }
}
