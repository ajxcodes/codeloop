import { normalisePathText, resolveVariables, splitStatements, isInertAssignment } from './shell-lex';
import { SANDBOX_CWD_WORKTREE, ASSIGNMENT_PATTERN, CD_PREFIX, INLINE_CD, WORKSPACE_FLAG, NON_MUTATING_FLAG, WORKTREE_ROOT_LABEL } from './patterns';
import { SandboxCwdState, SandboxInvocation, SmokeCheck, SmokeFinding } from './types';
import { mktempCandidates, mkdirCandidate, gitCloneCandidate, codeloopInvocationOffset } from './sandbox-candidates';
import { isProseAt } from './static-findings';
import { shellProgramRegions, heredocDataLines, quotedContinuationLines } from './quoted-program';
import { SMOKE_RULE_SANDBOX_MISSING, SMOKE_SANDBOX_RECOMMENDED_PATH, SMOKE_RULE_SANDBOX_CWD } from './constants';
import { normaliseLexicalPath, isAnchoredPath, resolvePathAgainstCwd, isWithinSmokeSandbox } from '../smoke-sandbox';
import { isCommentLine as isCommentLineImpl, truncate as truncateImpl } from '../markdown';

/** True when a variable still carries a name the rule cannot resolve. */
function hasUnknownVariable(text: string): boolean {
  return /\$[A-Za-z_{]/.test(
    text.replace(/\$\{HOME\}|\$HOME/g, '').replace(/\$\{PWD\}|\$PWD/g, '')
  );
}

/**
 * Resolves a path/variable text to an absolute path, the worktree sentinel, or
 * `null` when it is UNKNOWN. Variables come from the rule's own map; `$HOME`
 * and `$PWD` are the only anchors interpreted here.
 */
function sandboxCwdTarget(
  raw: string,
  cwd: string | null,
  variables: ReadonlyMap<string, string>
): string | null {
  const text = normalisePathText(raw).trim().replace(/[)\s]+$/, '');
  if (text.length === 0) return null;
  if (text === '-' || text === '$OLDPWD' || text === '${OLDPWD}' || text === '~-') return null;

  const resolved = resolveVariables(text, variables).trim();
  if (resolved.length === 0) return null;
  if (resolved === '$PWD' || resolved === '${PWD}') return SANDBOX_CWD_WORKTREE;
  if (hasUnknownVariable(resolved)) return null;

  const normalised =
    resolved.startsWith('$PWD/') || resolved.startsWith('${PWD}/')
      ? normaliseLexicalPath(resolved.replace(/^\$\{PWD\}/, '$PWD'))
      : resolved;
  if (normalised.startsWith('$PWD/')) return normaliseLexicalPath(normalised);
  if (isAnchoredPath(normalised)) return normaliseLexicalPath(normalised);
  if (cwd === null) return null;
  return resolvePathAgainstCwd(cwd, normalised);
}

/** Arms the rule when `value` (a resolved variable) sits inside a sandbox. */
function noteSandboxDeclaration(value: string | null, state: SandboxCwdState): void {
  if (value === null || value === SANDBOX_CWD_WORKTREE) return;
  if (!isWithinSmokeSandbox(value)) return;
  state.declared = true;
  if (state.declaredSandbox === null) state.declaredSandbox = value;
}

/**
 * Records one path-shaped assignment in the rule's OWN variable map.
 *
 * Separate from `assignmentsByLine` so `sandbox-path` verdicts cannot shift.
 * Records only values that RESOLVE to an anchored path (so `$SANDBOX`-rooted
 * templates are recorded), a `mktemp -d` template, or the `$PWD` sentinel —
 * never a non-path value such as `ISSUE=440`.
 */
function recordSandboxCwdAssignment(
  statement: string,
  cwd: string | null,
  state: SandboxCwdState
): void {
  const match = ASSIGNMENT_PATTERN.exec(statement);
  if (!match) return;
  const name = match[1];
  const raw = normalisePathText(match[2].trim());

  const mktemp = mktempCandidates(statement, 0, 0);
  if (mktemp.length > 0) {
    const value = mktemp[0].implicitTemp
      ? '$TMPDIR'
      : sandboxCwdTarget(mktemp[0].createdPath, cwd, state.variables);
    if (value !== null) state.variables.set(name, value);
    return;
  }

  if (
    raw === '$PWD' ||
    raw === '${PWD}' ||
    raw === '$(pwd)' ||
    /^\$\{[A-Za-z_][A-Za-z0-9_]*:-(\$PWD|\$\{PWD\})\}$/.test(raw)
  ) {
    state.variables.set(name, SANDBOX_CWD_WORKTREE);
    noteSandboxDeclaration(SANDBOX_CWD_WORKTREE, state);
    return;
  }

  const resolved = resolveVariables(raw, state.variables).trim();
  if (resolved.length === 0 || hasUnknownVariable(resolved)) return;
  if (!isAnchoredPath(resolved) && !resolved.startsWith('$PWD')) return;

  const target = sandboxCwdTarget(raw, cwd, state.variables);
  if (target === null) return;
  state.variables.set(name, target);
  noteSandboxDeclaration(target, state);
}

/**
 * Applies a statement-level `cd` to the tracker.
 *
 * @returns True when the `cd` was a SUBSHELL `cd` — it applies to the remaining
 *          statements on the line and is restored afterwards.
 */
function advanceSandboxCwd(statement: string, state: SandboxCwdState): boolean {
  const trimmed = statement.trim();
  const match = CD_PREFIX.exec(trimmed);
  if (!match) return false;

  const subshell = match[1] !== undefined;
  if (trimmed.includes('$(') || trimmed.includes('`') || trimmed.includes('|')) {
    state.cwd = null;
    return subshell;
  }

  state.cwd = sandboxCwdTarget(match[2] ?? '', state.cwd, state.variables);
  return subshell;
}

/**
 * The effective cwd for an invocation inside `text`: the last inline `cd`
 * between the start of the statement (or the last `;`/`&&`/`(`) and the CLI
 * token wins, which is what makes `OUT="$(cd "$WS" && cli)"` anchored. Falls
 * back to `baseCwd` when the text carries no inline `cd` (issue #503).
 */
function inlineCwdWithin(
  text: string,
  prefixEnd: number,
  baseCwd: string | null,
  state: SandboxCwdState
): { readonly found: boolean; readonly cwd: string | null } {
  INLINE_CD.lastIndex = 0;
  let found = false;
  let cwd = baseCwd;
  let match: RegExpExecArray | null;
  const prefix = text.slice(0, prefixEnd);
  while ((match = INLINE_CD.exec(prefix)) !== null) {
    const start = match.index + (match[0].startsWith('cd') ? 0 : 1);
    if (isProseAt(text, start)) continue;
    found = true;
    cwd = sandboxCwdTarget(match[1], baseCwd, state.variables);
  }
  return { found, cwd };
}

function inlineSandboxCwd(
  statement: string,
  tokenOffset: number,
  state: SandboxCwdState
): string | null {
  const outer = inlineCwdWithin(statement, tokenOffset, state.cwd, state);
  for (const region of shellProgramRegions(statement)) {
    if (tokenOffset <= region.start || tokenOffset > region.end) continue;
    const inner = inlineCwdWithin(region.text, tokenOffset - region.start, outer.cwd, state);
    return inner.found ? inner.cwd : outer.cwd;
  }
  return outer.cwd;
}

/** The last `--workspace` target of an invocation text, when present (#503). */
function workspaceWithin(
  text: string,
  state: SandboxCwdState
): { readonly present: boolean; readonly target: string | null } {
  WORKSPACE_FLAG.lastIndex = 0;
  let present = false;
  let target: string | null = null;
  let match: RegExpExecArray | null;
  while ((match = WORKSPACE_FLAG.exec(text)) !== null) {
    if (isProseAt(text, match.index)) continue;
    present = true;
    target = sandboxCwdTarget(match[1], state.cwd, state.variables);
  }
  return { present, target };
}

/**
 * The last `--workspace` target of an invocation statement, when present. A
 * `sh -c` program's own `--workspace` is honoured when the statement carries
 * none of its own (issue #503).
 */
function sandboxWorkspaceTarget(
  statement: string,
  state: SandboxCwdState
): { readonly present: boolean; readonly target: string | null } {
  const outer = workspaceWithin(statement, state);
  if (outer.present) return outer;
  for (const region of shellProgramRegions(statement)) {
    const inner = workspaceWithin(region.text, state);
    if (inner.present) return inner;
  }
  return { present: false, target: null };
}

/** `--help`/`--version` invocations cannot mutate state. */
function isNonMutatingInvocation(statement: string): boolean {
  return NON_MUTATING_FLAG.test(statement);
}

/** The FIRST invocation that would run outside every sandbox, if any. */
function firstUnanchoredInvocation(
  invocations: readonly SandboxInvocation[]
): SandboxInvocation | null {
  return invocations.find((invocation) => !invocation.anchored) ?? null;
}

/** The display form of the cwd an invocation was judged against. */
function sandboxCwdLabel(cwd: string | null): string {
  if (cwd === SANDBOX_CWD_WORKTREE) return WORKTREE_ROOT_LABEL;
  if (cwd === null) return 'an unknown directory';
  return cwd;
}

/**
 * Emits at most one `sandbox-cwd` or `sandbox-missing` finding per check
 * (issues #440 and #498).
 *
 * `sandbox-cwd` is reserved for a check that DECLARES a recognised sandbox and
 * then runs the CLI outside it. `sandbox-missing` covers the complement: a
 * check that declares none and still runs the CLI outside every sandbox.
 *
 * The walk is cumulative across checks because `toScript()` executes ONE shell:
 * a `cd` or a variable set in check 1 is still in force in check 2. Comment,
 * heredoc and multi-line-quote body lines are skipped, exactly like the other
 * static rules.
 */
export function collectSandboxCwdFindings(
  checks: readonly SmokeCheck[],
  findings: SmokeFinding[]
): void {
  const state: SandboxCwdState = {
    cwd: SANDBOX_CWD_WORKTREE,
    variables: new Map<string, string>(),
    declared: false,
    declaredSandbox: null
  };

  for (const check of checks) {
    const bodyLines = check.body.split('\n');
    const heredocData = heredocDataLines(bodyLines);
    const quotedContinuation = quotedContinuationLines(bodyLines);
    const invocations: SandboxInvocation[] = [];
    // Arming is per CHECK: a declaration in an earlier check does not arm a
    // later block that deliberately runs from the worktree (corpus 315). The
    // cwd and variables still carry, because `toScript()` is ONE shell.
    state.declared = false;
    state.declaredSandbox = null;

    bodyLines.forEach((line, offset) => {
      if (isCommentLineImpl(line) || heredocData.has(offset) || quotedContinuation.has(offset)) {
        return;
      }

      const parentCwd = state.cwd;
      let restoreCwd: string | null | undefined;

      splitStatements(line).forEach((statement) => {
        recordSandboxCwdAssignment(statement, state.cwd, state);

        for (const candidate of mktempCandidates(statement, offset, 0)) {
          if (candidate.implicitTemp) continue;
          noteSandboxDeclaration(
            sandboxCwdTarget(candidate.createdPath, state.cwd, state.variables),
            state
          );
        }
        for (const candidate of [
          mkdirCandidate(statement, offset, 0),
          gitCloneCandidate(statement, offset, 0)
        ]) {
          if (candidate === null) continue;
          noteSandboxDeclaration(
            sandboxCwdTarget(candidate.createdPath, state.cwd, state.variables),
            state
          );
        }

        const subshell = advanceSandboxCwd(statement, state);
        if (subshell && restoreCwd === undefined) restoreCwd = parentCwd;

        if (isInertAssignment(statement)) return;
        const tokenOffset = codeloopInvocationOffset(statement);
        if (tokenOffset === null) return;
        if (isNonMutatingInvocation(statement)) return;

        const cwd = inlineSandboxCwd(statement, tokenOffset, state);
        const workspace = sandboxWorkspaceTarget(statement, state);
        // A known `--workspace` target decides on its own; an absent/unknown
        // one falls back to the effective cwd, and an unknown cwd is fail-open.
        const anchored =
          workspace.present && workspace.target !== null
            ? isWithinSmokeSandbox(workspace.target)
            : cwd === null
              ? true
              : isWithinSmokeSandbox(cwd);

        invocations.push({ offset, anchored, cwd });
      });

      if (restoreCwd !== undefined) state.cwd = restoreCwd;
    });

    const offending = firstUnanchoredInvocation(invocations);
    if (offending === null) continue;

    // Issue #498: an undeclared check whose invocation actually runs outside
    // every sandbox is the residual half of the #370/#440 family. The rule id
    // says "declares no sandbox"; `sandbox-cwd` stays reserved for the check
    // that DOES declare one and then leaves it.
    if (!state.declared) {
      findings.push({
        rule: SMOKE_RULE_SANDBOX_MISSING,
        checkIndex: check.index,
        label: check.label,
        line: check.planLine + 1 + offending.offset,
        excerpt: `${truncateImpl(bodyLines[offending.offset] ?? '')} — declares no sandbox but runs the codeloop CLI from ${sandboxCwdLabel(offending.cwd)}; create and cd into ${SMOKE_SANDBOX_RECOMMENDED_PATH} first`
      });
      continue;
    }

    findings.push({
      rule: SMOKE_RULE_SANDBOX_CWD,
      checkIndex: check.index,
      label: check.label,
      line: check.planLine + 1 + offending.offset,
      excerpt: `${truncateImpl(bodyLines[offending.offset] ?? '')} — declares ${state.declaredSandbox ?? SMOKE_SANDBOX_RECOMMENDED_PATH} but runs the codeloop CLI from ${sandboxCwdLabel(offending.cwd)}; cd into the sandbox first`
    });
  }
}
