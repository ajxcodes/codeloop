/**
 * codeloop - Commit body drafting (issue #522, finding 4)
 *
 * The commit gate used to draft a SUBJECT-only message, so `--create-pr`
 * published exactly `Closes #N` — no summary, no test evidence, no verification
 * record. The information already exists in the run: the approved plan and its
 * Test Register, plus the gate and review verdicts recorded in the checkpoint
 * history. This module turns those sources into one bounded markdown body.
 *
 * Emission contract (the plan's §2.5): a body exists only when the plan itself
 * contributes a summary paragraph or a Test Register row. Gate/review lines are
 * appended TO that body, never used on their own, so a legacy run (or a
 * template-only plan) still publishes the bare `Closes #N`. Each heading is
 * emitted only when its section has content — never an empty header.
 *
 * Purity: no I/O, no Node built-ins. Imports only sibling domain value objects.
 */

import { isFence, parseHeading } from './markdown';
import { readTestRegister } from './test-register';

export interface CommitBodySources {
  readonly planContent: string | null;
  readonly history: readonly { readonly metadata?: Record<string, unknown> }[];
}

/** `## Summary`, `## Context & Objectives`, `## Overview` — in any casing. */
const SUMMARY_HEADING = /summary|context\s*(?:&|and)\s*objectives|overview/i;

/** The `- **<label>:** value` bullet fallback for a plan with no prose block. */
const SUMMARY_BULLET =
  /^\s*-\s+\*\*(?:Feature Overview|Summary|Overview|Objective|Goal|Problem):\*\*\s*(.*)$/i;

/** A paragraph line may not start with markdown structure. */
const PROSE_EXCLUDED_PREFIXES: readonly string[] = ['#', '-', '|', '>', '**'];

const SUMMARY_MAX_LENGTH = 400;
const TEST_EVIDENCE_MAX_ROWS = 8;
const TEST_TITLE_MAX_LENGTH = 80;

/** Collapses all whitespace runs to single spaces and trims the edges. */
function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** Collapses and caps `text` at `max`, preferring a word boundary. */
function capOnWordBoundary(text: string, max: number): string {
  const collapsed = collapse(text);
  if (collapsed.length <= max) return collapsed;
  const cut = collapsed.slice(0, max);
  const lastSpace = cut.lastIndexOf(' ');
  return (lastSpace > 0 ? cut.slice(0, lastSpace) : cut).trim();
}

/** A line that carries prose: not blank, not a heading, bullet, table, quote, bold marker or fence. */
function isProseLine(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length === 0) return false;
  if (isFence(line)) return false;
  return !PROSE_EXCLUDED_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

/**
 * The first paragraph made only of prose lines at or after `startIndex`.
 *
 * A heading, a non-prose block or a blank line ends the paragraph. In
 * `skipHeadings` mode (the document-level fallback) headings and non-prose
 * blocks are skipped instead, so the first prose paragraph after the H1 wins.
 */
function firstParagraph(
  lines: readonly string[],
  startIndex: number,
  skipHeadings: boolean
): string | null {
  const collected: string[] = [];
  let fence = false;

  for (let index = startIndex; index < lines.length; index += 1) {
    const line = lines[index];
    if (isFence(line)) {
      if (collected.length > 0) break;
      fence = !fence;
      continue;
    }
    if (fence) continue;

    if (parseHeading(line)) {
      if (collected.length > 0 || !skipHeadings) break;
      continue;
    }

    if (line.trim().length === 0) {
      if (collected.length > 0) break;
      continue;
    }

    if (!isProseLine(line)) {
      if (collected.length > 0) break;
      if (!skipHeadings) return null;
      continue;
    }

    collected.push(line.trim());
  }

  return collected.length > 0 ? collapse(collected.join(' ')) : null;
}

/** The line after the first `##`–`####` Summary/Context/Overview heading, or null. */
function summaryHeadingEnd(lines: readonly string[]): number | null {
  let fence = false;
  for (let index = 0; index < lines.length; index += 1) {
    if (isFence(lines[index])) {
      fence = !fence;
      continue;
    }
    if (fence) continue;
    const heading = parseHeading(lines[index]);
    if (heading && heading.level >= 2 && heading.level <= 4 && SUMMARY_HEADING.test(heading.text)) {
      return index + 1;
    }
  }
  return null;
}

/** The line after the document's first level-1 heading, or null. */
function firstHeadingEnd(lines: readonly string[]): number | null {
  let fence = false;
  for (let index = 0; index < lines.length; index += 1) {
    if (isFence(lines[index])) {
      fence = !fence;
      continue;
    }
    if (fence) continue;
    const heading = parseHeading(lines[index]);
    if (heading && heading.level === 1) return index + 1;
  }
  return null;
}

/** The first `- **Feature Overview:** value` bullet with a non-empty value. */
function firstSummaryBullet(lines: readonly string[]): string | null {
  let fence = false;
  for (const line of lines) {
    if (isFence(line)) {
      fence = !fence;
      continue;
    }
    if (fence) continue;
    const match = SUMMARY_BULLET.exec(line);
    if (match && match[1].trim().length > 0) return match[1].trim();
  }
  return null;
}

/**
 * The plan's summary paragraph, collapsed and capped at 400 characters.
 *
 * Order: the Summary/Context/Overview section's first prose paragraph; then the
 * document's first prose paragraph after the H1; then the first labelled
 * summary bullet with a value. Anything else is `null`.
 */
export function extractPlanSummary(planContent: string | null | undefined): string | null {
  if (!planContent || typeof planContent !== 'string') return null;
  const lines = planContent.split('\n');

  const sectionStart = summaryHeadingEnd(lines);
  if (sectionStart !== null) {
    const paragraph = firstParagraph(lines, sectionStart, false);
    if (paragraph) return capOnWordBoundary(paragraph, SUMMARY_MAX_LENGTH);
  }

  const documentStart = firstHeadingEnd(lines);
  if (documentStart !== null) {
    const paragraph = firstParagraph(lines, documentStart, true);
    if (paragraph) return capOnWordBoundary(paragraph, SUMMARY_MAX_LENGTH);
  }

  const bullet = firstSummaryBullet(lines);
  return bullet ? capOnWordBoundary(bullet, SUMMARY_MAX_LENGTH) : null;
}

/** One Test Register row: its pinned reference, or its first `Asserts:` literal. */
function describeRow(row: {
  readonly pins: { readonly path: string; readonly title: string } | null;
  readonly newTest: { readonly path: string; readonly title: string } | null;
  readonly asserts: readonly string[];
}): string {
  const reference = row.pins ?? row.newTest;
  if (reference) {
    return `${reference.path} :: ${capOnWordBoundary(reference.title, TEST_TITLE_MAX_LENGTH)}`;
  }
  if (row.asserts.length > 0) {
    return capOnWordBoundary(row.asserts[0], TEST_TITLE_MAX_LENGTH);
  }
  return '';
}

/** The `## Test Evidence` lines: at most eight rows, then a remainder marker. */
function testEvidenceLines(planContent: string | null): string[] {
  const rows = readTestRegister(planContent).rows;
  if (rows.length === 0) return [];

  const lines = rows.slice(0, TEST_EVIDENCE_MAX_ROWS).map((row) => {
    const description = describeRow(row);
    return description ? `- ${row.id}: ${description}` : `- ${row.id}`;
  });
  if (rows.length > TEST_EVIDENCE_MAX_ROWS) {
    lines.push(`- (+${rows.length - TEST_EVIDENCE_MAX_ROWS} more rows in the plan)`);
  }
  return lines;
}

/** The newest history entry whose `metadata[key]` is a non-empty string. */
function newestString(
  history: readonly { readonly metadata?: Record<string, unknown> }[],
  key: string
): { readonly value: string; readonly metadata: Record<string, unknown> } | null {
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const metadata = history[index]?.metadata;
    if (!metadata || typeof metadata !== 'object') continue;
    const value = metadata[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      return { value: value.trim(), metadata };
    }
  }
  return null;
}

/** True when a smoke-check entry reports `passed === true`. */
function smokeCheckPassed(entry: unknown): boolean {
  return (
    typeof entry === 'object' &&
    entry !== null &&
    (entry as { readonly passed?: unknown }).passed === true
  );
}

/** The `## Verification` lines, newest gate/review evidence only. */
function verificationLines(
  history: readonly { readonly metadata?: Record<string, unknown> }[]
): string[] {
  const lines: string[] = [];

  const gate = newestString(history, 'gateVerdict');
  if (gate) {
    let line = `- Gate: ${gate.value}`;
    const tests = gate.metadata.gateTests;
    if (typeof tests === 'string' && tests.trim().length > 0) {
      line += `; tests: ${tests.trim()}`;
    }
    const smoke = gate.metadata.gateSmokeChecks;
    if (Array.isArray(smoke) && smoke.length > 0) {
      const passed = smoke.filter(smokeCheckPassed).length;
      line += `; smoke: ${passed}/${smoke.length}`;
    }
    lines.push(line);
  }

  const review = newestString(history, 'reviewVerdict');
  if (review) {
    lines.push(`- Review: ${review.value}`);
  }

  return lines;
}

/**
 * The drafted commit body, or `null` when the plan contributes nothing.
 *
 * Sections, in this fixed order and separated by one blank line:
 * `## Summary`, `## Test Evidence`, `## Verification`. The body never carries a
 * closing keyword: `execute-commit` appends the single `Closes #N`.
 */
export function formatCommitBody(sources: CommitBodySources): string | null {
  const planContent =
    sources && typeof sources.planContent === 'string' ? sources.planContent : null;
  const history = Array.isArray(sources?.history) ? sources.history : [];

  const sections: string[] = [];

  const summary = extractPlanSummary(planContent);
  if (summary) {
    sections.push(`## Summary\n${summary}`);
  }

  const evidence = testEvidenceLines(planContent);
  if (evidence.length > 0) {
    sections.push(`## Test Evidence\n${evidence.join('\n')}`);
  }

  if (sections.length === 0) return null;

  const verification = verificationLines(history);
  if (verification.length > 0) {
    sections.push(`## Verification\n${verification.join('\n')}`);
  }

  return sections.join('\n\n');
}
