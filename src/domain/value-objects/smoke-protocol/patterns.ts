export const FENCE_PREFIX = '```';

export const NUMBERED_LABEL = /^\s*\d+[.)]\s+(.*)$/;

export const BOLD_LABEL = /^\s*\*\*([^*]+)\*\*\s*:?\s*$/;

/**
 * A scaffold placeholder: a bullet whose entire content is a bold label, e.g.
 * `- **Check 1:**`. The generated plan template emits exactly this shape under
 * `### Manual Smoke Test Protocol` for the documented `codeloop yolo` fast
 * path, which never dispatches the PLANNER. Such a section declares NO
 * protocol, so it must read as NOT DECLARED rather than as a broken protocol.
 */
export const PLACEHOLDER_BULLET = /^\s*[-*]\s+\*\*[^*]+\*\*\s*:?\s*$/;

export const SHELL_FENCE_LANGUAGES: ReadonlySet<string> = new Set(['', 'bash', 'sh', 'shell', 'console']);

export const REQUIRE_PATTERN = /require\(\s*['"]([^'"]+)['"]\s*\)/g;

export const FROM_PATTERN = /\bfrom\s+['"]([^'"]+)['"]/g;

export const RELATIVE_MODULE_EXTENSIONS = /\.(?:js|json|mjs|cjs)$/;

export const QUOTED_COMPARISON = /\[\s*"?\$\(.*\)"?\s*={1,2}\s*"[^"]*"\s*\]/;

/**
 * The commands that emit JSON-QUOTED text (issue #327, Defect 1).
 *
 * The old rule was block-scoped: `body.includes('JSON.stringify')` armed the
 * comparison check for EVERY line in the fence, so a fixture-seeding
 * `node -e '…JSON.stringify…'` rejected an unrelated
 * `[ "$(git rev-parse HEAD)" = "$BEFORE" ]`. Attribution is now per command:
 * a comparison is flagged only when the command it compares is one of these.
 *
 * `jq -r` is deliberately NOT a marker — raw output is unquoted text.
 */
export const JSON_QUOTING_MARKERS: readonly RegExp[] = Object.freeze([
  /JSON\.stringify/,
  /\bjson\.dumps\b/,
  /\bjson_encode\b/,
  /\bConvertTo-Json\b/i,
  /\bjq\b[^\n]*?(?:^|\s)(?:-c|--compact-output)(?=\s|$)/
]);

export const FUNCTION_OPEN = /^\s*(?:function\s+)?([A-Za-z_][\w-]*)\s*\(\)\s*\{/;

export const FAIL_WORD = /\bFAIL\b/;

// ---------------------------------------------------------------------------
// Issue #359: the `sandbox-path` rule — a check that invokes the CLI must
// create its directory sandbox under `$HOME/.cache/codeloop/smoke-*`, the only
// root the state guard recognises. A purely textual mirror of the guard's
// semantics; no filesystem probing (SmokeProtocol stays I/O-free).
//
// Issue #364: the rule tracks `cd` per check at STATEMENT granularity (see
// `cwdByStatement`), so a RELATIVE
// `mkdir`/`mktemp` under a sandbox `cd` is recognised, while a `..`-escaped
// path that resolves outside the sandbox is refused. The token heuristic is
// retained only for paths no `cd` can anchor.
// ---------------------------------------------------------------------------

/**
 * A codeloop CLI invocation, anchored at the command token: bare
 * (`codeloop transition`), the shipped launcher (`./bin/codeloop`,
 * `bin/codeloop.js`, `/abs/bin/codeloop`), `node <…>/bin/codeloop.js …`, a shell
 * interpreter holding that script (`bash bin/codeloop.js`), `npx codeloop …`,
 * the deprecated `codeloop` launcher, each optionally prefixed
 * `env [-u AGY_SUBAGENT] …` or `NAME=value` words (issue #503).
 *
 * Quote-precedence (issue #359, I4) is NOT a property of this pattern: for
 * `"node bin/codeloop.js transition …"` inside a `node -e '…'` fixture-seeding
 * script no match exists (quote characters are absent from the boundary class),
 * but for `"env -u AGY_SUBAGENT node bin/codeloop.js …"` the regex re-anchors at
 * the inner `node` token and the boundary class never sees the quote. Whether a
 * match is a real invocation is therefore decided by POSITION in
 * `invokesCodeloopCli` — see `isProseAt`/`chainStart` (issue #362, F2.2).
 */
const CLI_LAUNCHER_TOKEN =
  String.raw`(?:[^\s'"();&|]*\/)?bin\/(?:codeloop|agyloop)(?:\.js)?`;

export const CLI_INVOCATION_PATTERN = new RegExp(
  String.raw`(?:^|[\s;&|(=])(?:env\s+(?:(?:-\S+|[\w=]+)\s+)*|npx\s+)?(?:` +
    String.raw`(?:ba|da|z)?sh\s+\S*bin\/(?:codeloop|agyloop)\.js|` +
    String.raw`node\s+\S*bin\/(?:codeloop|agyloop)\.js|` +
    `${CLI_LAUNCHER_TOKEN}|` +
    String.raw`(?:codeloop|agyloop)(?![\w-]))`
);

/**
 * The `env`/`npx` prefix immediately before a command token, whether or not the
 * prefix is preceded by a quote (issue #362, F2.2). The capture group is the
 * prefix itself, so the caller can recover the exact chain-start offset.
 */
export const ENV_CHAIN_TAIL = /(?:^|[\s;&|(='"])((?:env|npx)\s+(?:(?:-\S+|[\w=]+)\s+)*)$/;

/**
 * The temp roots the guard refuses: `/tmp`, `/var/tmp`, `/dev/shm`, `$TMPDIR`.
 * (The guard's recognised ROOT lives in `smoke-sandbox.ts` since #364 — the old
 * textual prefix list here could not see `cd` or `..`.)
 */
export const TEMP_ROOT_PATTERN = /(?:^|\/)(?:tmp|var\/tmp|dev\/shm)(?:\/|$)|\$\{?TMPDIR\}?/;

export const SMOKE_TOKEN = 'smoke';

export const MKTEMP_TOKEN = /\bmktemp\b/;

/**
 * The `mktemp` DIRECTORY mode: `-d`, clustered (`-dt`), parenthesised
 * (`$(mktemp -d)`), or `--tmpdir[=DIR]`. A bare `mktemp` creates a FILE and is
 * never a sandbox (issue #359, I3.2).
 */
export const MKTEMP_DIR_FLAG = /(?:^|[\s)])-[a-zA-Z]*d[a-zA-Z]*(?=[\s)'`"]|$)|--tmpdir(?:=\S*)?/;

/** An assignment whose value is path-shaped (issue #359, §2.3.3). */
export const PATH_SHAPED_VALUE = /^(?:\/|~|\$HOME|\$\{HOME\}|\$TMPDIR|\$\{TMPDIR\})/;

export const ASSIGNMENT_PATTERN = /^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;

/** A statement whose entire text is `cd <target>` (issue #364). */
export const CD_STATEMENT = /^cd(?:\s+(.*))?$/;

export const QUOTE_CHARS = /["'`]/g;

/**
 * A launcher word as it appears INSIDE a quote (issue #519, absorbing #510).
 * Mirrors `CLI_LAUNCHER_TOKEN` plus the bare binary names, without the
 * `node <script>` / `bash <script>` wrapper spellings: those are prose shapes
 * the whole-statement quoted fixtures rely on.
 */
export const QUOTED_LAUNCHER_WORD = new RegExp(
  String.raw`^(?:(?:[^\s'"();&|]*\/)?bin\/(?:codeloop|agyloop)(?:\.js)?|(?:codeloop|agyloop))$`
);

/** An `env`/`npx` prefix and its own words (`env -u AGY_SUBAGENT`). */
export const QUOTED_COMMAND_PREFIX = /^(?:env|npx)(?:\s+(?:-\S+|[\w=]+))*(?=\s)/;

/** A leading `NAME=value` word of a command line. */
export const QUOTED_COMMAND_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=(?:"(?:[^"\\]|\\.)*"|'[^']*'|\S*)/;

// ---------------------------------------------------------------------------
// Issue #440 / #498 / #503: the `sandbox-cwd` and `sandbox-missing` rules.
//
// `sandbox-path` (issue #359) asks only WHERE a check creates its sandbox. The
// #370 reproduction declared `$HOME/.cache/codeloop/smoke-348/approval`, cd'd to
// the worktree and then ran `transition APPROVAL`, so a legal transition would
// have mutated the LIVE checkpoint while the plan validated clean. Naming a
// sandbox is not entering it.
//
// The walk asks two questions of every non-inert CLI invocation in a check:
//
//   1. Does it run anchored — a `cd` in force at the invocation (direct,
//      same-line, subshell, command substitution, or mktemp/variable
//      indirection), or a `--workspace` target inside a sandbox?
//   2. Did this check DECLARE a recognised sandbox?
//
// Declared + unanchored -> `sandbox-cwd` (issue #440). Undeclared + unanchored
// -> `sandbox-missing` (issue #498): before #498 the walk bailed out on
// `!declared`, so the check that ignored the sandbox contract entirely was the
// only shape that certified clean.
//
// Both rules ask the SAME classifier (issue #503). It recognises the CLI's own
// shipped launcher (`./bin/codeloop`, `bin/codeloop.js`, `$ROOT/bin/codeloop`),
// `NAME=value`-prefixed commands (`AGYLOOP_ALLOW_WORKTREE_ISSUE_MISMATCH=1 …`,
// quoted verbatim in the dispatched implementer/gate prompts), a shell
// interpreter holding the script (`bash bin/codeloop.js`) and a non-prose
// `sh -c '<program>'` wrapper, whose program is read as a statement of its own.
//
// Deliberate boundaries: (a) an invocation anchored by an earlier check's `cd`
// is accepted because `toScript()` executes ONE shell, (b) an UNKNOWN cwd is
// fail-open — historical plans read variables set outside the fence, and the
// runtime `AGYLOOP_SMOKE` guard is the backstop, and (c) a nested `sh -c` is
// followed for DETECTION but judged against the outer program's prefix.
// ---------------------------------------------------------------------------

/** Sentinel cwd for the worktree root the gate executes the script from. */
export const SANDBOX_CWD_WORKTREE = '$PWD';

export const WORKTREE_ROOT_LABEL = 'the worktree root ($PWD)';

/** An invocation carrying one of these flags cannot mutate state. */
export const NON_MUTATING_FLAG = /(?:^|\s)(?:--help|-h|--version|-V)(?=[\s;&|)"']|$)/;

/** `--workspace <path>` / `--workspace=<path>` (and the `-dir` spelling). */
export const WORKSPACE_FLAG = /--workspace(?:-dir)?(?:=|\s+)(\S+)/g;

/** A statement whose trimmed form is `cd <target>`, optionally inside `(`. */
export const CD_PREFIX = /^(\(+\s*)?cd(?:\s+(.*?))?\s*\)*$/;

/** An inline `cd <target>` before a CLI token in the same statement. */
export const INLINE_CD = /(?:^|[\s;&|(])cd\s+("[^"]*"|'[^']*'|\S+)/g;
