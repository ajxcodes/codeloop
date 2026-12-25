export interface CliOptions {
  workspaceDir?: string;
  commitAfter: boolean;
  yolo: boolean;
  dryRun: boolean;
  issue: string | null;
  title: string | null;
  type: string | null;
  configPath: string | null;
  refresh: boolean;
  help: boolean;
  version: boolean;
  stageArg: string | null;
  roleArg: string | null;
  yes: boolean;
  message: string | null;
  staged: boolean;
  worktree: boolean;
  noWorktree: boolean;
  /** Explicit opt-out of configured inbound ingest (issue #609). */
  noIngest: boolean;
  /** Explicit opt-out of the INTERVIEW gate (issue #610). */
  skipInterview: boolean;
  /** `--answers-file <path|->` for `codeloop interview` (issue #610). */
  answersFile: string | null;
  /** True when `--answers-file` was PRESENT. */
  answersFileRequested: boolean;
  /** Read interview answers JSON from stdin (issue #610). */
  answersStdin: boolean;
  /** `--ingest-source <name>` (issue #609). */
  ingestSource: string | null;
  /** True when `--ingest-source` was PRESENT, whether or not it carried a value. */
  ingestSourceRequested: boolean;
  /** `--ingest-status <status>` (issue #609). */
  ingestStatus: string | null;
  /** True when `--ingest-status` was PRESENT, whether or not it carried a value. */
  ingestStatusRequested: boolean;
  /** `--digest-file <path|->` (issue #609). */
  digestFile: string | null;
  /** True when `--digest-file` was PRESENT, whether or not it carried a value. */
  digestFileRequested: boolean;
  /**
   * Issue #514 AC3: skip the automatic collector sync before implementation.
   * `codeloop implement --no-sync` must not wait on a full merged-PR walk.
   */
  noSync: boolean;
  keepWorktree: boolean;
  json: boolean;
  /** Concise `status --simple` surface (issue #575). */
  simple: boolean;
  baseBranch: string | null;
  phaseBranch: string | null;
  worktreeSubcommand: string | null;
  worktreeTarget: string | null;
  /**
   * `worktree remove`-scoped opt-in (#282): clear a checkpoint descriptor whose
   * worktree directory is already gone. The plain command keeps refusing a
   * missing path (AC-2); this is the remediation the stale-descriptor
   * diagnostics print, and it never touches the filesystem.
   */
  pruneStale: boolean;
  subagents: boolean;
  all: boolean;
  critiqueSubcommand: string | null;
  /** `ether` subcommand (`status` default, or `install`/`update`; issue #608). */
  etherSubcommand: string | null;
  opencodeSubcommand: string | null;
  /** `lease` subcommand (`status` default, or `heartbeat`; issue #606). */
  leaseSubcommand: string | null;
  /** `await-ci` subcommand (`status` default, `tick`, or `poll`; issue #601). */
  awaitCiSubcommand: string | null;
  model: string | null;
  force: boolean;
  triageAction: string | null;
  step: boolean;
  messageFile: string | null;
  createPr: boolean;
  quarantine: boolean;
  /**
   * `--no-quarantine` / `--keep-worktrees` (issue #266 AC-5): abort without
   * relocating the task worktree's uncommitted work.
   */
  noQuarantine: boolean;
  /**
   * Signal disposition override (issue #542): `'abort'` makes every registered
   * signal run the emergency abort; `'off'` makes every signal passive. `null`
   * keeps the per-signal defaults (`SIGUSR1` aborts, `SIGINT`/`SIGTERM`
   * preserve). Precedence is flag > `CODELOOP_SIGNAL_ABORT` > default.
   */
  signalAbort: 'abort' | 'off' | null;
  reason: string | null;
  retryAfter: string | null;
  /**
   * `next`-scoped explicit opt-in (issue #237): on a COMPLETED checkpoint,
   * reset it and re-open at DISCOVERY. Plain `next` never mutates a checkpoint.
   */
  restart: boolean;
  /**
   * Explicit opt-in (issue #237): bypass the DISCOVERY RCA park. Threaded
   * `CliOptions -> RunLifecycleParams -> StartPlanningParams` and recorded in
   * history metadata so a bypassed RCA gate stays auditable.
   */
  skipDiscovery: boolean;
  /**
   * The path of the file carrying the dispatched Reviewer subagent's verdict
   * block (issue #269). Read by `codeloop review`.
   */
  verdictFile: string | null;
  /**
   * The dispatched Reviewer subagent's verdict block, inline (issue #269).
   */
  reviewOutput: string | null;
  /**
   * True when `--verdict-file` was PRESENT on the command line, whether or
   * not it carried a value (issue #269, R1).
   *
   * A present-but-valueless verdict flag is a LOUD failure, never a
   * fall-through to the critique path: the fall-through records a `SKIPPED`
   * verdict, which silently downgrades the reviewer's real one. The marker is
   * what makes "the flag was there but its value was missing" distinguishable
   * from "the flag was never given".
   */
  verdictFileRequested: boolean;
  /**
   * True when `--review-output` was PRESENT on the command line, whether or
   * not it carried a value (issue #269, R1).
   */
  reviewOutputRequested: boolean;
  /**
   * Read the dispatched Reviewer subagent's verdict block from stdin
   * (issue #269).
   */
  verdictStdin: boolean;
  /**
   * The path of a critique CLI JSON report to cross-check the filed verdict
   * against (issue #297), or the literal `-` for stdin.
   *
   * This is the hermetic Tier 1 evidence channel: supplying it suppresses the
   * critique subprocess but NOT the two-tier invariant.
   */
  critiqueReport: string | null;
  /** True when `--critique-report` was PRESENT, whether or not it carried a value. */
  critiqueReportRequested: boolean;
  /**
   * The path of the dispatched GATE subagent's evidence block (issue #284), or
   * the literal `-` for stdin.
   */
  reportFile: string | null;
  /** Read the gate's evidence block from stdin (issue #284). */
  reportStdin: boolean;
  /** True when `--report-file` was PRESENT, whether or not it carried a value. */
  reportFileRequested: boolean;
  /**
   * The path of the implementer's `PLAN_DEVIATION:` block (issue #432), or the
   * literal `-` for stdin.
   */
  deviationFile: string | null;
  /** Read the implementer's deviation block from stdin (issue #432). */
  deviationStdin: boolean;
  /** True when `--deviation-file` was PRESENT, whether or not it carried a value. */
  deviationFileRequested: boolean;
  /** The deviation id to acknowledge (issue #432). */
  ack: string | null;
  /** True when `--ack` was PRESENT, whether or not it carried a value. */
  ackRequested: boolean;
  /**
   * An operator-supplied plan file (issue #267). When present it is the plan
   * the lifecycle executes, and no competing plan directory is scaffolded.
   */
  planPath: string | null;
  /** An operator-supplied plan directory (issue #267). */
  planDir: string | null;
  /** True when `--plan-path` was PRESENT, whether or not it carried a value. */
  planPathRequested: boolean;
  /** True when `--plan-dir` was PRESENT, whether or not it carried a value. */
  planDirRequested: boolean;
  /**
   * The operator refutations carried by `--refute` (issue #349), in
   * command-line order. Parsed into `FindingRefutation` instances at the
   * `runCli` chokepoint, before any repository is constructed.
   */
  refuteSpecs: string[];
  /** True when `--refute` was PRESENT, whether or not it carried a value. */
  refuteRequested: boolean;
  /**
   * Raw `-i` / `--issues` tokens (issue #557). Repeatable and kept verbatim
   * (`'1,2'` stays one token) so the use case can report a typed error for a
   * bad entry instead of the parser guessing.
   */
  migrationIssues: string[];
  /** True when `-i` / `--issues` was PRESENT, whether or not it carried a value. */
  migrationIssuesRequested: boolean;
  /** `--source <owner/repo>` (default: the current repository). */
  migrationSource: string | null;
  /** `--dest <owner/repo>` (required). */
  migrationDest: string | null;
  /** `--milestone <title>`, validated against the destination. */
  migrationMilestone: string | null;
  /** `--add-label <label>` (repeatable, never mapped). */
  migrationAddLabels: string[];
  /** `--map-label FROM=TO` (repeatable; raw specs). */
  migrationLabelMaps: string[];
  /** `--rewrite-ref OLD=NEW` (repeatable; raw specs). */
  migrationRefRewrites: string[];
  /** False when `--no-comments` is given (default: copy comments). */
  migrationCopyComments: boolean;
  /** True when `--keep-source` is given (no back-link, no close). */
  migrationKeepSource: boolean;
  /** `--plans-dir <dir>` (default: `<workspace>/artifacts/plans`). */
  migrationPlansDir: string | null;
  /** True when `--create-plan-dir` is given (opt-in to creating a plan dir). */
  migrationCreatePlanDir: boolean;
  /**
   * Migration-only value flags that were PRESENT without a value (issue #557,
   * review round 1), in command-line order.
   *
   * A value flag followed by another flag — `--milestone --keep-source` — must
   * never be silently dropped: that would run a real migration with no
   * milestone. `runCli` refuses every entry here before any command body runs.
   */
  migrationValuelessFlags: string[];
  /** Operator free-text note for `triage --feedback` (issue #574). */
  feedback: string | null;
  /** True when `--feedback` was PRESENT, whether or not a value followed. */
  feedbackRequested: boolean;
  /** `--action <action>` value for `triage propose`. */
  action: string | null;
  /** True when `--action` was PRESENT, whether or not a value followed. */
  actionRequested: boolean;
  /** `--out <path>` explicit prompt output path (phase prompt only, issue #593). */
  outPath: string | null;
  /** True when `--out` was PRESENT, whether or not it carried a value. */
  outPathRequested: boolean;
  /**
   * The path of a per-stage token-usage JSON payload for `codeloop usage`
   * (issue #604), or the literal `-` for stdin.
   */
  usageFile: string | null;
  /** True when `--usage-file` was PRESENT, whether or not it carried a value. */
  usageFileRequested: boolean;
  /** First-class phase orchestration subcommand and arguments (issue #593). */
  phaseSubcommand: string | null;
  phaseArgs: readonly string[];
  /** Milestone argument for `codeloop swarm <milestone>` (issue #612). */
  swarmMilestone: string | null;
  /** `--mode <serial|swarm|hybrid>` (issue #612). */
  mode: string | null;
  /** True when `--mode` was PRESENT, whether or not it carried a value. */
  modeRequested: boolean;
  /** `--notes <text>` value for `triage propose`. */
  notes: string | null;
  /** True when `--notes` was PRESENT, whether or not a value followed. */
  notesRequested: boolean;
  /** Per-task clean-room input restriction policy (issue #614). */
  cleanRoom: boolean;
  cleanRoomAllowedInputs: string[];
  cleanRoomForbiddenPaths: string[];
  cleanRoomAllowRequested: boolean;
  cleanRoomForbidRequested: boolean;
  cleanRoomValuelessFlags: string[];
}

export interface ParsedCliArgs {
  command: string | null;
  options: CliOptions;
  /**
   * Tokens the parser did not recognise (issue #248). The parser never throws
   * and never drops a token silently: `runCli` rejects the invocation before
   * any command body runs, so a misspelled safety switch (`--dry-runn`) is a
   * hard error instead of a destructive operation.
   */
  unknownFlags: readonly string[];
}

/**
 * A gate pause read straight off the persisted checkpoint.
 *
 * Rendered as data (never prose) in `next --json`, and as an extra block in the human
 * `status` / `next` output. `gate` is whatever `StateMachine.pauseAtGate()` recorded —
 * today `CIRCUIT_BREAKER`, `APPROVAL`, `COMMIT` or `TRIAGE`.
 */
export interface PersistedGatePause {
  readonly gate: string;
  readonly pausedAt: string | null;
  /**
   * The command that clears a PERSISTED pause — `null` for a human gate, which
   * is not something `resume` can (or should) clear: both a synthesised gate
   * pause and a persisted one at COMMIT (issue #315, AC-7) or APPROVAL (issue
   * #362, Finding 3). Overloading this field with a fake command would have
   * made the hint false; a nullable field keeps it honest.
   */
  readonly resumeCommand: string | null;
  readonly message: string;
}
