import { isJsQuote, skipJsString, readQuotedProgram } from './quoted-program';
import { WriteTarget, CreatedDirectory } from './types';
import { isProseAt } from './static-findings';
import { splitShellTokens, normalisePathText, resolveVariables } from './shell-lex';
import { mktempCandidates, gitCloneCandidate } from './sandbox-candidates';
import { normaliseLexicalPath, isAnchoredPath } from '../smoke-sandbox';

// ---------------------------------------------------------------------------
// Issue #388: the `missing-parent-directory` rule.
//
// The #382 plan's Smoke 6/7 seeded `.agyloop/tasks/382.json` with a
// `node -e 'fs.writeFileSync(…)'` one-liner but never created `.agyloop/tasks`.
// Every assertion downstream died at the write, and the validator still
// reported `executable: true`, so the gate had to edit the frozen script.
//
// The scan is deliberately CONSERVATIVE and I/O-free:
//
//   - writes are recognised from shell redirections (`>`, `>>`, `&>`), `tee`
//     and a bounded list of literal `node -e` fs calls;
//   - a `path.join(…)` or unresolved `$VAR` path is skipped, never guessed;
//   - heredoc data is skipped, so a plan TEXT seeded inside `node - <<'NODE'`
//     is never mistaken for an executed write;
//   - created directories accumulate in CHECK ORDER (one script, executed in
//     order) while each check keeps its own `cd`/assignment state;
//   - a write under `.agyloop/`, `artifacts/plans/` or `.worktrees/` is
//     exempt after an earlier `codeloop` invocation, because the CLI creates
//     the checkpoint directory, the plan scaffold or the task worktree.
// ---------------------------------------------------------------------------

/** Parents that always exist, so a write into them needs no `mkdir` first. */
const ALWAYS_PRESENT_PARENTS: readonly string[] = Object.freeze(
  ['/tmp', '/var/tmp', '/dev/shm', '$TMPDIR', '$HOME', '$HOME/.cache/codeloop'].map(
    (path) => normaliseLexicalPath(path)
  )
);

/** The paths the `codeloop` CLI creates on its own (issue #388 §2.2). */
const TOOL_SCAFFOLD_MARKERS: readonly string[] = Object.freeze([
  '/.agyloop/',
  '/artifacts/plans/',
  '/.worktrees/'
]);

/** Redirection targets that are not filesystem writes. */
const NON_WRITE_TARGETS: ReadonlySet<string> = new Set([
  '/dev/null',
  '/dev/stdout',
  '/dev/stderr',
  '/dev/fd/1',
  '/dev/fd/2'
]);

/** The `node -e` fs calls whose first argument can be a literal write path. */
const LITERAL_WRITE_CALLS: ReadonlySet<string> = new Set([
  'writeFileSync',
  'writeFile',
  'appendFileSync',
  'appendFile',
  'createWriteStream',
  'openSync'
]);

export const HEREDOC_OPEN = /<<(-?)\s*(['"]?)([A-Za-z_][\w-]*)\2/;

/**
 * The prefix of a `node -e '<program>'` wrapper (issue #467, D2).
 *
 * The old pattern captured the payload with `'([^']*)'`, so it stopped at the
 * first apostrophe and never saw a write after one — raw or correctly
 * escaped. The prefix is matched here and the payload is walked by
 * `readQuotedProgram`, the same quote model the refusal rule uses. Non-global:
 * only the first wrapper on a statement is read.
 */
const NODE_EVAL = /\bnode\b[^\n]*?\s(?:--eval|-e)\s+'/;

/**
 * Literal write paths in a `node -e` script.
 *
 * The tiny lexer skips JS string literals, so
 * `fs.writeFileSync(".agyloop/tasks/382.json", …)` is found while
 * `const seeded = 'fs.writeFileSync(".agyloop/tasks/x.json", …)'` is not.
 */
function literalWritePaths(script: string): string[] {
  const paths: string[] = [];
  let index = 0;

  while (index < script.length) {
    const char = script[index];
    if (isJsQuote(script, index)) {
      index = skipJsString(script, index);
      continue;
    }
    if (!/[A-Za-z_$]/.test(char)) {
      index++;
      continue;
    }

    let end = index;
    while (end < script.length && /[\w$]/.test(script[end])) end++;
    const name = script.slice(index, end);

    if (LITERAL_WRITE_CALLS.has(name)) {
      let cursor = end;
      while (cursor < script.length && /\s/.test(script[cursor])) cursor++;
      if (script[cursor] === '(') {
        cursor++;
        while (cursor < script.length && /\s/.test(script[cursor])) cursor++;
        const quote = script[cursor];
        if (quote === "'" || quote === '"') {
          const close = skipJsString(script, cursor);
          const literal = script.slice(cursor + 1, close - 1);
          if (literal.length > 0 && !literal.includes('${')) paths.push(literal);
          index = close;
          continue;
        }
      }
    }

    index = end;
  }

  return paths;
}

/** Shell redirection targets on a statement (`>`, `>>`, `&>`). */
function redirectTargets(statement: string, offset: number, statementIndex: number): WriteTarget[] {
  const targets: WriteTarget[] = [];

  for (let index = 0; index < statement.length; index++) {
    if (statement[index] === '\\') {
      index++;
      continue;
    }
    if (statement[index] !== '>') continue;
    if (isProseAt(statement, index)) continue;

    let cursor = index + 1;
    if (statement[cursor] === '&') {
      // `>&1` / `>&2` duplicate a file descriptor; `&>` writes a file.
      if (statement[cursor + 1] !== '>') continue;
      cursor += 2;
    } else if (statement[cursor] === '>') {
      cursor++;
    }

    while (cursor < statement.length && /\s/.test(statement[cursor])) cursor++;
    if (cursor >= statement.length) continue;

    let quote: string | null = null;
    let token = '';
    while (cursor < statement.length) {
      const char = statement[cursor];
      if (quote !== null) {
        if (char === quote) {
          quote = null;
          cursor++;
          continue;
        }
        token += char;
        cursor++;
        continue;
      }
      if (char === "'" || char === '"') {
        quote = char;
        cursor++;
        continue;
      }
      if (/\s/.test(char) || char === ';' || char === '&' || char === '|') break;
      token += char;
      cursor++;
    }

    index = cursor - 1;
    const target = token.trim();
    if (target.length === 0) continue;
    if (target.startsWith('&') || NON_WRITE_TARGETS.has(target)) continue;
    targets.push({ offset, statement: statementIndex, path: target });
  }

  return targets;
}

/** `tee [-a] <path> …` targets. */
function teeTargets(statement: string, offset: number, statementIndex: number): WriteTarget[] {
  const tokens = splitShellTokens(statement);
  const start = tokens.findIndex((token) => token === 'tee' || token.endsWith('/tee'));
  if (start === -1) return [];

  const targets: WriteTarget[] = [];
  for (let index = start + 1; index < tokens.length; index++) {
    const token = tokens[index];
    if (token.startsWith('-') && token !== '-') continue;
    const path = normalisePathText(token);
    if (path.length > 0) targets.push({ offset, statement: statementIndex, path });
  }
  return targets;
}

function nodeEvalTargets(statement: string, offset: number, statementIndex: number): WriteTarget[] {
  const match = NODE_EVAL.exec(statement);
  if (match === null) return [];
  const program = readQuotedProgram(statement, match.index + match[0].length - 1);
  // An offending quote is refused by `nested-single-quote`; reading a mutated
  // payload would only produce a misleading write target.
  if (program.offendingOffset !== null) return [];
  return literalWritePaths(program.program).map((path) => ({
    offset,
    statement: statementIndex,
    path
  }));
}

/** Every write target of one statement. */
export function writeTargets(statement: string, offset: number, statementIndex: number): WriteTarget[] {
  return [
    ...redirectTargets(statement, offset, statementIndex),
    ...teeTargets(statement, offset, statementIndex),
    ...nodeEvalTargets(statement, offset, statementIndex)
  ];
}

/**
 * The destination directory a recursive/archive `cp` creates (issue #519,
 * absorbing #470).
 *
 * `cp -a "$ROOT/base" "$ROOT/worktree-git-file"` creates the last component of
 * its destination, so the write beneath it has a creator. The rule is
 * deliberately narrow: a recursive/archive flag is required, a `-t` /
 * `--target-directory` form is never guessed (the positional target would be a
 * source), and a target ending in `/`, `.`, `..` or `-` is refused because `cp`
 * writes INTO it rather than creating it.
 */
const CP_RECURSIVE_FLAG = /^(?:-[a-zA-Z]*[aRr][a-zA-Z]*|--archive|--recursive)$/;

const CP_TARGET_DIRECTORY_FLAG = /^(?:-t|--target-directory)(?:=|$)|^-[a-zA-Z]*t[a-zA-Z]*$/;

function cpCreatedDirectory(statement: string): string | null {
  const tokens = splitShellTokens(statement);
  const start = tokens.findIndex((token) => token === 'cp' || token.endsWith('/cp'));
  if (start === -1) return null;

  let recursive = false;
  const positional: string[] = [];
  for (let index = start + 1; index < tokens.length; index++) {
    const token = tokens[index];
    if (token === '--') {
      positional.push(...tokens.slice(index + 1));
      break;
    }
    if (CP_TARGET_DIRECTORY_FLAG.test(token)) return null;
    if (token.startsWith('-') && token !== '-') {
      if (CP_RECURSIVE_FLAG.test(token)) recursive = true;
      continue;
    }
    positional.push(token);
  }

  if (!recursive || positional.length < 2) return null;
  const target = normalisePathText(positional[positional.length - 1]);
  if (target.length === 0) return null;
  if (target.endsWith('/') || target === '.' || target === '..' || target === '-') return null;
  return target;
}

/** Every directory a statement creates: all `mkdir` args, `mktemp -d`, `git clone`, `cp`. */
export function createdDirectories(statement: string, offset: number, statementIndex: number): CreatedDirectory[] {
  const created: CreatedDirectory[] = [];
  const tokens = splitShellTokens(statement);
  const mkdirStart = tokens.findIndex((token) => token === 'mkdir');

  if (mkdirStart !== -1) {
    const recursive = tokens
      .slice(mkdirStart + 1)
      .some((token) => token === '--parents' || /^-[a-zA-Z]*p/.test(token));
    for (let index = mkdirStart + 1; index < tokens.length; index++) {
      const token = tokens[index];
      if (token === '-m' || token === '--mode') {
        index++;
        continue;
      }
      if (token.startsWith('-')) continue;
      const path = normalisePathText(token);
      if (path.length > 0) created.push({ path, recursive });
    }
  }

  for (const candidate of mktempCandidates(statement, offset, statementIndex)) {
    if (candidate.implicitTemp) continue;
    created.push({ path: candidate.createdPath, recursive: true });
  }

  const clone = gitCloneCandidate(statement, offset, statementIndex);
  if (clone !== null) created.push({ path: clone.createdPath, recursive: false });

  const copy = cpCreatedDirectory(statement);
  if (copy !== null) created.push({ path: copy, recursive: false, requiresParent: true });

  return created;
}

/**
 * Resolves a path for coverage comparison. A relative path under an unknown
 * cwd is compared RELATIVE-TO-ITSELF: both the write and the `mkdir` that
 * should cover it are judged the same way, so `mkdir -p .agyloop/tasks` covers
 * `.agyloop/tasks/382.json` even when no `cd` anchors the check.
 */
export function resolveComparable(cwd: string | null, path: string): string | null {
  const text = String(path ?? '').trim();
  if (text.length === 0) return null;
  if (isAnchoredPath(text)) return normaliseLexicalPath(text);
  if (cwd === null || cwd.trim().length === 0) return normaliseLexicalPath(text);
  return normaliseLexicalPath(`${cwd}/${text}`);
}

/** The directory containing `path`, or `null` when it has no directory component. */
export function parentDirectory(path: string): string | null {
  const normalised = normaliseLexicalPath(path);
  const slash = normalised.lastIndexOf('/');
  if (slash === -1) return null;
  if (slash === 0) return '/';
  return normalised.slice(0, slash);
}

export function isAlwaysPresentParent(parent: string): boolean {
  return ALWAYS_PRESENT_PARENTS.includes(normaliseLexicalPath(parent));
}

export function isToolScaffolded(
  parent: string,
  cliRoots: ReadonlySet<string>,
  cliInUnknownCwd: boolean
): boolean {
  const padded = `/${normaliseLexicalPath(parent)}/`;
  if (!TOOL_SCAFFOLD_MARKERS.some((marker) => padded.includes(marker))) return false;

  if (isAnchoredPath(parent)) {
    for (const root of cliRoots) {
      if (root.length === 0) continue;
      if (parent === root || parent.startsWith(`${root}/`)) return true;
    }
    return false;
  }
  // A relative parent can only be scaffolded by a CLI that ALSO ran without a
  // tracked cwd — the same relative comparison context.
  return cliInUnknownCwd;
}

/** True when a resolved path still carries a variable the rule cannot resolve. */
export function hasUnresolvedVariable(path: string): boolean {
  return /\$[A-Za-z_{]/.test(
    path.replace(/\$\{HOME\}|\$HOME|\$\{TMPDIR\}|\$TMPDIR/g, '')
  );
}

/** Adds a created directory, and every ancestor when the mkdir was recursive. */
export function addCreatedDirectory(
  covered: Set<string>,
  directory: CreatedDirectory,
  cwd: string | null,
  assignments: ReadonlyMap<string, string>
): void {
  const resolved = resolveComparable(cwd, resolveVariables(directory.path, assignments));
  if (resolved === null || hasUnresolvedVariable(resolved)) return;

  const segments = resolved.split('/');
  if (!directory.recursive) {
    // A creator that only makes its last component cannot invent a missing
    // ancestor (issue #519's `cp -a`): credit it only when the parent the
    // command needs is already there.
    if (directory.requiresParent) {
      const parent = parentDirectory(resolved);
      if (parent !== null && !covered.has(parent) && !isAlwaysPresentParent(parent)) {
        return;
      }
    }
    covered.add(resolved);
    return;
  }
  // `mkdir -p a/b` guarantees `a` as well; never walk above the anchor.
  let prefix = resolved.startsWith('/') ? '' : null;
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index];
    if (segment.length === 0) continue;
    prefix = prefix === null ? segment : `${prefix}/${segment}`;
    if (prefix.length > 0) covered.add(prefix);
  }
}
