/**
 * codeloop - Run evidence primitives (issue #284)
 *
 * ONE derivation for a stage duration, used by every writer of the CodeLoop
 * Summary.
 *
 * The defect this module exists to stop is that a duration was recomputed from
 * whatever happened to be lying around: the gap between two history timestamps,
 * with the CUMULATIVE human wait subtracted from it. That printed an hour of
 * human idle time as stage work (`50m 39s` for a review) and printed real work
 * as `0s` (a minutes-long implementation interval clamped to zero because a
 * previous gate had banked more wait than the interval was long).
 *
 * The rule (I-2): a duration is printed only when it is attributable to the
 * stage named on the row. Human wait is never attributed to a stage except the
 * human gate that consumed it. When there is no measurement, print `-`.
 *
 * Pure domain: no I/O, no clock, no environment.
 */

import { StateHistoryEntry } from '../entities/state-machine';
import {
  DURATION_NOT_RECORDED, HUMAN_WAIT_GATES, MS_PER_SECOND, SECONDS_PER_MINUTE } from '../vocabulary';
import { StageName, STAGE_PLAN } from '../lifecycle-stages';
/**
 * Formats a measured millisecond duration as the summary's `1m 24s` / `16s`
 * shape.
 *
 * A value that is not a finite, non-negative number is NOT a duration: it is
 * `-`. Printing `NaNs` or `0s` for an unmeasurable interval is how the summary
 * lied in the first place.
 */
export function formatStageDuration(ms: number): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) {
    return DURATION_NOT_RECORDED;
  }
  const totalSeconds = Math.round(ms / MS_PER_SECOND);
  const minutes = Math.floor(totalSeconds / SECONDS_PER_MINUTE);
  const seconds = totalSeconds % SECONDS_PER_MINUTE;
  if (minutes > 0) {
    return `${minutes}m ${seconds}s`;
  }
  return `${seconds}s`;
}

/**
 * The wall-clock window attributable to `stage`, or `null` when it cannot be
 * measured.
 *
 * Measurable ONLY when the stage's own history entry is the penultimate entry:
 * the interval runs from entering the stage to the transition that left it.
 * A stage entry that is the FINAL entry has not ended yet, and one followed by
 * more than one later entry belongs to a round the machine has already left —
 * reporting its window would attribute someone else's interval to this row
 * (the re-review case).
 */
export function measureStageWindowMs(
  history: readonly StateHistoryEntry[],
  stage: StageName
): number | null {
  if (!Array.isArray(history) || history.length < 2) {
    return null;
  }
  const finalIndex = history.length - 1;
  let stageIndex = -1;
  for (let index = finalIndex; index >= 0; index -= 1) {
    if (history[index]?.stage === stage) {
      stageIndex = index;
      break;
    }
  }
  if (stageIndex < 0 || stageIndex !== finalIndex - 1) {
    return null;
  }
  const startMs = new Date(history[stageIndex].timestamp).getTime();
  const endMs = new Date(history[finalIndex].timestamp).getTime();
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
    return null;
  }
  return Math.max(0, endMs - startMs);
}

/**
 * The duration cell for a summary row.
 *
 * Precedence:
 * 1. A duration the stage measured about ITSELF (`stageDurationMs`) wins — the
 *    stage that performed the work is the authority on how long it took.
 * 2. Otherwise the measured history window minus the human wait consumed by
 *    THIS transition (`humanWaitMs`, never the cumulative total).
 * 3. Otherwise `-`.
 *
 * A human-wait gate row has no work of its own: `transition-stage` maps
 * `APPROVAL` onto the `Plan Review` row, whose number belongs to the gate that
 * consumed the wait. Without a self-measurement it must keep whatever the work
 * stage wrote, so the answer is `-` (callers use `undefined` to mean "leave the
 * cell alone").
 */
export function deriveStageDuration(
  history: readonly StateHistoryEntry[],
  stage: StageName,
  options: { readonly stageDurationMs?: number | null; readonly humanWaitMs?: number | null } = {}
): string {
  const measured = options.stageDurationMs ?? null;
  if (typeof measured === 'number' && Number.isFinite(measured) && measured >= 0) {
    return formatStageDuration(measured);
  }

  if (isHumanWaitStage(stage)) {
    return DURATION_NOT_RECORDED;
  }

  const window = measureStageWindowMs(history, stage);
  if (window === null) {
    return DURATION_NOT_RECORDED;
  }

  const waitMs =
    typeof options.humanWaitMs === 'number' && Number.isFinite(options.humanWaitMs) && options.humanWaitMs > 0
      ? options.humanWaitMs
      : 0;

  return formatStageDuration(Math.max(0, window - waitMs));
}

/** True when `stage` is a gate a human has to answer. */
export function isHumanWaitStage(stage: string): boolean {
  return HUMAN_WAIT_GATES.includes(stage);
}

/**
 * How many times `stage` has been ENTERED, i.e. which round the checkpoint is
 * in (issue #376, AC14/AC15).
 *
 * `0` means the stage was never entered at all — the caller must SKIP the row
 * rather than write `(round 0)`. This is the generic form of
 * `resolveGateRound` (`gate-result-report.ts`), which clamps to `1` because a
 * gate report is filed even when the history has no QUALITY_GATE entry; a
 * summary row has no such excuse, so the honest answer is `0`.
 */
export function resolveStageRound(
  history: readonly { readonly stage?: string }[] | null | undefined,
  stage: string
): number {
  const entries = Array.isArray(history) ? history : [];
  return entries.filter((entry) => entry.stage === stage).length;
}

/**
 * The summary cell for a stage that ran OUT OF PROCESS and measured itself
 * (issue #325.3, AC-18; the transport field is `gateReportedDurationMs` after
 * issue #315 AC-15).
 *
 * The row used to print the gate's self-timer with no label, so
 * `1m 9s` looked like the stage's wall clock while the checkpoint's window was
 * `2m 57s` — the difference being agent start-up the gate never self-reports.
 * The cell now names the clock it shows; when the wall window is measurable the
 * reader can see both.
 */
export function formatGateReportedDuration(
  reportedMs: number,
  wallMs?: number | null
): string {
  if (typeof reportedMs !== 'number' || !Number.isFinite(reportedMs) || reportedMs < 0) {
    return DURATION_NOT_RECORDED;
  }
  const reported = formatStageDuration(reportedMs);
  if (typeof wallMs === 'number' && Number.isFinite(wallMs) && wallMs >= 0) {
    return `${reported} (gate-reported; ${formatStageDuration(wallMs)} wall)`;
  }
  return `${reported} (gate-reported)`;
}

/**
 * The human wait consumed by THIS transition.
 *
 * `totalHumanWaitMs` after minus before the resume. The cumulative total minus
 * an interval is meaningless: it is a running bank across the whole run, and
 * subtracting it from one stage's window clamped real work to `0s`.
 */
export function consumedHumanWaitMs(before: number, after: number): number {
  if (!Number.isFinite(before) || !Number.isFinite(after)) {
    return 0;
  }
  return Math.max(0, after - before);
}

/** The dispatch really recorded on a stage history entry (issue #525, #490). */
export interface StageDispatchRecord {
  readonly role: string;
  readonly model: string;
  readonly dispatchedAt: string;
}

/**
 * The dispatch stamped on the `round`-th (1-based) entry for `stage`, or
 * `null` when that entry never dispatched a subagent.
 *
 * 1-based rounds match `resolveStageRound`. A malformed or absent history is
 * empty, never a throw: this is a reader of recorded evidence, not a guard.
 */
export function resolveStageDispatch(
  history:
    | readonly { readonly stage?: string; readonly metadata?: Record<string, unknown> }[]
    | null
    | undefined,
  stage: string,
  round: number
): StageDispatchRecord | null {
  const entries = Array.isArray(history) ? history.filter((entry) => entry?.stage === stage) : [];
  const index = Math.trunc(round) - 1;
  if (!Number.isFinite(index) || index < 0 || index >= entries.length) {
    return null;
  }
  const metadata = entries[index].metadata;
  if (!metadata || typeof metadata !== 'object') {
    return null;
  }
  const role = metadata.dispatchedRole;
  const model = metadata.dispatchedModel;
  const dispatchedAt = metadata.dispatchedAt;
  if (typeof role !== 'string' || typeof model !== 'string' || typeof dispatchedAt !== 'string') {
    return null;
  }
  return { role, model, dispatchedAt };
}

/** One PLAN entry after the initial one, as the summary reports it (issue #525). */
export interface PlanRevisionRecord {
  /** The PLAN round this entry started (1-based, matching `resolveStageRound`). */
  readonly round: number;
  readonly timestamp: string;
  readonly enteredFrom: string | null;
  readonly dispatched: boolean;
  readonly note: string | null;
}

/**
 * One record per PLAN entry AFTER the first (issue #525, #456).
 *
 * `resolveStageRound(history, STAGE_PLAN) - 1 === collectPlanRevisions(history).length`,
 * so this is the same fact the revision counter records, seen from history.
 * Total: a null or malformed history yields `[]`.
 */
export function collectPlanRevisions(
  history:
    | readonly { readonly stage?: string; readonly timestamp?: string; readonly metadata?: Record<string, unknown> }[]
    | null
    | undefined
): PlanRevisionRecord[] {
  const entries = Array.isArray(history) ? history : [];
  const revisions: PlanRevisionRecord[] = [];
  let planEntryCount = 0;
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (entry?.stage !== STAGE_PLAN) continue;
    planEntryCount += 1;
    if (planEntryCount === 1) continue;
    const metadata =
      entry.metadata && typeof entry.metadata === 'object' ? entry.metadata : {};
    const previous = index > 0 ? entries[index - 1] : null;
    revisions.push({
      round: planEntryCount,
      timestamp: typeof entry.timestamp === 'string' ? entry.timestamp : '',
      enteredFrom: previous && typeof previous.stage === 'string' ? previous.stage : null,
      dispatched: typeof metadata.dispatchedRole === 'string',
      note: typeof metadata.note === 'string' ? metadata.note : null
    });
  }
  return revisions;
}
