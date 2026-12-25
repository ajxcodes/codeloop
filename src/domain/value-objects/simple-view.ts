/**
 * codeloop - Plain-language four-step view (issue #576)
 *
 * Maps every internal lifecycle stage to exactly one of four client-facing
 * steps (Study -> Build -> Check -> Ready) and derives the one-sentence
 * status and flags CodeDeck Simple mode renders. Pure domain value object:
 * no filesystem, child processes, or network I/O.
 */

import {
  STAGE_APPROVAL,
  STAGE_AWAIT_CI,
  STAGE_COMMIT,
  STAGE_COMPLETED,
  STAGE_DISCOVERY,
  STAGE_IMPLEMENT,
  STAGE_INGEST,
  STAGE_INITIALIZED,
  STAGE_INTERVIEW,
  STAGE_PLAN,
  STAGE_QUALITY_GATE,
  STAGE_REVIEW,
  STAGE_TRIAGE,
  StageName
} from '../lifecycle-stages';
import { MODE_YOLO } from '../execution-modes';
import { GATE_AWAIT_CI } from '../gate-verdicts';

export const SIMPLE_STEPS = Object.freeze(['Study', 'Build', 'Check', 'Ready'] as const);

export type SimpleStepName = (typeof SIMPLE_STEPS)[number];

export type SimpleStepState = 'done' | 'current' | 'upcoming';

export interface SimpleStepView {
  readonly name: SimpleStepName;
  readonly state: SimpleStepState;
}

/**
 * The single source of truth for stage -> step. Typed as a full Record over
 * `StageName` so adding a stage without mapping it fails typecheck; a runtime
 * test pins exact key coverage.
 */
export const STAGE_TO_SIMPLE_STEP: Readonly<Record<StageName, SimpleStepName>> = Object.freeze({
  [STAGE_INITIALIZED]: 'Study',
  [STAGE_INGEST]: 'Study',
  [STAGE_DISCOVERY]: 'Study',
  [STAGE_INTERVIEW]: 'Study',
  [STAGE_PLAN]: 'Study',
  [STAGE_APPROVAL]: 'Study',
  [STAGE_IMPLEMENT]: 'Build',
  [STAGE_QUALITY_GATE]: 'Check',
  [STAGE_REVIEW]: 'Check',
  [STAGE_AWAIT_CI]: 'Check',
  [STAGE_TRIAGE]: 'Check',
  [STAGE_COMMIT]: 'Ready',
  [STAGE_COMPLETED]: 'Ready'
});

/** Maps a stage name to its plain step; unknown strings fail safe to Study. */
export function simpleStepForStage(stage: string): SimpleStepName {
  const mapped = (STAGE_TO_SIMPLE_STEP as Readonly<Record<string, SimpleStepName>>)[stage];
  return mapped ?? 'Study';
}

/** Returns all four ordered steps with exactly one `current`. */
export function buildSimpleSteps(current: SimpleStepName): readonly SimpleStepView[] {
  const currentIndex = SIMPLE_STEPS.indexOf(current);
  return SIMPLE_STEPS.map((name, index) => ({
    name,
    state: index < currentIndex ? 'done' : index === currentIndex ? 'current' : 'upcoming'
  }));
}

export interface SimpleViewInput {
  readonly stage: string;
  readonly mode?: string | null;
  readonly pausedAtGate?: string | null;
  readonly ciWatchStatus?: string | null;
  readonly hasPendingTriageProposal?: boolean;
  readonly actionType?: string | null;
  readonly interviewAnswered?: boolean | null;
}

export interface SimpleView {
  readonly step: SimpleStepName;
  readonly steps: readonly SimpleStepView[];
  readonly status: string;
  readonly waitingOnYou: boolean;
  readonly flag: string | null;
  readonly flags: readonly string[];
}

/**
 * Pure snapshot human-gate rules (used by `status --simple`). `next --simple`
 * uses the directive's authoritative `actionType` instead.
 */
export function isSnapshotHumanGate(input: SimpleViewInput): boolean {
  const pausedAtGate =
    typeof input.pausedAtGate === 'string' ? input.pausedAtGate.trim() : '';
  if (pausedAtGate.length > 0) {
    return true;
  }
  switch (input.stage) {
    case STAGE_APPROVAL:
      return input.mode !== MODE_YOLO;
    case STAGE_COMMIT:
      return true;
    case STAGE_TRIAGE:
      return true;
    case STAGE_AWAIT_CI:
      return input.ciWatchStatus === 'failed' || input.pausedAtGate === GATE_AWAIT_CI;
    case STAGE_INTERVIEW:
      return input.interviewAnswered !== true;
    default:
      return false;
  }
}

function buildStatusSentence(
  stage: string,
  waitingOnYou: boolean,
  ciWatchStatus: string | null | undefined
): string {
  const step = simpleStepForStage(stage);
  if (step === 'Study') {
    if (waitingOnYou) {
      if (stage === STAGE_APPROVAL) {
        return 'Waiting on you to approve the plan.';
      }
      if (stage === STAGE_INTERVIEW) {
        return 'Waiting on you to answer the interview questions.';
      }
      return 'Waiting on you to continue the study step.';
    }
    return 'Studying the task and its plan.';
  }
  if (step === 'Build') {
    return waitingOnYou ? 'Waiting on you to unblock implementation.' : 'Building the change.';
  }
  if (step === 'Ready') {
    if (stage === STAGE_COMPLETED) {
      return 'Done — the change is complete.';
    }
    if (stage === STAGE_COMMIT) {
      return 'Waiting on you to commit and deliver the change.';
    }
    return 'The change is ready for delivery.';
  }
  if (stage === STAGE_AWAIT_CI) {
    if (ciWatchStatus === 'failed') {
      return waitingOnYou
        ? 'Waiting on you to decide whether to enter triage.'
        : 'The CI checks failed; waiting on you to decide what to do next.';
    }
    if (waitingOnYou) {
      return 'Waiting on you to continue after the CI watch.';
    }
    return 'Waiting on CI to finish.';
  }
  if (stage === STAGE_TRIAGE) {
    return 'Waiting on you to review the triage feedback.';
  }
  if (stage === STAGE_QUALITY_GATE) {
    return waitingOnYou
      ? 'Waiting on you to unblock the quality gate.'
      : 'Checking the quality gate results.';
  }
  if (stage === STAGE_REVIEW) {
    return waitingOnYou ? 'Waiting on you to review the feedback.' : 'Reviewing the change.';
  }
  return waitingOnYou ? 'Waiting on you to continue the check step.' : 'Checking the change.';
}

export function buildSimpleView(input: SimpleViewInput): SimpleView {
  const step = simpleStepForStage(input.stage);
  const steps = buildSimpleSteps(step);
  const explicitAction = input.actionType !== undefined && input.actionType !== null;
  const waitingOnYou = explicitAction
    ? input.actionType === 'human_gate' || input.stage === STAGE_TRIAGE
    : isSnapshotHumanGate(input) || input.stage === STAGE_TRIAGE;

  const flags: string[] = [];
  if (waitingOnYou) {
    flags.push('waiting on you');
  }
  if (input.stage === STAGE_AWAIT_CI) {
    if (input.ciWatchStatus === 'failed') {
      flags.push('CI failed');
    } else {
      flags.push('waiting on CI');
    }
  }
  const flag = flags.length > 0 ? flags[0] : null;
  const status = buildStatusSentence(input.stage, waitingOnYou, input.ciWatchStatus);

  return {
    step,
    steps,
    status,
    waitingOnYou,
    flag,
    flags
  };
}
