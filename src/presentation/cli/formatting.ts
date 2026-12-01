import { NOTE_VERDICT_INPUT_MISSING, LABEL_DISMISS_THREADS, NOTE_DISMISS_ALREADY_ANSWERED, LABEL_DISMISS_CONVERSATION, NOTE_DISMISS_DUPLICATE_FEEDBACK, NOTE_DISMISS_OWN_REPLY, NOTE_DISMISS_PRIOR_ANSWER, LABEL_DISMISS_SURFACES, LABEL_DISMISS_NO_SURFACE, LABEL_DISMISS_FAILURES, DISMISS_FAILURE_DETAIL_LIMIT, DISMISS_OUTCOME_REFUSED, NOTE_DISMISS_NOTHING, DISMISS_OUTCOME_NOTHING, DISMISS_OUTCOME_COMPLETE, DISMISS_OUTCOME_PARTIAL, DISMISS_OUTCOME_FAILED, NOTE_DISMISS_NOTHING_HANDLED } from '../../domain';
import { ColorStream, STAGE_COLOR_CODES, paint } from '../color-policy';
import { TriageDismissReport, TriageRefusal, dismissalPerformed } from '../../application';

/**
 * Renders the diagnostic for a verdict flag that carried no value
 * (issue #269, R1).
 *
 * The message names the offending flag and states the two facts the operator
 * needs: NOTHING was recorded, and the review did NOT run (so the pipeline
 * was not advanced by a verdict the reviewer never gave).
 */
export function formatVerdictInputMissing(flag: string, hint: string): string {
  return NOTE_VERDICT_INPUT_MISSING.replace('{flag}', flag).replace('{hint}', hint);
}

/**
 * The stage badge, coloured through the ONE colour policy (#339 items 8/9).
 *
 * `opts` exists so tests (and only tests) can inject a stream/env pair; the
 * production call sites pass nothing and get `(process.stdout, process.env)` —
 * piped output, `NO_COLOR` and `TERM=dumb` therefore all render plain, and a
 * TTY-attached render keeps its colour. When colour is off NO escape AND NO
 * reset byte is emitted (the old code always appended the reset sequence).
 */
export function formatStageBadge(
  stage: string,
  opts?: { readonly stream?: ColorStream; readonly env?: NodeJS.ProcessEnv }
): string {
  const code = STAGE_COLOR_CODES[stage];
  return code ? paint(code, `[${stage}]`, opts?.stream, opts?.env) : `[${stage}]`;
}

/**
 * Renders what the dismissal route really achieved.
 *
 * A dismissal that replied to 7 of 28 threads is NOT a dismissal, so it must
 * never be rendered with the same unqualified success line as a complete one.
 * A dismissal that handled nothing at all is not a dismissal either — it ran,
 * dismissed nothing, and must say so. It still reports its counters: a run
 * over an already-dismissed PR replied to nothing BECAUSE everything was
 * already answered, and the operator must be able to see that.
 */
/**
 * The indented count and failure lines of a dismissal report (#336).
 *
 * ONE source for both renderers: the success renderer and the refusal
 * renderer must never disagree about what a run achieved — a refusal that
 * hides the failures that caused it is the same class of lie as the phantom
 * dismissal.
 */
export function dismissCountLines(report: TriageDismissReport): string[] {
  const threadFailures = report.failures.filter((f) => f.scope === 'thread').length;
  const conversationFailures = report.failures.filter((f) => f.scope === 'conversation').length;

  const lines = [
    `${LABEL_DISMISS_THREADS}  : ${report.threadsReplied} replied, ${report.threadsResolved} resolved, ${report.threadsSkipped} skipped (${NOTE_DISMISS_ALREADY_ANSWERED}), ${threadFailures} failed`,
    `${LABEL_DISMISS_CONVERSATION} : ${report.conversationsReplied} replied, ${report.conversationsSkipped} skipped (${report.conversationsAlreadyAnswered} ${NOTE_DISMISS_ALREADY_ANSWERED}, ${report.conversationsDuplicate} ${NOTE_DISMISS_DUPLICATE_FEEDBACK}), ${report.conversationsIgnored} ignored (${NOTE_DISMISS_OWN_REPLY}), ${report.conversationsPriorAnswers} ignored (${NOTE_DISMISS_PRIOR_ANSWER}), ${conversationFailures} failed`,
    `${LABEL_DISMISS_SURFACES}       : ${report.surfaces.length > 0 ? report.surfaces.join(', ') : LABEL_DISMISS_NO_SURFACE}`
  ];

  if (report.failures.length > 0) {
    lines.push(`${LABEL_DISMISS_FAILURES}        : ${report.failures.length}`);
    const shown = report.failures.slice(0, DISMISS_FAILURE_DETAIL_LIMIT);
    for (const failure of shown) {
      lines.push(`  - ${failure.scope} ${failure.target}: ${failure.error}`);
    }
    if (report.failures.length > shown.length) {
      lines.push(`  - ... and ${report.failures.length - shown.length} more failure(s)`);
    }
  }

  return lines;
}

/**
 * Renders a REFUSED dismissal, or the dry run that predicts one (#336).
 *
 * The refusal is printed to stdout, like the rest of the triage report: the
 * banner and the fetched comments are already there, and splitting one report
 * across two streams makes the ordering unpredictable. The exit code is the
 * machine signal.
 */
export function printTriageRefusal(
  refusal: TriageRefusal,
  dismissal?: TriageDismissReport,
  dryRun = false
): void {
  const prefix = dryRun ? '[dry-run] ' : '';
  console.log(`${prefix}✗ Triage Action : ${DISMISS_OUTCOME_REFUSED} — ${refusal.reason}`);
  if (dismissal) {
    for (const line of dismissCountLines(dismissal)) {
      console.log(`  ${line}`);
    }
  }
}

export function printTriageDismissOutcome(report?: TriageDismissReport): void {
  if (!report || !report.attempted) {
    const reason = report?.skippedReason ?? NOTE_DISMISS_NOTHING;
    console.log(`⚠ Triage Action : ${DISMISS_OUTCOME_NOTHING} — ${reason}`);
    return;
  }

  // The ONE definition of "performed" (#336): the use case refuses a
  // zero-item dismissal with the same computation, so the refusal and this
  // rendering cannot disagree.
  const performed = dismissalPerformed(report);

  // The dismissal ran, but it replied to nothing, resolved nothing and
  // answered nothing. Whatever the failure count says, a dismissal that
  // handled zero items is not a dismissal, so it never wears the unqualified
  // success line.
  const nothingHandled = performed === 0 && report.failures.length === 0;

  let badge = '✓';
  let outcome: string = DISMISS_OUTCOME_COMPLETE;
  if (nothingHandled) {
    badge = '⚠';
    outcome = DISMISS_OUTCOME_NOTHING;
  } else if (report.failures.length > 0) {
    outcome = performed > 0 ? DISMISS_OUTCOME_PARTIAL : DISMISS_OUTCOME_FAILED;
    badge = performed > 0 ? '⚠' : '✗';
  }

  if (nothingHandled) {
    console.log(`${badge} Triage Action : ${outcome} — ${NOTE_DISMISS_NOTHING_HANDLED}`);
  } else {
    console.log(`${badge} Triage Action : ${outcome}`);
  }
  for (const line of dismissCountLines(report)) {
    console.log(`  ${line}`);
  }
}
