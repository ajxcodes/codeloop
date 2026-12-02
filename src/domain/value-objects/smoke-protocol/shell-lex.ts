import { QUOTE_CHARS, ENV_CHAIN_TAIL, ASSIGNMENT_PATTERN, PATH_SHAPED_VALUE, CD_STATEMENT } from './patterns';
import { SandboxCandidate } from './types';
import { isCommentLine as isCommentLineImpl } from '../markdown';
import { resolvePathAgainstCwd } from '../smoke-sandbox';

function stripQuotes(text: string): string {
  return text.replace(QUOTE_CHARS, '');
}

/**
 * Removes backslash escapes of quote characters (issue #362, F2.1).
 *
 * A `node -e` fixture seeds plan TEXT as a JS string literal, so a correct
 * sandbox path arrives as `\"$HOME/.cache/codeloop/smoke-…\"`. `stripQuotes`
 * alone left the backslashes behind (`\$HOME/…`), which failed recognition and
 * flagged the plan that documents the rule. Escape-then-strip is the correct
 * order because `\"` in a shell-seeded string IS quote syntax.
 */
function unescapeQuotes(text: string): string {
  return text.replace(/\\(["'`])/g, '$1');
}

/** A path string as written → the path itself (unescaped, unquoted). */
export function normalisePathText(text: string): string {
  return stripQuotes(unescapeQuotes(text));
}

export function splitShellTokens(line: string): string[] {
  return line.trim().split(/\s+/).filter((token) => token.length > 0);
}

/** Index of the `)` matching the `(` at `openIndex`, or -1 when unbalanced. */
export function matchClosingParen(line: string, openIndex: number): number {
  let depth = 0;
  let quote: string | null = null;

  for (let index = openIndex; index < line.length; index++) {
    const char = line[index];
    if (char === '\\') {
      index++;
      continue;
    }
    if (quote !== null) {
      if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char;
      continue;
    }
    if (char === '(') {
      depth++;
    } else if (char === ')') {
      depth--;
      if (depth === 0) return index;
    }
  }

  return -1;
}

/**
 * The offset of the statement that the matched command token belongs to,
 * including any `env`/`npx` prefix the invocation pattern re-anchored past
 * (issue #362, F2.2). That is the position quote-precedence must be asked
 * about: `"env -u AGY_SUBAGENT node …"` starts inside the quoted span even
 * though the regex matched at the inner `node`.
 */
export function chainStart(line: string, tokenStart: number): number {
  const prefix = line.slice(0, tokenStart);
  const match = ENV_CHAIN_TAIL.exec(prefix);
  if (!match) return tokenStart;
  return prefix.length - match[1].length;
}

/**
 * Splits a line at its top-level `;` and `&&` separators (issue #362, F2.3;
 * `&&` added by #364 so `cd "$SBX" && mkdir -p artifacts/x` yields two
 * statements and the cwd can be tracked). Quote-aware: a separator inside a
 * quoted value is data. `||` is deliberately NOT a separator — `cd A || cd B`
 * is ambiguous, so the cwd stays unknown rather than guessed.
 */
export function splitStatements(line: string): string[] {
  const statements: string[] = [];
  let start = 0;
  let quote: string | null = null;

  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (char === '\\') {
      index++;
      continue;
    }
    if (quote !== null) {
      if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char;
      continue;
    }
    if (char === ';') {
      statements.push(line.slice(start, index));
      start = index + 1;
      continue;
    }
    if (char === '&' && line[index + 1] === '&') {
      statements.push(line.slice(start, index));
      index++;
      start = index + 1;
    }
  }

  statements.push(line.slice(start));
  return statements;
}

/**
 * Every path-shaped assignment in a STATEMENT (`SBX=/tmp/…`,
 * `SBX="$HOME/.cache/codeloop/smoke-x"`).
 *
 * The old single-candidate form read
 * `SANDBOX="$HOME/.cache/codeloop"; mkdir -p "$SANDBOX"; WS="$(mktemp …)"` as ONE
 * assignment whose value swallowed the rest of the line, so the trailing
 * `smoke` token still flagged a correct, runtime-accepted sandbox (#284).
 */
export function assignmentCandidates(
  statement: string,
  offset: number,
  statementIndex: number
): SandboxCandidate[] {
  const match = ASSIGNMENT_PATTERN.exec(statement);
  if (!match) return [];
  const value = normalisePathText(match[2].trim());
  if (!PATH_SHAPED_VALUE.test(value)) return [];
  return [{ offset, statement: statementIndex, createdPath: value, implicitTemp: false }];
}

/**
 * The `VAR=<path>` assignments visible at each body line (issue #362, F2.3):
 * cumulative, last assignment wins, only path-shaped values recorded.
 */
export function assignmentsByLine(
  bodyLines: readonly string[]
): ReadonlyMap<number, ReadonlyMap<string, string>> {
  const byLine = new Map<number, ReadonlyMap<string, string>>();
  const visible = new Map<string, string>();

  bodyLines.forEach((line, offset) => {
    if (!isCommentLineImpl(line)) {
      for (const statement of splitStatements(line)) {
        const match = ASSIGNMENT_PATTERN.exec(statement);
        if (!match) continue;
        const value = normalisePathText(match[2].trim());
        if (!PATH_SHAPED_VALUE.test(value)) continue;
        visible.set(match[1], value);
      }
    }
    byLine.set(offset, new Map(visible));
  });

  return byLine;
}

/**
 * The `VAR=<path>` assignments visible at each body line, each value expanded
 * against the assignments already visible BEFORE it (issue #537, Finding 1).
 *
 * `assignmentsByLine` records only a value that is path-shaped AS WRITTEN, so
 * `WS="$SBX/ws"` was dropped: `$SBX` is not one of the anchors the raw test
 * accepts. The parent lint then could not see that `mkdir -p "$SBX"` fails to
 * create `$SBX/ws`, and a genuinely missing parent certified clean.
 *
 * This resolver is a separate map on purpose: `sandbox-path` keeps consuming
 * `assignmentsByLine`, so its frozen verdicts cannot shift. A value is recorded
 * only when it is path-shaped AFTER resolution, which keeps the
 * `hasUnresolvedVariable` guard in the creator/write paths meaningful.
 */
export function resolvedAssignmentsByLine(
  bodyLines: readonly string[],
  base: ReadonlyMap<string, string> = new Map<string, string>()
): ReadonlyMap<number, ReadonlyMap<string, string>> {
  const byLine = new Map<number, ReadonlyMap<string, string>>();
  const visible = new Map<string, string>(base);

  bodyLines.forEach((line, offset) => {
    if (!isCommentLineImpl(line)) {
      for (const statement of splitStatements(line)) {
        const match = ASSIGNMENT_PATTERN.exec(statement);
        if (!match) continue;
        const resolved = resolveVariables(normalisePathText(match[2].trim()), visible);
        if (!PATH_SHAPED_VALUE.test(resolved)) continue;
        visible.set(match[1], resolved);
      }
    }
    byLine.set(offset, new Map(visible));
  });

  return byLine;
}

/**
 * The `cd <target>` a statement performs, if any (issue #364).
 *
 * @returns `undefined` when the statement is not a `cd`; `null` when the cwd
 *          becomes UNKNOWN (bare `cd`, `cd -`, a subshell/pipeline/backtick
 *          `cd`, or an unresolvable variable) — never guessed; otherwise the
 *          resolved target (still possibly relative).
 */
export function cdTarget(
  statement: string,
  assignments: ReadonlyMap<string, string>
): string | null | undefined {
  const trimmed = statement.trim();
  const match = CD_STATEMENT.exec(trimmed);
  if (!match) return undefined;

  // A subshell, backtick, or pipeline `cd` never changes the PARENT's cwd.
  if (trimmed.includes('$(') || trimmed.includes('`') || trimmed.includes('(') || trimmed.includes('|')) {
    return null;
  }

  const rawTarget = (match[1] ?? '').trim();
  if (rawTarget.length === 0) return null;
  // `cd -` and `$OLDPWD` depend on shell history the rule cannot see.
  if (rawTarget === '-' || rawTarget === '$OLDPWD' || rawTarget === '${OLDPWD}' || rawTarget === '~-') {
    return null;
  }

  const resolved = resolveVariables(normalisePathText(rawTarget), assignments);
  if (resolved.trim().length === 0) return null;
  // A variable the rule could not resolve (other than the documented `$HOME`
  // anchor) leaves the cwd unknown rather than guessed.
  if (/\$[A-Za-z_{]/.test(resolved.replace(/\$\{HOME\}|\$HOME/g, ''))) return null;
  return resolved;
}

/**
 * The tracked working directory IN EFFECT BEFORE each statement (issue #364).
 *
 * Keyed `${lineOffset}:${statementIndex}`. Walked once, in statement order: a
 * resolvable `cd` moves the cwd only for the statements that FOLLOW it, so
 * `cd "$SBX" && mkdir -p artifacts/x` judges the mkdir against the sandbox
 * while `mkdir -p artifacts/x && cd "$SBX"` still judges the mkdir against the
 * cwd before the cd (unknown, hence flagged — the mkdir really did run outside
 * the sandbox). The map is per CHECK (one `bodyLines` array), so a `cd` in
 * check 1 can never leak into check 2. The cwd starts UNKNOWN.
 */
export function cwdByStatement(
  bodyLines: readonly string[],
  assignments: ReadonlyMap<number, ReadonlyMap<string, string>>
): ReadonlyMap<string, string | null> {
  const byStatement = new Map<string, string | null>();
  let cwd: string | null = null;

  bodyLines.forEach((line, offset) => {
    if (isCommentLineImpl(line)) return;
    splitStatements(line).forEach((statement, index) => {
      byStatement.set(statementKey(offset, index), cwd);
      const target = cdTarget(statement, assignments.get(offset) ?? new Map<string, string>());
      if (target === undefined) return;
      cwd = target === null ? null : resolvePathAgainstCwd(cwd, target);
    });
  });

  return byStatement;
}

/** The key of one statement in a check body: `<line offset>:<statement index>`. */
export function statementKey(offset: number, statement: number): string {
  return `${offset}:${statement}`;
}

/** Expands `$NAME`/`${NAME}` from the assignments visible at that line. */
export function resolveVariables(text: string, assignments: ReadonlyMap<string, string>): string {
  let resolved = text;

  for (let pass = 0; pass < 5; pass++) {
    const next = resolved.replace(
      /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
      (whole, braced: string | undefined, plain: string | undefined) => {
        const value = assignments.get(braced ?? plain ?? '');
        return value === undefined ? whole : value;
      }
    );
    if (next === resolved) break;
    resolved = next;
  }

  return resolved;
}

/**
 * One leading `NAME=value` word of a command line. A per-command assignment
 * (`FOO=bar codeloop …`) is NOT a definition: the command that follows runs
 * (issue #503).
 */
const ASSIGNMENT_WORD =
  /^\s*[A-Za-z_][A-Za-z0-9_]*=(?:"(?:[^"\\]|\\.)*"|'[^']*'|\S*)\s+/;

/** `NAME=(…)` is a shell ARRAY definition, never a command prefix. */
const ARRAY_ASSIGNMENT = /^\s*[A-Za-z_][A-Za-z0-9_]*=\(/;

function stripAssignmentPrefix(statement: string): string {
  let remainder = statement;
  for (;;) {
    if (ARRAY_ASSIGNMENT.test(remainder)) return remainder;
    const match = ASSIGNMENT_WORD.exec(remainder);
    if (!match) return remainder;
    remainder = remainder.slice(match[0].length);
  }
}

/** An assignment with no command after it is a definition (issue #503). */
export function isInertAssignment(statement: string): boolean {
  const stripped = stripAssignmentPrefix(statement);
  if (ARRAY_ASSIGNMENT.test(stripped)) return true;
  const match = ASSIGNMENT_PATTERN.exec(stripped);
  if (!match) return false;
  return !match[2].includes('$(');
}
