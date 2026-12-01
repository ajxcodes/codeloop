import { CLI_INVOCATION_PATTERN, QUOTED_COMMAND_ASSIGNMENT, QUOTED_COMMAND_PREFIX, QUOTED_LAUNCHER_WORD, MKTEMP_TOKEN, MKTEMP_DIR_FLAG } from './patterns';
import { isProseAt } from './static-findings';
import { chainStart, splitShellTokens, normalisePathText, splitStatements, assignmentCandidates } from './shell-lex';
import { shellProgramRegions } from './quoted-program';
import { SandboxCandidate } from './types';
import { isCommentLine as isCommentLineImpl } from '../markdown';

/**
 * The offset of the chain start of the FIRST real codeloop invocation in
 * `text`, or `null` when it does not invoke the CLI. Recursion-safe: every call
 * builds a FRESH `g` regex because a shared `lastIndex` would silently skip
 * candidates after a nested scan (issue #503).
 */
function scanCodeloopInvocation(text: string): number | null {
  const scanner = new RegExp(CLI_INVOCATION_PATTERN.source, 'g');
  let match: RegExpExecArray | null;
  while ((match = scanner.exec(text)) !== null) {
    // The pattern consumes one boundary character (unless it matched at `^`).
    const tokenStart = match.index + (match.index === 0 ? 0 : 1);
    if (!isProseAt(text, chainStart(text, tokenStart))) {
      return chainStart(text, tokenStart);
    }
    if (match[0].length === 0) scanner.lastIndex++;
  }
  return null;
}

/**
 * The offset of a quoted launcher occupying COMMAND position (issue #519).
 *
 * `"$ROOT/bin/codeloop" next --json` runs the CLI exactly like the unquoted
 * spelling, so it must be held to the sandbox contract. Before this scan the
 * launcher regex could not anchor after a `"`, so the quoted form certified
 * clean from the worktree root — the #510 false certification.
 *
 * A quote that closes at end-of-statement is still PROSE (`"node bin/codeloop.js
 * transition …"` as a whole), and a first word that is not a launcher spelling
 * (an `echo` argument, a `node -e` seed) is never a command word.
 */
function quotedCommandLauncherOffset(statement: string): number | null {
  let index = 0;

  for (;;) {
    while (index < statement.length && /[\s(]/.test(statement[index])) index++;
    if (index >= statement.length) return null;

    const rest = statement.slice(index);
    const assignment = QUOTED_COMMAND_ASSIGNMENT.exec(rest);
    if (assignment) {
      index += assignment[0].length;
      continue;
    }
    const prefix = QUOTED_COMMAND_PREFIX.exec(rest);
    if (prefix) {
      index += prefix[0].length;
      continue;
    }
    break;
  }

  const quote = statement[index];
  if (quote !== '"' && quote !== "'") return null;
  const close = statement.indexOf(quote, index + 1);
  if (close === -1) return null;

  const word = statement.slice(index + 1, close);
  if (!QUOTED_LAUNCHER_WORD.test(word)) return null;
  // Arguments must follow the closing quote; a quote at end-of-statement is a
  // quoted phrase the shell never runs as a command.
  if (!/^\s+\S/.test(statement.slice(close + 1))) return null;

  return index;
}

/**
 * The offset of the chain start of the FIRST real codeloop invocation on a
 * line, or `null` when the line does not invoke the CLI.
 *
 * Every candidate match is classified by POSITION (issue #362, F2.2): an
 * `env`-prefixed chain seeded as quoted text is prose even though the pattern
 * anchored at its inner `node` token, while a real invocation — including
 * `OUT="$(codeloop next --json)"` — still counts. A `sh -c` program is scanned
 * recursively and its inner offset mapped back onto the statement (issue #503).
 */
export function codeloopInvocationOffset(line: string): number | null {
  if (isCommentLineImpl(line)) return null;

  // Issue #519: a QUOTED launcher in command position is a command word, not
  // prose. Asked first so the sandbox rules judge it at the quote, before the
  // unquoted scanner (which cannot anchor past a `"`) has a say.
  const quotedCommand = quotedCommandLauncherOffset(line);
  if (quotedCommand !== null) return quotedCommand;

  const direct = scanCodeloopInvocation(line);
  if (direct !== null) return direct;
  for (const region of shellProgramRegions(line)) {
    const inner = codeloopInvocationOffset(region.text);
    if (inner !== null) return region.start + inner;
  }

  return null;
}

/**
 * True when a non-comment line invokes the codeloop CLI as a command (I3.1).
 *
 * Delegates to `codeloopInvocationOffset` so the two rules share one
 * prose/position classifier; the semantics are unchanged.
 */
export function invokesCodeloopCli(line: string): boolean {
  return codeloopInvocationOffset(line) !== null;
}

/** `mktemp -d …` creations: named `-p`/`--tmpdir` root, template, or bare (§2.3.3). */
export function mktempCandidates(
  statement: string,
  offset: number,
  statementIndex: number
): SandboxCandidate[] {
  const tokens = splitShellTokens(statement);
  const start = tokens.findIndex((token) => MKTEMP_TOKEN.test(token));
  if (start === -1) return [];
  const command = tokens.slice(start).join(' ');
  if (!MKTEMP_DIR_FLAG.test(command)) return [];

  let root: string | null = null;
  const templates: string[] = [];
  for (let index = start + 1; index < tokens.length; index++) {
    const token = tokens[index];
    if (token === '-p') {
      const value = tokens[index + 1];
      if (value !== undefined) {
        root = normalisePathText(value);
        index++;
      }
      continue;
    }
    if (token === '--tmpdir') {
      root = '$TMPDIR';
      continue;
    }
    if (token.startsWith('--tmpdir=')) {
      root = normalisePathText(token.slice('--tmpdir='.length));
      continue;
    }
    if (token.startsWith('-') && token !== '-') continue;
    templates.push(normalisePathText(token));
  }

  if (root !== null) {
    if (templates.length === 0) {
      return [{ offset, statement: statementIndex, createdPath: root, implicitTemp: false }];
    }
    return templates.map((template) => ({
      offset,
      statement: statementIndex,
      // A relative template lands under the named root; an absolute one is
      // itself the created path.
      createdPath: template.startsWith('/') ? template : `${root}/${template}`,
      implicitTemp: false
    }));
  }
  if (templates.length === 0) {
    // `mktemp -d` with no path at all: the implicit OS temp dir (I3.3).
    return [
      {
        offset,
        statement: statementIndex,
        createdPath: statement.trim(),
        implicitTemp: true
      }
    ];
  }
  // A NAMED template is not the implicit OS temp dir (issue #362, F2.4): §2.3.4
  // documents the filter as temp-anchored OR `smoke`-named, so
  // `mktemp -d "$PWD/fixture-XXXXXX"` is an explicit workspace directory and
  // only `implicitTemp` (bare `mktemp -d`) is temp by construction.
  return templates.map((template) => ({
    offset,
    statement: statementIndex,
    createdPath: template,
    implicitTemp: false
  }));
}

/** The first non-flag argument of a `mkdir [-p] …` statement. */
export function mkdirCandidate(
  statement: string,
  offset: number,
  statementIndex: number
): SandboxCandidate | null {
  const tokens = splitShellTokens(statement);
  const start = tokens.findIndex((token) => token === 'mkdir');
  if (start === -1) return null;
  for (let index = start + 1; index < tokens.length; index++) {
    const token = tokens[index];
    if (token === '-m' || token === '--mode') {
      index++;
      continue;
    }
    if (token.startsWith('-')) continue;
    return {
      offset,
      statement: statementIndex,
      createdPath: normalisePathText(token),
      implicitTemp: false
    };
  }
  return null;
}

/** The explicit target directory of `git clone <url> <dir>` — never the 2-arg form. */
export function gitCloneCandidate(
  statement: string,
  offset: number,
  statementIndex: number
): SandboxCandidate | null {
  const tokens = splitShellTokens(statement);
  const cloneIndex = tokens.findIndex(
    (token, index) => token === 'clone' && tokens[index - 1] === 'git'
  );
  if (cloneIndex === -1) return null;
  const positional = tokens.slice(cloneIndex + 1).filter((token) => !token.startsWith('-'));
  const target = positional[1];
  if (target === undefined) return null;
  return {
    offset,
    statement: statementIndex,
    createdPath: normalisePathText(target),
    implicitTemp: false
  };
}

/** Every sandbox-creation candidate of one check body (§2.3.3). */
export function sandboxCandidates(bodyLines: readonly string[]): SandboxCandidate[] {
  const candidates: SandboxCandidate[] = [];
  bodyLines.forEach((line, offset) => {
    if (isCommentLineImpl(line)) return;
    // Statement granularity (issue #364 review): the cwd a creation is judged
    // against is the one in effect BEFORE its own statement, so a trailing
    // `&& cd "$SBX"` can no longer launder a mkdir that ran elsewhere.
    splitStatements(line).forEach((statement, statementIndex) => {
      candidates.push(...mktempCandidates(statement, offset, statementIndex));
      for (const candidate of [
        mkdirCandidate(statement, offset, statementIndex),
        gitCloneCandidate(statement, offset, statementIndex)
      ]) {
        if (candidate !== null) candidates.push(candidate);
      }
      candidates.push(...assignmentCandidates(statement, offset, statementIndex));
    });
  });
  return candidates;
}
