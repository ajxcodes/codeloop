import { SmokeProtocolWireValue } from './types';
import { STATUS_PASSED, STATUS_FAILED } from '../../gate-verdicts';
import { SMOKE_SANDBOX_ROOT_DISPLAY, SMOKE_SANDBOX_DIR_PREFIX } from '../smoke-sandbox';

/** Runtime smoke attribution markers (issue #298). */
export const SMOKE_CHECK_MARKER_PREFIX = '__AGYLOOP_SMOKE_CHECK_' as const;

export const SMOKE_CHECK_MARKER_SUFFIX = '__' as const;

export const SMOKE_SCRIPT_SHELL = 'bash' as const;

export const SMOKE_STATUS_PASSED = 'PASSED' as const;

export const SMOKE_STATUS_FAILED = 'FAILED' as const;

/**
 * The RENDERED summary phrase only (issue #311).
 *
 * It is never emitted in a prompt and never accepted on the wire: a prompt that
 * asked for this spelling produced a block `GateResultReport` rejected
 * wholesale, losing the verdict, test counts and command list of a gate that
 * did run. Every prompt and wire surface uses `SMOKE_PROTOCOL_VALUES` below.
 */
export const SMOKE_STATUS_NOT_DECLARED = 'NOT DECLARED' as const;

export const SMOKE_STATUS_TIMED_OUT = 'TIMED_OUT' as const;

/** Wire token for "the plan declares no smoke protocol" (issue #298, #311). */
export const SMOKE_PROTOCOL_NOT_DECLARED = 'NOT_DECLARED' as const;

/**
 * The RENDERED summary value for "an evidence block was filed without a
 * `smokeProtocol`" (issue #338). Lower case on purpose: it is never a wire
 * token and must never be accepted by the parser.
 */
export const SMOKE_PROTOCOL_NOT_REPORTED = 'not reported' as const;

/** The ONLY values the gate prompt may name and the parser may accept (issue #311). */
export const SMOKE_PROTOCOL_VALUES: readonly SmokeProtocolWireValue[] = Object.freeze([
  STATUS_PASSED,
  STATUS_FAILED,
  SMOKE_PROTOCOL_NOT_DECLARED
]);

/** The rendered verdict list, e.g. `PASSED | FAILED | NOT_DECLARED` (issue #311). */
export const SMOKE_PROTOCOL_VOCABULARY = SMOKE_PROTOCOL_VALUES.join(' | ');

/** Static smoke-protocol findings (issue #298). */
export const SMOKE_RULE_QUOTED_JSON_COMPARISON = 'quoted-json-comparison' as const;

export const SMOKE_RULE_BARE_MODULE_PATH = 'bare-module-path' as const;

export const SMOKE_RULE_NO_EXECUTABLE_CHECK = 'no-executable-check' as const;

export const SMOKE_RULE_EMPTY_CHECK = 'empty-check' as const;

/** Static smoke-protocol findings (issue #359). */
export const SMOKE_RULE_SANDBOX_PATH = 'sandbox-path' as const;

/**
 * A check that DECLARES a recognised smoke sandbox but invokes the `codeloop`
 * CLI from outside it (issue #440). `sandbox-path` only asks where the sandbox
 * is created; naming one is not entering it, and the #370 reproduction cd'd
 * back to the worktree before the transition, mutating the live checkpoint.
 */
export const SMOKE_RULE_SANDBOX_CWD = 'sandbox-cwd' as const;

/**
 * A check that invokes the `codeloop` CLI outside every recognised sandbox and
 * never declares one (issue #498). `sandbox-cwd` (#440) only judges a check
 * that NAMES a sandbox; before #498, declaring nothing skipped the rule
 * entirely, so a CLI invocation from the worktree root — whose `.agyloop`
 * symlinks the live checkpoint — certified `executable: true`.
 */
export const SMOKE_RULE_SANDBOX_MISSING = 'sandbox-missing' as const;

/**
 * A check writes a path whose parent directory no earlier statement creates
 * (issue #388). The #382 Smoke 6/7 blocks seeded `.agyloop/tasks/382.json`
 * without `mkdir -p .agyloop/tasks`, so they died before any product code ran
 * while the validator still reported `executable: true`.
 */
export const SMOKE_RULE_MISSING_PARENT_DIRECTORY = 'missing-parent-directory' as const;

/**
 * A check nests a raw `'` inside a single-quoted interpreter program
 * (`node -e '…'`, `bash -c '…'`, issue #467). Bash closes the quoted word at
 * that apostrophe and re-glues the remainder by concatenation, so the program
 * the interpreter receives is NOT the program the plan displays — the #447
 * fence lost the quotes around `'phase/447'` and its needle stopped matching.
 * `bash -n` cannot see this: the mutated script is still syntactically valid,
 * which is why the rule walks the shell word instead of asking bash.
 */
export const SMOKE_RULE_NESTED_SINGLE_QUOTE = 'nested-single-quote' as const;

/**
 * Fixture-consistency findings (issue #413). Each rule is a documented textual
 * mirror of the runtime contract it protects; every filed reproduction was a
 * check whose OWN fixture made the assertion impossible, certified executable
 * until the implementer or gate executed it after the plan digest was pinned.
 */

/**
 * The check's `GATE_REPORT_JSON` fixture declares a `testsStatus` that
 * `normaliseGateTests` rewrites at ingest, yet the check asserts the declared
 * (pre-rewrite) value outside the fixture. Mirrors `normaliseGateTests`.
 */
export const SMOKE_RULE_GATE_REPORT_FIXTURE_CONTRADICTION =
  'gate-report-fixture-contradiction' as const;

/**
 * The check seeds a `.worktrees/<n>-suffix` directory while asserting the
 * worktree-mismatch message. `IssueNumber.inferFromPath` requires
 * `.worktrees/<n>/`, so the guard never fires and the message never prints.
 */
export const SMOKE_RULE_WORKTREE_FIXTURE_UNMATCHED = 'worktree-fixture-unmatched' as const;

/**
 * The check invokes `gate-report --report-file` with no `GATE_REPORT_JSON:`
 * marker anywhere earlier in the protocol. `GateResultReport.parseBlock`
 * refuses it as `missing GATE_REPORT_JSON: block`, so the asserted literal is
 * never printed. Mirrors `parseBlock`.
 */
export const SMOKE_RULE_GATE_REPORT_MARKER_MISSING = 'gate-report-marker-missing' as const;

export const SMOKE_SANDBOX_RECOMMENDED_PATH = `${SMOKE_SANDBOX_ROOT_DISPLAY}/${SMOKE_SANDBOX_DIR_PREFIX}<issue>`;

export const SMOKE_SANDBOX_MANDATE =
  `If you must execute state-mutating commands (e.g. \`codeloop transition\`) or destructive compiles for a smoke test, you MUST clone the repository into an isolated standalone directory **OUTSIDE** the workspace entirely at \`${SMOKE_SANDBOX_RECOMMENDED_PATH}\`. If it is placed anywhere inside the workspace (e.g. \`scratch/\` or \`.worktrees/\`), the CLI will climb the directory tree and corrupt the root \`.agyloop/state.json\`. The tool refuses state mutation inside a smoke-isolation directory it does not recognise as its own sandbox, so use this path exactly. After the smoke test is complete, you MUST destroy this isolated directory to keep the environment clean.` as const;

export const SMOKE_SANDBOX_AGY_SUBAGENT_NOTE =
  'If your harness sets AGY_SUBAGENT=1, prefix state-mutating smoke commands with `env -u AGY_SUBAGENT` so the root-mutation guard does not block them.' as const;

/**
 * The in-repo smoke isolation directory the guard refuses outside a test run
 * (issue #279). Composed from segments so the guard carries no magic path.
 */
export const SMOKE_ISOLATION_ARTIFACTS_DIR = 'artifacts' as const;

export const SMOKE_ISOLATION_ARTIFACTS_PREFIX = 'smoke' as const;

export {
  SMOKE_SANDBOX_HOME_SEGMENTS,
  SMOKE_SANDBOX_DIR_PREFIX,
  SMOKE_SANDBOX_HOME_ANCHOR,
  SMOKE_SANDBOX_ROOT_DISPLAY
} from '../smoke-sandbox';
