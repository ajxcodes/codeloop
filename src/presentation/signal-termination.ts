/**
 * codeloop - passive-termination report (issue #542)
 *
 * Presentation-layer only: the application policy decides WHAT happens, and
 * this module renders the operator-facing sentence. It is a pure string
 * builder (no imports) so the wording is unit-testable byte-for-byte.
 *
 * The report exists because the pre-#542 handler printed only
 * `[SIGTERM] Received emergency termination signal. Invoking abort protocol...`
 * and then ran a destructive teardown. A caller-imposed timeout now says what
 * it preserved, where the checkpoint lives, and how to resume.
 */

export interface PreservedTerminationInput {
  readonly signal: string;
  readonly stage: string | null;
  readonly checkpointPath: string;
  readonly worktreePath: string | null;
  readonly resumeCommand: string | null;
  readonly abortCommand: string | null;
}

const HEADER = 'External termination — abort protocol NOT run; checkpoint preserved.';

function reportLine(label: string, value: string): string {
  return `  ${label.padEnd(11)}: ${value}`;
}

/**
 * Renders the preserved-termination report. A leading blank line separates it
 * from the command's own output; the trailing newline terminates the last
 * line. `resume` / `abort` are omitted when the caller has no command for them.
 */
export function formatPreservedTermination(input: PreservedTerminationInput): string {
  const lines: string[] = [
    '',
    `[${input.signal}] ${HEADER}`,
    reportLine(
      'checkpoint',
      input.stage === null
        ? `none recorded (${input.checkpointPath})`
        : `${input.stage} (${input.checkpointPath})`
    ),
    reportLine(
      'worktree',
      input.worktreePath === null
        ? 'none recorded'
        : `${input.worktreePath} (left intact: no stash, no quarantine)`
    )
  ];

  if (input.resumeCommand !== null) {
    lines.push(reportLine('resume', input.resumeCommand));
  }
  if (input.abortCommand !== null) {
    lines.push(reportLine('abort', input.abortCommand));
  }

  return `${lines.join('\n')}\n`;
}
