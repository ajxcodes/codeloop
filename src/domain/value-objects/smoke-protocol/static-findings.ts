import { REQUIRE_PATTERN, FROM_PATTERN, RELATIVE_MODULE_EXTENSIONS, JSON_QUOTING_MARKERS, FUNCTION_OPEN, QUOTED_COMPARISON, TEMP_ROOT_PATTERN, SMOKE_TOKEN } from './patterns';
import { matchClosingParen, assignmentsByLine, cwdByStatement, resolveVariables, statementKey } from './shell-lex';
import { SmokeCheck, SmokeFinding } from './types';
import { SMOKE_RULE_GATE_REPORT_FIXTURE_CONTRADICTION, SMOKE_RULE_WORKTREE_FIXTURE_UNMATCHED, SMOKE_RULE_GATE_REPORT_MARKER_MISSING, SMOKE_RULE_NESTED_SINGLE_QUOTE, SMOKE_RULE_EMPTY_CHECK, SMOKE_RULE_QUOTED_JSON_COMPARISON, SMOKE_RULE_BARE_MODULE_PATH, SMOKE_RULE_SANDBOX_PATH, SMOKE_SANDBOX_RECOMMENDED_PATH } from './constants';
import { heredocDataLines, SHELL_PROGRAM_WRAPPER, readQuotedProgram } from './quoted-program';
import { invokesCodeloopCli, sandboxCandidates } from './sandbox-candidates';
import { HEADING_NUMBER_PREFIX, isCommentLine as isCommentLineImpl, truncate as truncateImpl } from '../markdown';
import { parseGateReportFixtures, blankFixtureSpans, lineOffsetOf, assertsWorktreeMismatch, findUnmatchableWorktreeLiterals, hasGateReportMarker, producesGateReportMarker, assertsGateReportMarkerRefusal, gateReportReportFileLines } from '../gate-report-fixture';
import { normaliseGateTests } from '../gate-result-report';
import { resolvePathAgainstCwd, isWithinSmokeSandbox } from '../smoke-sandbox';

const NODE_BUILTINS: ReadonlySet<string> = new Set([
  'assert',
  'async_hooks',
  'buffer',
  'child_process',
  'cluster',
  'console',
  'constants',
  'crypto',
  'dgram',
  'diagnostics_channel',
  'dns',
  'domain',
  'events',
  'fs',
  'http',
  'http2',
  'https',
  'inspector',
  'module',
  'net',
  'os',
  'path',
  'perf_hooks',
  'process',
  'punycode',
  'querystring',
  'readline',
  'repl',
  'stream',
  'string_decoder',
  'sys',
  'timers',
  'tls',
  'trace_events',
  'tty',
  'url',
  'util',
  'v8',
  'vm',
  'wasi',
  'worker_threads',
  'zlib'
]);

export function stripNumbering(title: string): string {
  return title.replace(HEADING_NUMBER_PREFIX, '').trim();
}

function isRelativeOrBuiltinSpecifier(specifier: string): boolean {
  if (specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('node:')) {
    return true;
  }
  return NODE_BUILTINS.has(specifier);
}

function bareModuleSpecifier(line: string): string | null {
  for (const pattern of [REQUIRE_PATTERN, FROM_PATTERN]) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(line)) !== null) {
      const specifier = match[1];
      if (!RELATIVE_MODULE_EXTENSIONS.test(specifier)) continue;
      if (isRelativeOrBuiltinSpecifier(specifier)) continue;
      return specifier;
    }
  }
  return null;
}

/** True when the text routes its output through JSON quoting (issue #327). */
function hasJsonMarker(text: string): boolean {
  return JSON_QUOTING_MARKERS.some((marker) => marker.test(text));
}

/**
 * Extracts the balanced body of every `$( … )` group on a line (issue #327).
 *
 * Single-quoted spans are skipped, so a shell snippet that merely EMBEDS a
 * `$(…)` inside `node -e '…'` is not mistaken for a substitution. Nested
 * substitutions (`$(state "$(cat id)")`) yield both bodies. Returns `[]` when
 * the line's parentheses are unbalanced.
 */
function commandSubstitutions(line: string): string[] {
  const bodies: string[] = [];
  let inSingleQuote = false;

  for (let index = 0; index < line.length; index++) {
    const char = line[index];

    if (char === "'") {
      inSingleQuote = !inSingleQuote;
      continue;
    }
    if (inSingleQuote) continue;
    if (char !== '$' || line[index + 1] !== '(') continue;

    let depth = 1;
    let cursor = index + 2;
    let nestedSingleQuote = false;
    for (; cursor < line.length; cursor++) {
      const inner = line[cursor];
      if (inner === "'") {
        nestedSingleQuote = !nestedSingleQuote;
        continue;
      }
      if (nestedSingleQuote) continue;
      if (inner === '(') {
        depth++;
      } else if (inner === ')') {
        depth--;
        if (depth === 0) break;
      }
    }

    if (depth !== 0) return [];

    bodies.push(line.slice(index + 2, cursor));
    index = cursor;
  }

  // Nested substitutions live inside the bodies just collected.
  return [...bodies, ...bodies.flatMap((body) => commandSubstitutions(body))];
}

/**
 * The shell functions defined in a check whose BODY routes output through JSON
 * quoting (issue #327). Computed once per check, so a comparison that calls one
 * of them is still attributed to the JSON-producing command.
 */
function jsonQuotingFunctions(bodyLines: readonly string[]): Set<string> {
  const functions = new Set<string>();
  let openFunction: string | null = null;

  for (const line of bodyLines) {
    if (openFunction === null) {
      const match = FUNCTION_OPEN.exec(line);
      if (!match) continue;
      openFunction = match[1];
    }

    if (hasJsonMarker(line)) {
      functions.add(openFunction);
    }

    // A line ending in `}` closes the function, covering both the one-line and
    // the multi-line definition shape.
    if (line.trim().endsWith('}')) {
      openFunction = null;
    }
  }

  return functions;
}

/**
 * True only when THIS comparison compares JSON-QUOTED output (issue #327,
 * Defect 1) — not merely because the fence contains a JSON marker somewhere.
 */
function isQuotedJsonComparison(line: string, jsonFunctions: ReadonlySet<string>): boolean {
  if (!QUOTED_COMPARISON.test(line)) return false;
  if (hasJsonMarker(line)) return true;

  for (const body of commandSubstitutions(line)) {
    if (hasJsonMarker(body)) return true;
    const command = body.trim().split(/\s+/)[0] ?? '';
    if (jsonFunctions.has(command.replace(/[;"']/g, ''))) return true;
  }

  return false;
}

/**
 * True when `target` sits inside a quoted string on `line` — plan TEXT that the
 * shell never executes (issue #362, F2.2; #359 I4).
 *
 * Single quotes are inert. Inside double quotes a `$( … )` or backtick group
 * still EXECUTES, so those regions are not prose — which keeps
 * `OUT="$(codeloop next --json)"` an invocation while
 * `"env -u AGY_SUBAGENT node bin/codeloop.js …"` seeded as data is not.
 * Deleting quoted spans wholesale was rejected: it loses
 * `node "$ROOT/bin/codeloop.js"`, whose binary path is itself quoted.
 */
export function isProseAt(line: string, target: number): boolean {
  let index = 0;

  while (index < line.length) {
    const char = line[index];

    if (char === '\\') {
      index += 2;
      continue;
    }

    if (char === "'") {
      const close = line.indexOf("'", index + 1);
      const end = close === -1 ? line.length : close;
      if (target > index && target < end) return true;
      index = end + 1;
      continue;
    }

    if (char === '"') {
      index++;
      while (index < line.length) {
        const inner = line[index];
        if (inner === '\\') {
          if (index === target) return true;
          index += 2;
          continue;
        }
        if (inner === '"') {
          index++;
          break;
        }
        if (inner === '$' && line[index + 1] === '(') {
          const close = matchClosingParen(line, index + 1);
          if (close === -1) return false;
          if (target > index + 1 && target < close) return false;
          index = close + 1;
          continue;
        }
        if (inner === '`') {
          const close = line.indexOf('`', index + 1);
          if (close === -1) return false;
          if (target > index && target < close) return false;
          index = close + 1;
          continue;
        }
        if (index === target) return true;
        index++;
      }
      continue;
    }

    if (char === '`') {
      const close = line.indexOf('`', index + 1);
      if (close === -1) return false;
      // A backtick group is a command substitution: it executes.
      if (target > index && target < close) return false;
      index = close + 1;
      continue;
    }

    if (index === target) return false;
    index++;
  }

  return false;
}

/**
 * Emits the three fixture-consistency findings (issue #413) in protocol order.
 *
 * Rule A (`gate-report-fixture-contradiction`) asks the REAL
 * `normaliseGateTests` what the runtime will record, then fires only when the
 * check asserts the declared (pre-rewrite) status outside the fixture.
 *
 * Rule B (`worktree-fixture-unmatched`) is armed by the assertion text, not by
 * the directory name, because `.worktrees/<n>-suffix` is a legitimate
 * orphan-cleanup fixture.
 *
 * Rule C (`gate-report-marker-missing`) carries `markerAvailable` across
 * checks: the gate executes ONE script, so a marker seeded by an earlier check
 * is legitimate.
 */
export function collectFixtureFindings(
  checks: readonly SmokeCheck[],
  findings: SmokeFinding[]
): void {
  let markerAvailable = false;

  for (const check of checks) {
    const body = check.body;

    // Rule A — the fixture declares a value normalisation rewrites.
    const fixtures = parseGateReportFixtures(body);
    const blanked = blankFixtureSpans(
      body,
      fixtures.map((fixture) => fixture.span)
    );
    for (const fixture of fixtures) {
      const normalisation = normaliseGateTests(fixture.report);
      if (!normalisation.rewritten) continue;
      if (fixture.report.testsStatus === normalisation.testsStatus) continue;
      const asserted = blanked
        .split('\n')
        .some(
          (line) =>
            !isCommentLineImpl(line) && line.includes(fixture.report.testsStatus)
        );
      if (!asserted) continue;
      findings.push({
        rule: SMOKE_RULE_GATE_REPORT_FIXTURE_CONTRADICTION,
        checkIndex: check.index,
        label: check.label,
        line: check.planLine + 1 + lineOffsetOf(body, fixture.markerOffset),
        excerpt: truncateImpl(
          `declared "${fixture.report.testsStatus}" but normaliseGateTests records "${normalisation.testsStatus}"`
        )
      });
    }

    // Rule B — an armed check whose cwd fixture `inferFromPath` cannot match.
    if (assertsWorktreeMismatch(body)) {
      const [first] = findUnmatchableWorktreeLiterals(body);
      if (first) {
        findings.push({
          rule: SMOKE_RULE_WORKTREE_FIXTURE_UNMATCHED,
          checkIndex: check.index,
          label: check.label,
          line: check.planLine + 1 + first.lineOffset,
          excerpt: truncateImpl(
            `${first.literal} — IssueNumber.inferFromPath matches .worktrees/<n>/ only, so the mismatch guard never fires`
          )
        });
      }
    }

    // Rule C — a `--report-file` fixture no marker can make parseBlock accept.
    // Both the marker producer and the refusal exemption are comment-aware: a
    // `#`/`//` line that names either must not decide the rule.
    const markerInCheck = hasGateReportMarker(body) || producesGateReportMarker(body);
    const assertsMarkerRefusal = assertsGateReportMarkerRefusal(body);
    if (!markerInCheck && !markerAvailable && !assertsMarkerRefusal) {
      for (const lineOffset of gateReportReportFileLines(body)) {
        findings.push({
          rule: SMOKE_RULE_GATE_REPORT_MARKER_MISSING,
          checkIndex: check.index,
          label: check.label,
          line: check.planLine + 1 + lineOffset,
          excerpt:
            '--report-file fixture has no GATE_REPORT_JSON: marker; GateResultReport.parseBlock refuses it as "missing GATE_REPORT_JSON: block"'
        });
      }
    }
    markerAvailable = markerAvailable || markerInCheck;
  }
}

/**
 * Emits one `nested-single-quote` finding per interpreter wrapper whose
 * single-quoted program closes early (issue #467).
 *
 * The #447 plan's Check 2 nested a raw apostrophe inside `node -e '…'`; bash
 * closed the word there, node received a different needle, and the check that
 * approval had certified `executable: true` failed verbatim at the gate. The
 * refusal happens here, before the plan digest is pinned — execution never
 * rewrites the fence (`toScript` stays byte-identical to the approved plan).
 *
 * Heredoc DATA is blanked to spaces first (line offsets survive) so a fixture
 * that merely documents the shape is not scanned. Comment lines and quoted
 * prose are skipped for the same reason: `# then run node -e '…'` and
 * `assert.ok(x.includes("node -e '…'"))` are not programs.
 */
function collectNestedSingleQuoteFindings(
  checkIndex: number,
  label: string,
  fenceStartLine: number,
  bodyLines: readonly string[],
  findings: SmokeFinding[]
): void {
  const heredocData = heredocDataLines(bodyLines);
  const maskedLines = bodyLines.map((line, offset) =>
    heredocData.has(offset) ? ' '.repeat(line.length) : line
  );
  const masked = maskedLines.join('\n');

  SHELL_PROGRAM_WRAPPER.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SHELL_PROGRAM_WRAPPER.exec(masked)) !== null) {
    const openIndex = match.index + match[0].length - 1;
    const openingOffset = lineOffsetOf(masked, match.index);
    const openingLine = maskedLines[openingOffset] ?? '';
    const lineStart = match.index === 0 ? 0 : masked.lastIndexOf('\n', match.index - 1) + 1;

    if (isCommentLineImpl(openingLine) || isProseAt(openingLine, match.index - lineStart)) {
      SHELL_PROGRAM_WRAPPER.lastIndex = openIndex + 1;
      continue;
    }

    const program = readQuotedProgram(masked, openIndex);

    if (program.offendingOffset !== null) {
      const offset = lineOffsetOf(masked, program.offendingOffset);
      findings.push({
        rule: SMOKE_RULE_NESTED_SINGLE_QUOTE,
        checkIndex,
        label,
        line: fenceStartLine + 1 + offset,
        // The remedy rides AFTER truncation, so the 160-char cap cannot cut it.
        excerpt: `${truncateImpl(bodyLines[offset] ?? '')} — a raw ' inside the single-quoted program ends it early; use '"'"', '\\'' or a heredoc`
      });
    } else if (program.unterminated) {
      findings.push({
        rule: SMOKE_RULE_NESTED_SINGLE_QUOTE,
        checkIndex,
        label,
        line: fenceStartLine + 1 + openingOffset,
        excerpt: `${truncateImpl(bodyLines[openingOffset] ?? '')} — the single-quoted program never closes; close it with ' or use a heredoc`
      });
    }

    // Advance past the walked word: a payload that documents the wrapper
    // shape must not be reported twice.
    SHELL_PROGRAM_WRAPPER.lastIndex = Math.max(program.endOffset, openIndex + 1);
  }
}

export function collectFindings(
  checkIndex: number,
  label: string,
  fenceStartLine: number,
  bodyLines: readonly string[],
  findings: SmokeFinding[]
): void {
  const hasExecutableLine = bodyLines.some((line) => !isCommentLineImpl(line));
  if (!hasExecutableLine) {
    findings.push({
      rule: SMOKE_RULE_EMPTY_CHECK,
      checkIndex,
      label,
      line: fenceStartLine,
      excerpt: truncateImpl(label)
    });
    return;
  }

  // Issue #467: a raw apostrophe inside a single-quoted interpreter program is
  // refused before the plan digest is pinned, not after a full gate round.
  collectNestedSingleQuoteFindings(checkIndex, label, fenceStartLine, bodyLines, findings);

  // The function set is per CHECK, not per fence-wide substring search.
  const jsonFunctions = jsonQuotingFunctions(bodyLines);

  bodyLines.forEach((line, offset) => {
    const lineNumber = fenceStartLine + 1 + offset;
    const trimmed = line.trim();
    if (isCommentLineImpl(line)) return;

    if (isQuotedJsonComparison(line, jsonFunctions)) {
      findings.push({
        rule: SMOKE_RULE_QUOTED_JSON_COMPARISON,
        checkIndex,
        label,
        line: lineNumber,
        excerpt: truncateImpl(trimmed)
      });
    }

    const bareSpecifier = bareModuleSpecifier(line);
    if (bareSpecifier !== null) {
      findings.push({
        rule: SMOKE_RULE_BARE_MODULE_PATH,
        checkIndex,
        label,
        line: lineNumber,
        excerpt: truncateImpl(trimmed)
      });
    }
  });

  // Issue #359, §2.3: a check that invokes the CLI must sandbox where the
  // state guard recognises it. One finding per offending line (I2: the
  // analysis never taints a sibling check that does not invoke the CLI).
  if (bodyLines.some((line) => invokesCodeloopCli(line))) {
    // Issue #362, F2.3: variables visible at the candidate's line are resolved
    // BEFORE both tests, so `mktemp -d "$SANDBOX/smoke-…"` (the #284 shape) is
    // recognised — while a variable that resolves onto `/tmp` is still
    // flagged, because resolution cannot launder a temp root.
    //
    // Issue #364: the cwd is tracked per check, so a RELATIVE path under a
    // sandbox `cd` is recognised (#354 shape) and a `..`-escaped path that
    // resolves outside the sandbox is refused. A path no `cd` can anchor keeps
    // the token heuristic (SP15: a bare relative `artifacts/smoke359` stays
    // flagged).
    const assignments = assignmentsByLine(bodyLines);
    const cwds = cwdByStatement(bodyLines, assignments);
    const flaggedOffsets = new Set<number>();
    for (const candidate of sandboxCandidates(bodyLines)) {
      if (flaggedOffsets.has(candidate.offset)) continue;
      const resolved = resolveVariables(
        candidate.createdPath,
        assignments.get(candidate.offset) ?? new Map<string, string>()
      );
      const cwdBefore = cwds.get(statementKey(candidate.offset, candidate.statement)) ?? null;
      const absolute = resolvePathAgainstCwd(cwdBefore, resolved);
      if (absolute !== null && isWithinSmokeSandbox(absolute)) continue;
      const display = absolute ?? resolved;
      const offending =
        candidate.implicitTemp || TEMP_ROOT_PATTERN.test(display) || display.includes(SMOKE_TOKEN);
      if (!offending) continue;
      flaggedOffsets.add(candidate.offset);
      // The required path rides in `excerpt` AFTER truncation, so the 160-char
      // cap can never cut it.
      findings.push({
        rule: SMOKE_RULE_SANDBOX_PATH,
        checkIndex,
        label,
        line: fenceStartLine + 1 + candidate.offset,
        excerpt: `${truncateImpl(bodyLines[candidate.offset])} — required sandbox: ${SMOKE_SANDBOX_RECOMMENDED_PATH}`
      });
    }
  }
}
