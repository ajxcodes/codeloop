/**
 * codeloop - CLI rendering helpers for the plain-language four-step view
 * (issue #576).
 */

import type { SimpleView } from '../../domain';

/** Renders the compact Step / Status / Flag lines for `status --simple` and `next --simple`. */
export function renderSimpleViewLines(view: SimpleView): string[] {
  const steps = view.steps
    .map((step) => (step.state === 'current' ? `[${step.name}]` : `${step.name} (${step.state})`))
    .join(' → ');
  const lines: string[] = [`Steps : ${steps}`, `Step : ${view.step}`, `Status: ${view.status}`];
  for (const flag of view.flags) {
    lines.push(`Flag : ${flag}`);
  }
  return lines;
}

/** Returns the additive JSON shape for `--json --simple` surfaces. */
export function simpleViewJson(view: SimpleView): SimpleView {
  return {
    step: view.step,
    steps: view.steps.map((step) => ({ name: step.name, state: step.state })),
    status: view.status,
    waitingOnYou: view.waitingOnYou,
    flag: view.flag,
    flags: [...view.flags]
  };
}
