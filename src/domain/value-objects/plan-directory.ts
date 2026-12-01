/**
 * codeloop - Plan Directory Grammar (Domain Layer)
 *
 * The ONE slug/directory/filename grammar shared by every producer of a plan
 * artifact (issue #283, bounded by #364): the scaffold
 * (`scaffoldPlanDirectory`), the discovery dispatch payload, the resolver, the
 * plan generator's two write legs and the `plan --dry-run` preview all derive
 * their names from THIS module.
 *
 * Why this exists: the scaffold slugified the issue title with
 * `/[^a-z0-9]+/g` while the discovery subagent invented its own slug from the
 * same title (`base's` became `bases`, not `base-s`). Two directories were
 * created for ONE issue, the RCA gate read the empty one, and the operator had
 * to copy the report and delete a directory by hand.
 *
 * Byte budgets (issue #364): a raw issue title is unbounded, so deriving a
 * folder/filename from it verbatim reaches `ENAMETOOLONG` (> 255 bytes) and
 * PLAN cannot start. Every derived name is therefore bounded here — the ONE
 * place the bound lives — and long titles are truncated at a word boundary and
 * stamped with a deterministic hash so two long titles never share a folder. A
 * LOSSY (non-ASCII) projection is stamped the same way (issue #383): the hash
 * is not a length remedy but a collision remedy.
 *
 * Purity note: this module imports NOTHING external and no Node module — no
 * `node:path`, no `fs`, no `process` access, and deliberately no `node:crypto`
 * (the domain may not import it, and the hash must be identical across
 * runs/machines, so it is neither process- nor time-seeded). The only imports
 * are `../constants` and `../errors`, both inside `src/domain`. The
 * repository's architecture fitness test
 * (`tests/architecture/hexagonal-boundaries.test.ts`) forbids every external
 * import inside `src/domain`.
 */

import { VALIDATION_FIELD_PLAN_TITLE } from '../vocabulary';
import { ValidationError } from '../errors';
import { trimDanglingTail } from './subject-truncation';

/**
 * Byte budget for a derived plan FOLDER name.
 *
 * `NAME_MAX` is 255; 143 also stays under eCryptfs' 143-character filename
 * limit and leaves room for a `<name>.tmp` sibling without crossing 255.
 */
export const PLAN_DIR_NAME_MAX_BYTES = 143;

/** Byte budget for a derived plan artifact FILENAME (same rationale). */
export const PLAN_FILE_NAME_MAX_BYTES = 143;

/** The slug budget before the collision hash is appended. */
export const PLAN_SLUG_MAX_BYTES = 100;

/** Hex chars of the FNV-1a disambiguator appended when a slug is truncated or lossy. */
export const PLAN_NAME_HASH_HEX = 8;

/** The issue component is clamped too, so a pathological `--issue` is bounded. */
export const PLAN_ISSUE_MAX_BYTES = 16;

/** The prefix of the discovery artifact filename. */
export const PLAN_DISCOVERY_FILE_PREFIX = '[Discovery] - ' as const;

/** The prefix of the implementation artifact filename. */
export const PLAN_IMPLEMENTATION_FILE_PREFIX = '[Implementation] - ' as const;

/** The extension every plan artifact filename carries. */
export const PLAN_FILE_EXTENSION = '.md' as const;

/** The placeholder a sanitised title collapses to when nothing survives. */
export const PLAN_UNTITLED_TITLE = 'untitled' as const;

/**
 * The slug stem used when a title projects onto nothing (issue #383).
 *
 * The old grammar returned `''` here, so every purely non-Latin title became
 * the literal folder `adhoc-/`. The stem keeps the name readable; the hash
 * keeps it distinct.
 */
export const PLAN_EMPTY_SLUG_STEM = 'plan' as const;

/**
 * The UTF-8 byte length of `text`.
 *
 * Counted by code point (no `Buffer`, no `TextEncoder`) so the domain stays
 * platform-independent and a lone surrogate is measured the way the filesystem
 * measures it (three bytes of replacement).
 *
 * @param text - The text to measure.
 * @returns Its UTF-8 byte length; `0` for empty/non-string input.
 */
export function planByteLength(text: string): number {
  if (!text || typeof text !== 'string') return 0;
  let bytes = 0;
  for (const char of text) {
    const code = char.codePointAt(0) as number;
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code <= 0xffff) {
      bytes += 3;
    } else {
      bytes += 4;
    }
  }
  return bytes;
}

/**
 * The longest prefix of `text` whose UTF-8 encoding fits in `maxBytes`.
 *
 * Iterates CODE POINTS, never code units, so a CJK title can never be cut
 * mid-sequence (no U+FFFD, no split surrogate pair).
 *
 * INTENTIONALLY DISTINCT (#548): `markdown.truncate` counts CHARACTERS and
 * appends an ellipsis, while a filename/slug budget is UTF-8 BYTES and takes
 * no suffix (the caller owns the extension). Sharing the character core here
 * would let a 100-character CJK slug occupy 300 bytes and overflow the disk
 * limit, so this helper keeps the code-point walk.
 *
 * @param text - The text to truncate.
 * @param maxBytes - The byte budget.
 */
export function truncateUtf8(text: string, maxBytes: number): string {
  if (!text || typeof text !== 'string' || maxBytes <= 0) return '';
  let used = 0;
  let result = '';
  for (const char of text) {
    const size = planByteLength(char);
    if (used + size > maxBytes) break;
    used += size;
    result += char;
  }
  return result;
}

/** The UTF-8 bytes of `text`, computed without `Buffer`/`TextEncoder`. */
function utf8Bytes(text: string): number[] {
  const bytes: number[] = [];
  for (const char of text) {
    const code = char.codePointAt(0) as number;
    if (code <= 0x7f) {
      bytes.push(code);
    } else if (code <= 0x7ff) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code <= 0xffff) {
      bytes.push(
        0xe0 | (code >> 12),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f)
      );
    } else {
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f)
      );
    }
  }
  return bytes;
}

/**
 * FNV-1a (32-bit) over the UTF-8 bytes of `text`, as 8 lowercase hex chars.
 *
 * Deterministic by construction: no clock, PID, random seed or process salt, so
 * a re-entry re-derives the SAME folder for the same title (that is what makes
 * the scaffold's adoption branch work).
 */
function fnv1aHex(text: string): string {
  let hash = 0x811c9dc5;
  for (const byte of utf8Bytes(text)) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(PLAN_NAME_HASH_HEX, '0');
}

/**
 * Lowercases and slugifies arbitrary text into the plan-directory component.
 *
 * This is the EXACT body of the historical `FilePlanGenerator.slugify`, moved
 * here so the two cannot diverge: that method now delegates to this function.
 * It is deliberately UNBOUNDED — `planSlugBounded` is the bounded form the
 * folder name uses, so every existing consumer keeps byte-identical output.
 *
 * @param text - The issue title (or any text to slugify).
 * @returns A lowercase, dash-separated slug; `''` for empty/non-string input.
 */
export function planSlug(text: string): string {
  if (!text || typeof text !== 'string') return '';
  return text
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * True when `planSlug` would DROP a code point (issue #383).
 *
 * `planSlug` deletes every non-ASCII character, so two unrelated multi-byte
 * titles can project onto the same ASCII slug (or onto nothing). Deletion is
 * LOSS; whitespace/punctuation collapse and case folding are normalisation and
 * must NOT trigger the disambiguator (that would move every pre-#364 folder).
 *
 * A code-point scan rather than a regex, so the domain needs no control-regex
 * class and no `\x00` handling.
 */
function planSlugDropsText(text: string): boolean {
  if (!text || typeof text !== 'string') return false;
  for (const char of text) {
    if ((char.codePointAt(0) as number) > 0x7f) return true;
  }
  return false;
}

/**
 * The bounded slug used inside a plan folder name (issue #364, #383).
 *
 * A slug within {@link PLAN_SLUG_MAX_BYTES} whose projection lost nothing is
 * returned unchanged, so every legacy folder name is byte-identical. A longer
 * slug is cut at the last `-` at or below the budget when that boundary keeps
 * at least half the budget (a word cut, which real issue titles get); otherwise
 * it is hard-cut. Because truncation alone would make `'x'.repeat(372)` and
 * `'x'.repeat(371) + 'y'` share a folder, a cut **or lossy** slug is stamped
 * with `-<8 hex of FNV-1a over the FULL raw title>`; the trigger is truncation,
 * an empty projection, or a dropped non-ASCII code point. The stamp is
 * deterministic and therefore adoptable on re-entry.
 *
 * @param text - The issue title.
 */
export function planSlugBounded(text: string): string {
  const slug = planSlug(text);
  const overBudget = planByteLength(slug) > PLAN_SLUG_MAX_BYTES;
  // Issue #383: a LOSSY projection collides exactly like a truncated one, so
  // the hash is appended whenever the projection DROPPED a code point (or
  // produced nothing) — not only when it was cut. ASCII case/punctuation
  // collapsing is normalisation, not loss: hashing it would move every
  // pre-#364 folder (`283-the-base-s-own-new-commits`).
  const lossy = slug.length === 0 || planSlugDropsText(text);
  if (!overBudget && !lossy) return slug;

  const hashSuffix = `-${fnv1aHex(text)}`;
  const available = PLAN_SLUG_MAX_BYTES - planByteLength(hashSuffix);
  let head = truncateUtf8(slug, available);

  // A word boundary at or below the budget, when it keeps at least half the
  // budget, reads far better than a hard cut (`…-the-planner-can` not `…-the-p`).
  if (head.length < slug.length) {
    const boundary = head.lastIndexOf('-');
    if (boundary >= 0 && boundary >= PLAN_SLUG_MAX_BYTES / 2) {
      head = head.slice(0, boundary);
    }
  }
  head = head.replace(/-+$/, '');
  // An empty component is never a valid folder name (issue #383).
  if (head.length === 0) head = PLAN_EMPTY_SLUG_STEM;
  return `${head}${hashSuffix}`;
}

/**
 * The issue component of a plan folder name, clamped and stripped to
 * `[A-Za-z0-9-]` (issue #364): `--issue` is documented as digits only, but
 * `ScaffoldParams.issue` is `number | string`, so a pathological value must not
 * be able to push the folder over its budget.
 *
 * Exported because {@link planDirectoryPrefix} MUST derive from the same
 * normalisation: `planFolderName(' 364', …)` is `'364-…'`, so a raw
 * `String(issue)` prefix would be `' 364-'` and adoption would never see the
 * folder its own producer created.
 */
export function planIssuePart(issue: number | string | null | undefined): string {
  if (issue === null || issue === undefined) return 'adhoc';
  const cleaned = String(issue).trim().replace(/[^A-Za-z0-9-]/g, '');
  if (cleaned.length === 0) return 'adhoc';
  const bounded = truncateUtf8(cleaned, PLAN_ISSUE_MAX_BYTES);
  return bounded.length > 0 ? bounded : 'adhoc';
}

/**
 * The canonical folder name for an issue's plan directory:
 * `<issue>-<slug>` (or `adhoc-<slug>` when no issue is known), bounded to
 * {@link PLAN_DIR_NAME_MAX_BYTES} bytes.
 *
 * @param issue - The issue number/string, or null/undefined for an ad-hoc run.
 * @param title - The issue title.
 */
export function planFolderName(
  issue: number | string | null | undefined,
  title: string
): string {
  return `${planIssuePart(issue)}-${planSlugBounded(title)}`;
}

/**
 * The directory-name prefix every candidate for `issue` starts with.
 *
 * Derived from the SAME {@link planIssuePart} as {@link planFolderName} (issue
 * #364 review): a padded/odd `issue` (`' 364'`) must not make the folder
 * `364-x` while adoption looks for ` 364-`, which silently shadowed every
 * pre-existing directory for that issue.
 *
 * @param issue - The issue number/string, or null/undefined for an ad-hoc run.
 */
export function planDirectoryPrefix(issue: number | string | null | undefined): string {
  return `${planIssuePart(issue)}-`;
}

/**
 * The filesystem-safe title body used in a plan artifact filename.
 *
 * This is the EXACT body of the historical `FilePlanGenerator.sanitizeFilename`
 * moved into the domain (issue #364), so the folder and the filename finally
 * share one module. It strips illegal characters, collapses whitespace and
 * trims; an empty result collapses to `untitled`.
 *
 * @param title - The raw plan title.
 */
export function sanitizePlanTitle(title: string): string {
  if (!title || typeof title !== 'string') return PLAN_UNTITLED_TITLE;
  const cleaned = title
    .replace(/[<>:"/\\|?*]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length === 0 ? PLAN_UNTITLED_TITLE : cleaned;
}

/**
 * Punctuation a derived FILENAME head must not end on (issue #383).
 *
 * A code-point cut that lands on the comma before the next clause reads as a
 * truncated title: `… die at seed,.md`. The retained head is trimmed before
 * `.md` is appended, never after.
 */
const PLAN_FILENAME_TRAILING_PUNCTUATION = /[,;:\u2014.\s-]+$/u;

/** Removes trailing punctuation/whitespace from a derived filename head. */
function trimPlanHeadPunctuation(head: string): string {
  return head.replace(PLAN_FILENAME_TRAILING_PUNCTUATION, '');
}

/**
 * The canonical artifact filename for a plan of `type`, bounded to
 * {@link PLAN_FILE_NAME_MAX_BYTES} bytes (issue #364, #383).
 *
 * `'[Discovery] - '` / `'[Implementation] - '` + the sanitised title, truncated
 * on a code-point boundary to leave room for `.md`. A CJK title therefore
 * cannot die on `open … ENAMETOOLONG` after its folder was already created.
 *
 * Two deterministic post-steps run AFTER the cut, so the budget proof is
 * unchanged (both only ever remove characters):
 *
 * 1. a cut that landed mid-word backs off to the last space when that keeps at
 *    least half the retained head (`… is ine` → `… is`);
 * 2. trailing punctuation/whitespace is trimmed, so the head never ends on a
 *    truncated `,`/`;`/`:`/`-`/`—`/`.` before the extension.
 *
 * A THIRD post-step shares the domain's subject-truncation helper (issue #376,
 * Defect 2, absorbing the #402 filename case): `trimDanglingTail` drops a
 * dangling article/preposition/conjunction/possessive/adverb and an unmatched
 * opening quote or bracket, then the punctuation trim runs again because a
 * dropped stopword can expose a `;` from the original title. It only ever
 * removes characters, so the byte budget proof above is preserved.
 *
 * @param type - The plan type.
 * @param title - The raw plan title.
 */
export function planArtifactFileName(
  type: 'discovery' | 'implementation',
  title: string
): string {
  const prefix =
    type === 'discovery' ? PLAN_DISCOVERY_FILE_PREFIX : PLAN_IMPLEMENTATION_FILE_PREFIX;
  const budget =
    PLAN_FILE_NAME_MAX_BYTES - planByteLength(prefix) - planByteLength(PLAN_FILE_EXTENSION);
  const sanitised = sanitizePlanTitle(title);
  let head = truncateUtf8(sanitised, budget);

  // Issue #383: a code-point cut can land mid-word (#392: `… is ine`). Back off
  // to the last space when it keeps at least half the head, so the retained
  // title ends on a whole word instead of a fragment.
  if (head.length < sanitised.length) {
    const next = sanitised.charAt(head.length);
    if (next !== '' && next !== ' ') {
      const boundary = head.lastIndexOf(' ');
      if (boundary >= 0 && boundary >= Math.floor(head.length / 2)) {
        head = head.slice(0, boundary);
      }
    }
  }

  head = trimPlanHeadPunctuation(head);
  // Issue #376 (absorbing the #402 filename case): the retained head of a long
  // title ended on a dangling article (`… and the.md`). The shared helper drops
  // that tail; the punctuation trim then runs again because dropping a stopword
  // can expose a `;` from the original title.
  head = trimPlanHeadPunctuation(trimDanglingTail(head));
  const safeHead = head.length === 0 ? PLAN_UNTITLED_TITLE : head;
  return `${prefix}${safeHead}${PLAN_FILE_EXTENSION}`;
}

/**
 * Refuses a derived plan name that would not fit on disk (issue #364, AC-5).
 *
 * Throws a typed `ValidationError` naming the DERIVED folder/file, its byte
 * count, the documented limit and the remedy (`--title` / `--plan-dir`), so an
 * operator never sees a bare `ENAMETOOLONG`.
 *
 * The folder check applies ONLY to a name DERIVED by the current call: pass
 * `folderName` when this run computed the component. An ADOPTED directory is
 * omitted (see `GeneratePlanOptions.folderName`) because its name predates the
 * bound — every pre-#364 plan folder is 154–211 bytes, so re-entry must adopt
 * one rather than die on a budget it never had to satisfy.
 *
 * @param names - The derived folder and file names, plus the raw title.
 */
export function assertPlanNameWithinLimits(names: {
  readonly folderName?: string | null;
  readonly fileName: string;
  readonly title: string;
}): void {
  if (names.folderName) {
    const folderBytes = planByteLength(names.folderName);
    if (folderBytes > PLAN_DIR_NAME_MAX_BYTES) {
      throw new ValidationError(
        VALIDATION_FIELD_PLAN_TITLE,
        names.title,
        `the derived plan folder "${names.folderName}" is ${folderBytes} bytes, over the ${PLAN_DIR_NAME_MAX_BYTES}-byte limit; pass a shorter --title, or choose the folder with --plan-dir`
      );
    }
  }

  const fileBytes = planByteLength(names.fileName);
  if (fileBytes > PLAN_FILE_NAME_MAX_BYTES) {
    throw new ValidationError(
      VALIDATION_FIELD_PLAN_TITLE,
      names.title,
      `the derived plan file "${names.fileName}" is ${fileBytes} bytes, over the ${PLAN_FILE_NAME_MAX_BYTES}-byte limit; pass a shorter --title, or choose the folder with --plan-dir`
    );
  }
}

/**
 * The LAST path segment of a directory string (issue #525, #457 AC1).
 *
 * Pure string splitting: the domain may not import `node:path`. Both POSIX and
 * Windows separators are accepted, and trailing separators are ignored, so a
 * checkpoint's recorded path and an operator's `--plan-dir` compare by their
 * folder name even when one is spelled with a trailing slash.
 */
export function planDirectoryFolderName(dirPath: string): string {
  const trimmed = (dirPath ?? '').replace(/[/\\]+$/, '');
  if (trimmed.length === 0) return '';
  const parts = trimmed.split(/[/\\]+/);
  return parts[parts.length - 1];
}

/**
 * The issue a `<issue>-<slug>` plan folder claims, or `null` (issue #525).
 *
 * An ad-hoc folder (`adhoc-<slug>`) claims no issue: it cannot be another
 * run's completed artifact. A malformed prefix is `null`, never a throw.
 *
 * Exported as part of the plan-directory grammar required by plan §F, and
 * consumed by the ownership tests: `assessPlanDirectoryOwnership` compares the
 * whole FOLDER NAME (a folder may carry a truncated slug or no leading issue),
 * while this reader is the one way to ask which issue a canonical folder
 * claims without re-parsing the prefix.
 */
export function planDirectoryIssue(dirPath: string): number | null {
  const match = /^(\d+)-/.exec(planDirectoryFolderName(dirPath));
  if (!match) return null;
  const issue = Number(match[1]);
  return Number.isFinite(issue) && Number.isSafeInteger(issue) ? issue : null;
}
