/**
 * codeloop - Cross-Repo Issue Migration Vocabulary (issue #557)
 *
 * The single owner of every literal `codeloop migrate-issue` emits and every
 * pure decision it makes: the marker/back-link templates, the comment
 * attribution and dedupe marker, the label mapping/filtering rule and the
 * reference-rewrite rule. Pure domain: no I/O, no `path`, no `fs`.
 *
 * The marker is the idempotency key — one destination issue per
 * `Migrated from <source>#<n>` — and a copied comment is identified by its
 * INDEX (`<!-- migrated-comment <source>#<n>:<i> -->`), never by its content,
 * so a resumed run copies only the indices the destination is missing.
 */

import { ValidationError } from './errors';
import { planSlugBounded } from './value-objects/plan-directory';

/** The first line of a migrated destination issue body. */
export const MIGRATION_MARKER_PREFIX = 'Migrated from ' as const;

/** The first line of the back-link comment posted on the closed source. */
export const MIGRATION_BACKLINK_PREFIX = 'Migrated to ' as const;

/** The horizontal rule separating the marker from the copied source body. */
export const MIGRATION_BODY_SEPARATOR = '---' as const;

/** The separator inside a `<owner>/<name>` repository slug. */
export const MIGRATION_REPO_SEPARATOR = '/' as const;

/** A literal `FROM=TO` mapping (labels) or `OLD=NEW` rewrite (references). */
export interface MigrationMapping {
  readonly from: string;
  readonly to: string;
}

/** The result of mapping/filtering a source issue's labels. */
export interface MigrationLabelSelection {
  readonly applied: readonly string[];
  readonly skipped: readonly string[];
}

/** `Migrated from ajxcodes/projects#557`. */
export function formatMigrationMarker(sourceRepo: string, issueNumber: number): string {
  return `${MIGRATION_MARKER_PREFIX}${sourceRepo}#${issueNumber}`;
}

/** `Migrated to https://github.com/ajxcodes/dest/issues/101`. */
export function formatMigrationBackLink(destUrl: string): string {
  return `${MIGRATION_BACKLINK_PREFIX}${destUrl}`;
}

/**
 * `> **@octocat** commented on 2026-01-02T03:04:05Z:` (or `... on an unknown
 * date:`) — the attribution line a copied comment carries (AC9).
 */
export function formatCommentAttribution(comment: {
  readonly author: string;
  readonly createdAt?: string;
}): string {
  const when = comment.createdAt ? comment.createdAt : 'an unknown date';
  return `> **@${comment.author}** commented on ${when}:`;
}

/** `<!-- migrated-comment ajxcodes/projects#557:0 -->`. */
export function formatCommentMigrationMarker(
  sourceRepo: string,
  issueNumber: number,
  index: number
): string {
  return `<!-- migrated-comment ${sourceRepo}#${issueNumber}:${index} -->`;
}

/**
 * Attribution + blank line + body + blank line + dedupe marker. The dedupe
 * marker is what makes a resumed run skip an already-copied comment.
 */
export function formatMigratedComment(
  comment: { readonly author: string; readonly body: string; readonly createdAt?: string },
  sourceRepo: string,
  issueNumber: number,
  index: number
): string {
  return [
    formatCommentAttribution(comment),
    '',
    comment.body,
    '',
    formatCommentMigrationMarker(sourceRepo, issueNumber, index)
  ].join('\n');
}

/**
 * Replaces EVERY literal occurrence of each mapping's `from` with its `to`,
 * in command-line order (Bash parity — the legacy script ran repeated
 * literal substitutions).
 */
export function applyReferenceRewrites(
  body: string,
  rewrites: readonly MigrationMapping[]
): string {
  let result = body;
  for (const rewrite of rewrites) {
    if (!rewrite.from) continue;
    result = result.split(rewrite.from).join(rewrite.to);
  }
  return result;
}

/**
 * The full migrated issue body: the marker, the separator, the source body —
 * with every `--rewrite-ref` applied across the WHOLE string (marker included).
 */
export function buildMigratedIssueBody(
  marker: string,
  body: string,
  rewrites: readonly MigrationMapping[]
): string {
  return applyReferenceRewrites(
    `${marker}\n\n${MIGRATION_BODY_SEPARATOR}\n\n${body}`,
    rewrites
  );
}

/** True when `body` already carries the `(source, issue, index)` marker. */
export function hasCommentMigrationMarker(
  body: string,
  sourceRepo: string,
  issueNumber: number,
  index: number
): boolean {
  return (body || '').includes(formatCommentMigrationMarker(sourceRepo, issueNumber, index));
}

/**
 * Validates a `--map-label FROM=TO` spec.
 *
 * @throws ValidationError (field `map-label`) when a side is missing.
 */
export function parseLabelMapping(raw: string): MigrationMapping {
  return parseMapping('map-label', raw);
}

/**
 * Validates a `--rewrite-ref OLD=NEW` spec.
 *
 * @throws ValidationError (field `rewrite-ref`) when a side is missing.
 */
export function parseRefRewrite(raw: string): MigrationMapping {
  return parseMapping('rewrite-ref', raw);
}

function parseMapping(field: 'map-label' | 'rewrite-ref', raw: string): MigrationMapping {
  const text = typeof raw === 'string' ? raw : '';
  const separator = text.indexOf('=');
  if (separator < 0) {
    throw new ValidationError(field, raw, `expected 'FROM=TO', got '${text}'`);
  }
  const from = text.slice(0, separator);
  const to = text.slice(separator + 1);
  if (!from || !to) {
    throw new ValidationError(field, raw, `both sides of '${text}' must be non-empty`);
  }
  return { from, to };
}

/**
 * True when `value` is exactly `owner/name` — one slash, no whitespace and no
 * empty side.
 */
export function isRepositorySlug(value: string): boolean {
  if (typeof value !== 'string') return false;
  const parts = value.split(MIGRATION_REPO_SEPARATOR);
  if (parts.length !== 2) return false;
  return parts.every((part) => part.length > 0 && !/\s/.test(part));
}

/**
 * Parses the repeatable `-i/--issues` values into a deduped issue list.
 *
 * Every value is split on commas and whitespace. A token that is not a
 * positive integer is a typed validation error — never silently dropped.
 *
 * @throws ValidationError (field `issues`) for an empty list or a bad token.
 */
export function parseIssueList(values: readonly string[]): readonly number[] {
  const numbers: number[] = [];
  for (const value of values) {
    const tokens = String(value)
      .split(/[,\s]+/)
      .map((token) => token.trim())
      .filter((token) => token.length > 0);
    for (const token of tokens) {
      if (!/^\d+$/.test(token) || Number(token) <= 0) {
        throw new ValidationError('issues', value, `'${token}' is not a positive issue number`);
      }
      const number = Number(token);
      if (!numbers.includes(number)) numbers.push(number);
    }
  }
  if (numbers.length === 0) {
    throw new ValidationError('issues', values, 'at least one issue number is required (-i 1,2)');
  }
  return numbers;
}

/**
 * Bash-parity label selection, in this exact order:
 *
 * 1. every source label is mapped through the FIRST `--map-label` whose `from`
 *    matches (`--add-label` values are NOT mapped), then kept only when the
 *    destination vocabulary contains it exactly;
 * 2. the `--add-label` values are filtered the same way;
 * 3. duplicates are dropped preserving first-seen order.
 *
 * Anything filtered out is reported in `skipped`, in encounter order.
 */
export function selectMigrationLabels(params: {
  readonly sourceLabels: readonly string[];
  readonly addLabels: readonly string[];
  readonly destLabels: readonly string[];
  readonly labelMaps: readonly MigrationMapping[];
}): MigrationLabelSelection {
  const applied: string[] = [];
  const skipped: string[] = [];
  const destination = new Set(params.destLabels);

  const consider = (label: string): void => {
    if (!destination.has(label)) {
      skipped.push(label);
      return;
    }
    if (!applied.includes(label)) {
      applied.push(label);
    }
  };

  for (const sourceLabel of params.sourceLabels) {
    const mapping = params.labelMaps.find((candidate) => candidate.from === sourceLabel);
    consider(mapping ? mapping.to : sourceLabel);
  }
  for (const addLabel of params.addLabels) {
    consider(addLabel);
  }

  return { applied, skipped };
}

/** The bounded plan-folder slug for a migrated issue's title. */
export function migrationPlanSlug(title: string): string {
  return planSlugBounded(title);
}
