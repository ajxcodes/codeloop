import { SmokeCheck, SmokeFailure } from './types';
import { SMOKE_CHECK_MARKER_PREFIX, SMOKE_CHECK_MARKER_SUFFIX } from './constants';
import { FAIL_WORD } from './patterns';

/**
 * Builds the single script the gate executes. `set -e` only: a protocol may
 * legitimately read an optional variable, so `-u` is deliberately absent.
 */
export function renderSmokeScript(found: boolean, checks: readonly SmokeCheck[]): string | null {
  if (!found || checks.length === 0) return null;

  const lines: string[] = ['set -e'];
  for (const check of checks) {
    lines.push(
      `printf '%s\\n' '${SMOKE_CHECK_MARKER_PREFIX}${check.index}${SMOKE_CHECK_MARKER_SUFFIX}'`
    );
    lines.push(check.body);
    lines.push('');
  }
  return `${lines.join('\n')}\n`;
}

/** Attributes a non-zero exit to the last check whose marker was printed. */
export function attributeSmokeFailure(checks: readonly SmokeCheck[], combinedOutput: string | null): SmokeFailure | null {
  if (!combinedOutput) return null;

  const markerPattern = new RegExp(
    `${SMOKE_CHECK_MARKER_PREFIX}(\\d+)${SMOKE_CHECK_MARKER_SUFFIX}`,
    'g'
  );
  let lastIndex: number | null = null;
  let match: RegExpExecArray | null;
  while ((match = markerPattern.exec(combinedOutput)) !== null) {
    lastIndex = Number(match[1]);
  }
  if (lastIndex === null) return null;

  const check = checks.find((candidate) => candidate.index === lastIndex);
  if (!check) return null;

  const failLine =
    combinedOutput
      .split('\n')
      .map((line) => line.trim())
      .find((line) => FAIL_WORD.test(line)) ?? null;

  return {
    checkIndex: check.index,
    label: check.label,
    planLine: check.planLine,
    failLine
  };
}
