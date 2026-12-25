/**
 * codeloop - Interview Spec Value Object (issue #610)
 *
 * Pure domain specification for the INTERVIEW stage: deterministic questions,
 * answer validation, spec.md rendering and parsing. No I/O and no `node:crypto`
 * (hashing lives in the application contract).
 */

import { ValidationError } from '../errors';

export const SPEC_FILENAME = 'spec.md' as const;

export const INTERVIEW_MIN_QUESTIONS = 3 as const;

export const INTERVIEW_MAX_QUESTIONS = 7 as const;

export const INTERVIEW_CATEGORIES = Object.freeze([
  'acceptance-criteria',
  'non-goals',
  'constraints',
  'risks',
  'definition-of-done'
] as const);

export type InterviewCategory = (typeof INTERVIEW_CATEGORIES)[number];

export const INTERVIEW_CATEGORY_LABELS: Readonly<Record<InterviewCategory, string>> = Object.freeze({
  'acceptance-criteria': 'Acceptance Criteria',
  'non-goals': 'Non-Goals',
  constraints: 'Constraints',
  risks: 'Risks',
  'definition-of-done': 'Definition of Done'
});

export const SPEC_ASSUMPTIONS_HEADING = '## ASSUMPTIONS' as const;

export const SPEC_ANSWERS_HEADING = '## Answers' as const;

export const SPEC_CRITERIA_HEADING = '## Criteria' as const;

export const SPEC_HASH_PLAN_PREFIX = '- **Spec Hash:** ' as const;

export const SPEC_BODY_CONTEXT_MAX_LENGTH = 200 as const;

export type InterviewMode = 'interview' | 'yolo';

export interface InterviewIssueInput {
  readonly issue?: number | string | null;
  readonly title?: string | null;
  readonly body?: string | null;
}

export interface InterviewQuestion {
  readonly id: string;
  readonly category: InterviewCategory;
  readonly prompt: string;
}

export type InterviewAnswers = Readonly<Record<InterviewCategory, readonly string[]>>;

export interface InterviewSpec {
  readonly answered: boolean;
  readonly mode: InterviewMode;
  readonly answers: InterviewAnswers;
  readonly criteria: readonly string[];
}

export interface RenderInterviewSpecParams {
  readonly issue?: number | string | null;
  readonly title?: string | null;
  readonly questions?: readonly InterviewQuestion[];
  readonly answers: InterviewAnswers;
  readonly mode?: InterviewMode;
}

const CATEGORY_ALIASES: Readonly<Record<string, InterviewCategory>> = Object.freeze({
  'acceptance-criteria': 'acceptance-criteria',
  acceptanceCriteria: 'acceptance-criteria',
  'non-goals': 'non-goals',
  nonGoals: 'non-goals',
  constraints: 'constraints',
  risks: 'risks',
  'definition-of-done': 'definition-of-done',
  definitionOfDone: 'definition-of-done'
});

function cleanEntries(raw: unknown): string[] {
  if (raw === null || raw === undefined) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  const cleaned: string[] = [];
  for (const item of list) {
    if (typeof item !== 'string' && typeof item !== 'number') continue;
    const text = String(item).replace(/\s+/g, ' ').trim();
    if (text.length > 0) cleaned.push(text);
  }
  return cleaned;
}

function emptyAnswers(): Record<InterviewCategory, string[]> {
  return {
    'acceptance-criteria': [],
    'non-goals': [],
    constraints: [],
    risks: [],
    'definition-of-done': []
  };
}

/** Exactly five deterministic questions, one per required category. */
export function buildInterviewQuestions(issue: InterviewIssueInput = {}): readonly InterviewQuestion[] {
  const title = (issue.title ?? '').trim() || `issue #${issue.issue ?? 'unknown'}`;
  const prompts: Readonly<Record<InterviewCategory, string>> = {
    'acceptance-criteria': `What objective acceptance criteria prove "${title}" is complete?`,
    'non-goals': `What is explicitly out of scope (non-goals) for "${title}"?`,
    constraints: `What constraints (compatibility, architecture, tooling) must the implementation respect?`,
    risks: `What risks or regressions should the implementation and tests guard against?`,
    'definition-of-done': `What definition-of-done evidence (tests, smoke checks, docs) must exist?`
  };
  return Object.freeze(
    INTERVIEW_CATEGORIES.map((category, index) =>
      Object.freeze({
        id: `IQ${index + 1}`,
        category,
        prompt: prompts[category]
      })
    )
  );
}

/**
 * Validates and normalises the non-interactive answers payload. Each category
 * accepts a string or string[] (camelCase or kebab-case keys); every category
 * must carry at least one non-blank entry.
 */
export function parseInterviewAnswers(input: unknown): InterviewAnswers {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ValidationError(
      'answers',
      input,
      'Interview answers must be an object with the five required categories.'
    );
  }
  const record = input as Record<string, unknown>;
  const source = emptyAnswers();
  for (const [key, value] of Object.entries(record)) {
    const category = CATEGORY_ALIASES[key];
    if (!category) continue;
    source[category].push(...cleanEntries(value));
  }
  const result: Record<InterviewCategory, readonly string[]> = emptyAnswers();
  for (const category of INTERVIEW_CATEGORIES) {
    const entries = source[category];
    if (entries.length === 0) {
      throw new ValidationError(
        category,
        record[category] ?? record[CATEGORY_ALIASES[category]] ?? null,
        `Interview category '${category}' requires at least one non-blank answer.`
      );
    }
    result[category] = Object.freeze([...entries]);
  }
  return Object.freeze({
    'acceptance-criteria': result['acceptance-criteria'],
    'non-goals': result['non-goals'],
    constraints: result.constraints,
    risks: result.risks,
    'definition-of-done': result['definition-of-done']
  });
}

/** Templated non-blank assumptions for yolo mode, one per category. */
export function buildSpecAssumptions(issue: InterviewIssueInput = {}): InterviewAnswers {
  const title = (issue.title ?? '').trim() || `issue #${issue.issue ?? 'unknown'}`;
  const body = (issue.body ?? '').trim().replace(/\s+/g, ' ');
  const context =
    body.length > 0 ? ` Based on the issue body: ${body.slice(0, SPEC_BODY_CONTEXT_MAX_LENGTH)}` : '';
  return Object.freeze({
    'acceptance-criteria': Object.freeze([
      `The implementation satisfies the requested scope of "${title}".${context}`
    ]),
    'non-goals': Object.freeze([
      `No work beyond the scope of "${title}" is assumed or delivered.`
    ]),
    constraints: Object.freeze([
      'The implementation preserves existing contracts, architecture boundaries and legacy checkpoint compatibility.'
    ]),
    risks: Object.freeze([
      'Existing behaviour and regression tests must remain green; unverified assumptions are recorded for review.'
    ]),
    'definition-of-done': Object.freeze([
      'Targeted tests, typecheck, lint, build and the declared smoke checks pass.'
    ])
  });
}

function deriveCriteria(answers: InterviewAnswers): readonly string[] {
  const criteria: string[] = [];
  const seen = new Set<string>();
  for (const category of ['acceptance-criteria', 'definition-of-done'] as const) {
    for (const entry of answers[category]) {
      const text = entry.trim();
      if (text.length === 0 || seen.has(text)) continue;
      seen.add(text);
      criteria.push(text);
    }
  }
  return Object.freeze(criteria);
}

/** Renders the persisted spec.md document for interview or yolo mode. */
export function renderInterviewSpec(params: RenderInterviewSpecParams): string {
  const title = (params.title ?? '').trim() || `issue #${params.issue ?? 'unknown'}`;
  const mode: InterviewMode = params.mode === 'yolo' ? 'yolo' : 'interview';
  const questions = params.questions ?? buildInterviewQuestions({ issue: params.issue, title });
  const answers = params.answers;
  const lines: string[] = [];
  lines.push(`# [Spec] - ${title}`);
  lines.push('');
  if (params.issue !== null && params.issue !== undefined && String(params.issue).trim().length > 0) {
    lines.push(`**Issue:** #${String(params.issue).trim()}`);
  }
  lines.push(`**Mode:** ${mode}`);
  lines.push('');
  lines.push('## Questions');
  for (const question of questions) {
    lines.push(`- **${question.id} (${question.category}):** ${question.prompt}`);
  }
  lines.push('');
  lines.push(mode === 'yolo' ? SPEC_ASSUMPTIONS_HEADING : SPEC_ANSWERS_HEADING);
  for (const category of INTERVIEW_CATEGORIES) {
    lines.push(`### ${category}`);
    for (const entry of answers[category]) {
      lines.push(`- ${entry}`);
    }
  }
  lines.push('');
  lines.push(SPEC_CRITERIA_HEADING);
  const criteria = deriveCriteria(answers);
  criteria.forEach((criterion, index) => {
    lines.push(`- **SC${index + 1}:** ${criterion}`);
  });
  return `${lines.join('\n')}\n`;
}

function parseAnswerSections(markdown: string): Record<InterviewCategory, string[]> {
  const answers = emptyAnswers();
  const lines = markdown.split(/\r?\n/);
  let inAnswers = false;
  let current: InterviewCategory | null = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (
      line === SPEC_ANSWERS_HEADING ||
      line === SPEC_ASSUMPTIONS_HEADING ||
      line.startsWith(`${SPEC_ANSWERS_HEADING} `) ||
      line.startsWith(`${SPEC_ASSUMPTIONS_HEADING} `)
    ) {
      inAnswers = true;
      current = null;
      continue;
    }
    if (inAnswers && line.startsWith('## ')) {
      inAnswers = false;
      current = null;
      continue;
    }
    if (!inAnswers) continue;
    if (line.startsWith('### ')) {
      const key = line.slice(4).trim().split(/\s+/)[0];
      current = CATEGORY_ALIASES[key] ?? null;
      continue;
    }
    if (current && (line.startsWith('- ') || line.startsWith('* '))) {
      const entry = line.slice(2).replace(/\s+/g, ' ').trim();
      if (entry.length > 0) answers[current].push(entry);
    }
  }
  return answers;
}

function parseCriteria(markdown: string): string[] {
  const criteria: string[] = [];
  const lines = markdown.split(/\r?\n/);
  let inCriteria = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (line === SPEC_CRITERIA_HEADING || line.startsWith(`${SPEC_CRITERIA_HEADING} `)) {
      inCriteria = true;
      continue;
    }
    if (inCriteria && line.startsWith('## ')) break;
    if (!inCriteria) continue;
    const match = line.match(/^[-*]\s+\*\*SC\d+:\*\*\s*(.+)$/);
    if (match && match[1].trim().length > 0) {
      criteria.push(match[1].trim());
    }
  }
  return criteria;
}

/** Parses a persisted spec.md into its answered flag, mode, answers and criteria. */
export function parseInterviewSpec(markdown: string | null | undefined): InterviewSpec {
  const text = typeof markdown === 'string' ? markdown : '';
  const mode: InterviewMode = /\n## ASSUMPTIONS\b|^## ASSUMPTIONS\b/m.test(text) ? 'yolo' : 'interview';
  const answers = parseAnswerSections(text);
  const criteria = parseCriteria(text);
  const allAnswered = INTERVIEW_CATEGORIES.every((category) => answers[category].length > 0);
  const frozen = Object.freeze({
    'acceptance-criteria': Object.freeze([...answers['acceptance-criteria']]),
    'non-goals': Object.freeze([...answers['non-goals']]),
    constraints: Object.freeze([...answers.constraints]),
    risks: Object.freeze([...answers.risks]),
    'definition-of-done': Object.freeze([...answers['definition-of-done']])
  });
  return Object.freeze({
    answered: allAnswered && criteria.length > 0,
    mode,
    answers: frozen,
    criteria: Object.freeze(criteria)
  });
}

/** True only when every category has a non-blank answer and at least one criterion exists. */
export function isInterviewSpecAnswered(markdown: string | null | undefined): boolean {
  return parseInterviewSpec(markdown).answered;
}
