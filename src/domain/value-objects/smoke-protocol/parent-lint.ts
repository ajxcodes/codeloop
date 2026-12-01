import { ShellFunctionLine, ShellFunctionDefinition, ParentLintContext, ParentLintCursor, SmokeCheck, SmokeFinding, ParentLintShared } from './types';
import { heredocDataLines, quotedContinuationLines } from './quoted-program';
import { FUNCTION_OPEN, ASSIGNMENT_PATTERN, PATH_SHAPED_VALUE } from './patterns';
import { resolveVariables, normalisePathText, cdTarget, resolvedAssignmentsByLine, splitStatements } from './shell-lex';
import { invokesCodeloopCli } from './sandbox-candidates';
import { createdDirectories, addCreatedDirectory, writeTargets, resolveComparable, hasUnresolvedVariable, parentDirectory, isAlwaysPresentParent, isToolScaffolded } from './write-lint';
import { SMOKE_RULE_MISSING_PARENT_DIRECTORY } from './constants';
import { isCommentLine as isCommentLineImpl, truncate as truncateImpl } from '../markdown';
import { normaliseLexicalPath, resolvePathAgainstCwd } from '../smoke-sandbox';

/** `function name {` without a `()` pair; `name() {` reuses `FUNCTION_OPEN`. */
const FUNCTION_KEYWORD_HEADER = /^\s*function\s+([A-Za-z_][\w-]*)\s*(?:\(\))?\s*\{/;

/** A statement that is exactly a helper call (`seed`), never `seed && x`. */
const BARE_HELPER_CALL = /^([A-Za-z_][\w-]*)$/;

/**
 * The lines of a function body, header brace through closing brace.
 *
 * The header's text AFTER its `{` and the closing line's text BEFORE its `}` are
 * kept, so a one-line definition (`seed() { mkdir -p x; }`) is replayed too.
 */
function functionBodyLines(
  bodyLines: readonly string[],
  headerOffset: number,
  bodyColumn: number,
  closeOffset: number,
  closeColumn: number
): readonly ShellFunctionLine[] {
  if (headerOffset === closeOffset) {
    return [
      { text: bodyLines[headerOffset].slice(bodyColumn, closeColumn), offset: headerOffset }
    ];
  }
  const lines: ShellFunctionLine[] = [
    { text: bodyLines[headerOffset].slice(bodyColumn), offset: headerOffset }
  ];
  for (let offset = headerOffset + 1; offset < closeOffset; offset++) {
    lines.push({ text: bodyLines[offset], offset });
  }
  lines.push({ text: bodyLines[closeOffset].slice(0, closeColumn), offset: closeOffset });
  return lines;
}

/**
 * Indexes the top-level shell functions of one check body (issue #519).
 *
 * A quote/comment/heredoc-aware brace scan finds each definition's own closing
 * brace, so a `{ … }` redirect group or a JSON payload inside the body cannot
 * end the function early. `offsets` is every line the definitions occupy, so the
 * top-level walk never judges a definition body as if it ran in place — a
 * definition that is never called contributes nothing.
 */
function shellFunctionDefinitions(bodyLines: readonly string[]): {
  readonly definitions: ReadonlyMap<string, ShellFunctionDefinition>;
  readonly offsets: ReadonlySet<number>;
} {
  const definitions = new Map<string, ShellFunctionDefinition>();
  const offsets = new Set<number>();
  const heredocData = heredocDataLines(bodyLines);
  let open: { name: string; headerOffset: number; bodyColumn: number; depth: number } | null = null;
  let quote: string | null = null;

  for (let offset = 0; offset < bodyLines.length; offset++) {
    if (heredocData.has(offset)) continue;
    const line = bodyLines[offset];
    let column = 0;

    if (open === null) {
      if (isCommentLineImpl(line)) continue;
      const match = FUNCTION_OPEN.exec(line) ?? FUNCTION_KEYWORD_HEADER.exec(line);
      if (!match) continue;
      const brace = match.index + match[0].lastIndexOf('{');
      open = { name: match[1], headerOffset: offset, bodyColumn: brace + 1, depth: 1 };
      offsets.add(offset);
      column = brace + 1;
    } else {
      offsets.add(offset);
    }

    let closeColumn: number | null = null;
    for (; column < line.length; column++) {
      const char = line[column];
      if (char === '\\' && quote !== "'") {
        column++;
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
      if (char === '#' && (column === 0 || /\s/.test(line[column - 1]))) break;
      if (char === '{') {
        open.depth++;
        continue;
      }
      if (char !== '}') continue;
      open.depth--;
      if (open.depth > 0) continue;
      closeColumn = column;
      break;
    }

    if (open !== null && closeColumn !== null) {
      definitions.set(open.name, {
        name: open.name,
        lines: functionBodyLines(
          bodyLines,
          open.headerOffset,
          open.bodyColumn,
          offset,
          closeColumn
        )
      });
      open = null;
    }
  }

  return { definitions, offsets };
}

/**
 * Applies one statement to the parent-lint state, in execution order.
 *
 * `covered` is the LIVE set, so a `mkdir` run by a helper replayed earlier
 * covers a write in the caller, and a write that runs before its creator is
 * still judged before it (issue #519's ordering guarantee).
 */
function applyParentLintStatement(
  statement: string,
  offset: number,
  line: string,
  context: ParentLintContext,
  cursor: ParentLintCursor
): void {
  const { shared } = context;

  const assignment = ASSIGNMENT_PATTERN.exec(statement);
  if (assignment) {
    const visible = new Map(cursor.visible);
    const resolved = resolveVariables(normalisePathText(assignment[2].trim()), visible);
    if (PATH_SHAPED_VALUE.test(resolved)) {
      visible.set(assignment[1], resolved);
      cursor.visible = visible;
    }
  }

  const statementInvokesCli = invokesCodeloopCli(statement);

  for (const directory of createdDirectories(statement, offset, 0)) {
    addCreatedDirectory(shared.covered, directory, cursor.cwd, cursor.visible);
  }

  for (const target of writeTargets(statement, offset, 0)) {
    const resolved = resolveComparable(
      cursor.cwd,
      resolveVariables(target.path, cursor.visible)
    );
    if (resolved === null || hasUnresolvedVariable(resolved)) continue;
    const parent = parentDirectory(resolved);
    // No directory component: the write lands in the current directory.
    if (parent === null) continue;
    if (isAlwaysPresentParent(parent)) continue;
    if (shared.covered.has(parent)) continue;
    if (isToolScaffolded(parent, shared.cliRoots, shared.cliInUnknownCwd)) continue;
    if (context.reportedOffsets.has(offset)) continue;

    context.reportedOffsets.add(offset);
    context.findings.push({
      rule: SMOKE_RULE_MISSING_PARENT_DIRECTORY,
      checkIndex: context.check.index,
      label: context.check.label,
      line: context.check.planLine + 1 + offset,
      excerpt: `${truncateImpl(line)} — required parent: ${parent}`
    });
  }

  if (statementInvokesCli) {
    // The CLI creates `.agyloop/`, the plan scaffold and the task worktree in
    // ITS OWN sandbox — never in a sibling sandbox a later check uses.
    if (cursor.cwd === null) shared.cliInUnknownCwd = true;
    else shared.cliRoots.add(normaliseLexicalPath(cursor.cwd));
  }

  // A `cd` applies only to the statements that FOLLOW it.
  const cd = cdTarget(statement, cursor.visible);
  if (cd !== undefined) {
    cursor.cwd = cd === null ? null : resolvePathAgainstCwd(cursor.cwd, cd);
  }

  // A bare call replays the helper's events HERE, with this live state. A
  // recursive edge is not re-expanded, so the replay is bounded.
  const call = BARE_HELPER_CALL.exec(statement.trim());
  if (call === null) return;
  const definition = context.definitions.get(call[1]);
  if (!definition || context.activeHelpers.has(call[1])) return;
  context.activeHelpers.add(call[1]);
  walkParentLintBody(definition.lines, context, cursor);
  context.activeHelpers.delete(call[1]);
}

/**
 * Walks one body — the check itself, or a helper body replayed at its call
 * site — carrying the assignment and cwd state through a single event stream
 * (issue #519). Line comments, heredoc data and multi-line-quote data are
 * skipped exactly like the other static rules.
 */
function walkParentLintBody(
  lines: readonly ShellFunctionLine[],
  context: ParentLintContext,
  cursor: ParentLintCursor
): void {
  const inherited = new Map(cursor.visible);
  const assignments = resolvedAssignmentsByLine(
    lines.map((entry) => entry.text),
    inherited
  );

  lines.forEach(({ text: line, offset }, index) => {
    if (context.heredocData.has(offset) || context.quotedContinuation.has(offset)) return;
    if (isCommentLineImpl(line)) return;

    cursor.visible = new Map([...inherited, ...(assignments.get(index) ?? new Map())]);
    for (const statement of splitStatements(line)) {
      applyParentLintStatement(statement, offset, line, context, cursor);
    }
  });
}

/**
 * Accumulates created directories and CLI invocations in CHECK ORDER and emits
 * one `missing-parent-directory` finding per offending write line (issue #388).
 *
 * Every write is judged against its OWN path and its OWN `cd`/assignment state;
 * only the set of created directories and the "a CLI ran earlier" flag carry
 * across checks, matching the ONE script `toScript()` builds.
 */
export function collectMissingParentFindings(
  checks: readonly SmokeCheck[],
  findings: SmokeFinding[]
): void {
  const shared: ParentLintShared = {
    covered: new Set<string>(),
    cliRoots: new Set<string>(),
    cliInUnknownCwd: false
  };

  for (const check of checks) {
    const bodyLines = check.body.split('\n');
    const { definitions, offsets } = shellFunctionDefinitions(bodyLines);
    const context: ParentLintContext = {
      check,
      shared,
      definitions,
      heredocData: heredocDataLines(bodyLines),
      quotedContinuation: quotedContinuationLines(bodyLines),
      // One finding per offending write LINE, even when a line carries two.
      reportedOffsets: new Set<number>(),
      activeHelpers: new Set<string>(),
      findings
    };
    const cursor: ParentLintCursor = { visible: new Map<string, string>(), cwd: null };
    const topLevel = bodyLines
      .map((text, offset) => ({ text, offset }))
      .filter((entry) => !offsets.has(entry.offset));
    walkParentLintBody(topLevel, context, cursor);
  }
}
