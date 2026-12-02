import { SMOKE_PROTOCOL_NOT_DECLARED } from './constants';
import { STATUS_PASSED, STATUS_FAILED } from '../../gate-verdicts';

export interface SmokeCheck {
  /** 1-based position within the protocol. */
  readonly index: number;
  readonly label: string;
  /** The fenced body exactly as written. */
  readonly body: string;
  /** 1-based plan line of the opening fence. */
  readonly planLine: number;
}

export interface SmokeFinding {
  readonly rule: string;
  /** 0 when the finding is about the section as a whole. */
  readonly checkIndex: number;
  readonly label: string;
  /** 1-based plan line of the offending text. */
  readonly line: number;
  readonly excerpt: string;
}

export interface SmokeFailure {
  readonly checkIndex: number;
  readonly label: string;
  readonly planLine: number;
  /** The first `FAIL` line of the output, when one was printed. */
  readonly failLine: string | null;
}

/** One directory-sandbox creation found on a check-body line. */
export interface SandboxCandidate {
  /** 0-based offset of the offending line within the fence body. */
  readonly offset: number;
  /** 0-based index of the STATEMENT on that line that performs the creation. */
  readonly statement: number;
  /** The created path as written (quotes stripped); the line itself for an implicit temp root. */
  readonly createdPath: string;
  /** True when `mktemp -d` names no root: the OS temp dir is implied (I3.3). */
  readonly implicitTemp: boolean;
}

/** One `(ba|da|z)?sh -c '<program>'` program exposed as its own statement (#503). */
export interface ShellProgramRegion {
  /** The RAW source slice between the quotes — offsets map 1:1 onto the statement. */
  readonly text: string;
  /** Offset of the first content character in the statement. */
  readonly start: number;
  /** Offset of the closing quote. */
  readonly end: number;
}

/** One non-inert CLI invocation and the cwd it was judged against. */
export interface SandboxInvocation {
  /** 0-based offset of the line within the check body. */
  readonly offset: number;
  /** True when a `cd`/`--workspace` anchored the invocation inside a sandbox. */
  readonly anchored: boolean;
  /** The effective cwd at the invocation; `null` when unknown. */
  readonly cwd: string | null;
}

/** The cumulative cwd/variable tracker for ONE shell script. */
export interface SandboxCwdState {
  /** `SANDBOX_CWD_WORKTREE`, a resolved path, or `null` when unknown. */
  cwd: string | null;
  /** Variables the rule resolved itself; separate from `assignmentsByLine`. */
  readonly variables: Map<string, string>;
  /** True once a declared path resolves inside a recognised sandbox. */
  declared: boolean;
  /** The first such declaration, for the finding excerpt. */
  declaredSandbox: string | null;
}

export interface WriteTarget {
  /** 0-based offset of the line within the check body. */
  readonly offset: number;
  /** 0-based index of the statement on that line. */
  readonly statement: number;
  /** The path as written (quotes stripped, variables unresolved). */
  readonly path: string;
}

export interface CreatedDirectory {
  readonly path: string;
  /** `mkdir -p` guarantees every ancestor; plain `mkdir` guarantees only itself. */
  readonly recursive: boolean;
  /**
   * True for a creator that only creates its LAST component (issue #519's
   * `cp -a`): crediting it is honest only when its own parent already exists,
   * because `cp` cannot create a missing ancestor.
   */
  readonly requiresParent?: boolean;
}

export interface QuotedProgram {
  /** The program bash hands the interpreter, sanctioned escapes decoded. */
  readonly program: string;
  /** Offset of the apostrophe that closed the word early, or null. */
  readonly offendingOffset: number | null;
  /** Index just past the closing quote; `body.length` when the word never closes. */
  readonly endOffset: number;
  /** True when no terminating quote exists. */
  readonly unterminated: boolean;
}

export interface DoubleQuotedSegment {
  /** The segment with bash's double-quote escapes decoded. */
  readonly text: string;
  /** Index just past the closing `"`, or `body.length` when it never closes. */
  readonly endOffset: number;
  readonly closed: boolean;
}

/** One line of a shell function body, carrying its real check-body offset. */
export interface ShellFunctionLine {
  readonly text: string;
  /** 0-based offset of the line inside the check body. */
  readonly offset: number;
}

/** A top-level `name() { … }` / `function name { … }` definition (issue #519). */
export interface ShellFunctionDefinition {
  readonly name: string;
  readonly lines: readonly ShellFunctionLine[];
}

/** The state the parent lint carries ACROSS checks: one script, executed once. */
export interface ParentLintShared {
  readonly covered: Set<string>;
  readonly cliRoots: Set<string>;
  cliInUnknownCwd: boolean;
}

/** The assignment/cwd state the parent lint carries through one body walk. */
export interface ParentLintCursor {
  visible: ReadonlyMap<string, string>;
  cwd: string | null;
}

/** Everything one check's parent-lint walk needs (issue #519). */
export interface ParentLintContext {
  readonly check: SmokeCheck;
  readonly shared: ParentLintShared;
  readonly definitions: ReadonlyMap<string, ShellFunctionDefinition>;
  readonly heredocData: ReadonlySet<number>;
  readonly quotedContinuation: ReadonlySet<number>;
  readonly reportedOffsets: Set<number>;
  readonly activeHelpers: Set<string>;
  readonly findings: SmokeFinding[];
}

/**
 * The ONE smoke-protocol vocabulary (issue #311).
 *
 * `GateResultReport.readSmokeProtocol` validates against this list and the gate
 * prompt names the same list, so the prompt can no longer ask for a token the
 * parser rejects (the `NOT DECLARED` / `NOT_DECLARED` divergence).
 */
export type SmokeProtocolWireValue =
  | typeof STATUS_PASSED
  | typeof STATUS_FAILED
  | typeof SMOKE_PROTOCOL_NOT_DECLARED;
