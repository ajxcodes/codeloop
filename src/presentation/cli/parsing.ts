import { ParsedCliArgs, CliOptions } from './types';
import { consumeInterviewFlag } from './interview-flags';
import { consumeModeFlag } from './mode-flags';
import { CLI_VERSION, ROOT_BUILD_PROHIBITION_SENTENCE, BASELINE_COMMAND_CWD_CONTRACT, formatTriageActionList, formatTriageActionSideEffects, FLAG_REFUTE, PLAN_DEVIATION_EXAMPLE, PLAN_DEVIATION_PROSE_LABELS, TOKEN_TEST_METRICS, FLAG_PLAN_PATH, FLAG_PLAN_DIR, FLAG_VERDICT_FILE, FLAG_REVIEW_OUTPUT, FLAG_VERDICT_STDIN, FLAG_CRITIQUE_REPORT, CRITIQUE_REPORT_STDIN, FLAG_REPORT_FILE, FLAG_REPORT_STDIN, FLAG_DEVIATION_FILE, FLAG_DEVIATION_STDIN, FLAG_ACK, FLAG_REASON, FLAG_USAGE_FILE, REGEX_POSITIONAL_ISSUE_ID, COMMAND_LEASE, LEASE_SUBCOMMAND_STATUS, COMMAND_ETHER, COMMAND_SWARM } from '../../domain';

/**
 * Command that clears a persisted gate pause (issue #218 AC4).
 *
 * `codeloop next` only *reports* a pause — it never clears one, with the single
 * exception of the terminal TRIAGE exit (issue #351), where a MERGED/CLOSED pull
 * request records COMPLETED and consumes the pause. `resumeFromGate()` is reachable
 * from `resume`, `transition` and `triage`, so exit code 2 telling users to "resume
 * with codeloop next" was advice that could not work. Help text, the `next` banner
 * and the `status` recovery hint therefore name this command.
 *
 * It is declared here rather than imported so the help text keeps naming a command that
 * clears the pause even if a domain constant drifts again;
 * `tests/presentation/cli-gate-pause-visibility.test.ts` pins it against
 * `QUOTA_RESUME_COMMAND` (domain), which must resolve to the same string.
 */
export const RESUME_COMMAND = 'codeloop resume';

/**
 * The COMMIT gate's command (issue #315, AC-7): the step an operator takes at a
 * persisted COMMIT pause is the commit itself, never `resume`.
 */
export const COMMIT_GATE_COMMAND = 'codeloop commit';

/**
 * The APPROVAL gate's command (issue #362, Finding 3): the step an operator
 * takes at an APPROVAL pause is the approval flow itself — the command the
 * gate's own `humanSummary` names — never `resume`. `transition-stage.ts` calls
 * `resumeFromGate()` unconditionally, so `codeloop implement` alone clears the
 * pause; telling the operator to run `codeloop resume` first was an unnecessary
 * extra step beside a contradicting summary.
 */
export const APPROVAL_GATE_COMMAND = 'codeloop implement';

export function printHelp(): void {
  console.log(`
codeloop v${CLI_VERSION} - Multi-Agent Development Lifecycle Orchestrator

Usage:
  codeloop [command] [options]

Operational Modes:
  init               Scaffold .codeloop/config.json (git, verification profile) and update .gitignore; migrates legacy .agyloop config
  (default)          Run continuous lifecycle (Discovery -> Plan -> [Approval] -> Implement -> Gates -> Review -> [Commit])
  yolo               Unattended fast-path (auto-approves plan gate, streams straight through gates and review)
  plan               Plan-only mode; scaffolds the persistent plan in artifacts/plans/ and leaves the checkpoint at [PLAN] — \`codeloop next\` dispatches the planner subagent. Bug-labelled issues enter DISCOVERY first and park until the RCA report is populated.
  implement          Resume implementation directly from approved plan specification
  commit             Draft Conventional Commit and prompt for interactive human approval
  release [branch]   Generate Milestone Release PR from phase collector to main with SemVer label (creates the release:<bump> label when missing; --dry-run validates it)
  sync               Fast-forward collector branch and process EVERY merged PR to auto-close issues
  phase [subcommand] First-class phase orchestration (issue #593): init | status | next | prompt | merge | sync | release | merge-release | verify-release | post-release | record-check | reset | resume
                       init <definition> validates a tracked phase definition (.codeloop/phases/<id>.json or .json path) and collector/base/milestone/order, then creates a phase checkpoint.
                       status <phaseId> reports phase step/issues/PR/release/smoke/stop state (--json emits one document; read-only).
                       next <phaseId> [--json] [--dry-run] returns a truthful, resumable phase directive (start/resume issue, await checks, merge, sync, release, verify, post-release, complete, blocked/human_gate).
                       prompt <definition> renders one deterministic orchestrator prompt from the definition plus the shared invariant template; --out <path> is the only way to write it (--out + --dry-run writes nothing).
                       Mechanical commands are idempotent and honor --dry-run: merge, sync, release, merge-release, verify-release, post-release, record-check, reset, resume.
  swarm <milestone>  Concurrent multi-issue swarm coordinator (issue #612): resolves a milestone's dependency-ready issues, leases them, provisions isolated worktrees/checkpoints, aggregates the fleet token budget and appends schema-v1 events to .codeloop/swarm.events.jsonl. Equivalent alias: phase run <phaseId>; supports --mode serial|swarm|hybrid, --dry-run and --json.
  migrate-issue      Migrate issues across repositories: copy title/body/comments with attribution, map/filter labels, assign a destination milestone, and close the source with a back-link. Idempotent: a re-run skips an issue whose marker already exists in the destination. --dry-run prints the plan and writes nothing.

Pipeline Management:
  next               Inspect state and generate the next invoke_subagent directive (writes only the declared context fields: inferred baseBranch, dispatch counters, updatedAt; at TRIAGE a MERGED/CLOSED pull request ENDS the gate — the checkpoint is recorded as COMPLETED and the report is idle; --dry-run previews without writing; --restart also resets the checkpoint)
                     An OPEN pull request keeps the TRIAGE gate; when the PR is MERGED/CLOSED the gate exits to COMPLETED on the next read, so it never needs \`codeloop resume\` + \`codeloop triage\`
                     --json adds 'actionable' and 'pause': actionable is true only for a dispatchable subagent directive with no persisted pause; it is false for every human_gate (COMMIT included), every persisted pause, COMPLETED, INITIALIZED, and every stage whose completion condition is already met (those report actionType 'advance' and carry no invocationPayload); pause is null when neither a persisted pause nor a human gate applies
  branch-info        Display base collector branch, active task branch, and PR target
  status             Display current pipeline stage, active tasks matrix, and checkpoint history
  config             Display active configuration and model routing table
  models             List available Gemini models and mapped Antigravity tiers
  prompt [role]      Inspect subagent definition, whitelist, and system prompt (planner|discovery|implementer|gate|reviewer|triage)
  reset              Reset .agyloop/state.json checkpoint (supports --issue <id> and --all); appends a RESET event to the event ledger
  verify             Verify the append-only hash-chained event ledger (all scopes, or --issue <id>); exits non-zero naming the first bad seq
  rebuild-state      Rebuild the checkpoint cache from the event ledger (supports --issue <id> and --dry-run)
  resume             Clear a persisted gate pause (CIRCUIT_BREAKER, APPROVAL, COMMIT, TRIAGE) and checkpoint the wait time
  halt --reason quota [--retry-after <s>]  Record provider quota halt (429) and checkpoint at CIRCUIT_BREAKER (exits 2)
  abort              Emergency Stop: halts subagents, clears locks, quarantines worktrees, stops sandboxes
  transition <STAGE> Advance state machine to target stage
      APPROVAL measures every \`### Baseline Evidence\` claim exactly once and refuses a build-like command (\`npm run build\`, \`npm test\`, \`tsc\`, \`make\`) with a named reason. ${ROOT_BUILD_PROHIBITION_SENTENCE}
        ${BASELINE_COMMAND_CWD_CONTRACT}
      Legacy {COMPLETED, pausedAtGate: COMMIT} checkpoints: 'transition' cleanses the stale pause when it reopens the run; 'implement' fails first at the plan gate and leaves it in place.
  worktree [cmd]     Manage isolated git worktrees (list | clean | prune | remove <id>)
  critique [cmd]     Manage Critique CLI installation (status | install | update)
  ether [cmd]        Manage the Ether sandbox provider (status | install | update); pins Ether >= 0.1.5
  opencode [cmd]     Manage OpenCode integration assets (install: skill + /codeloop command)
  triage [action]    Triage PR review comments and route pipeline (${formatTriageActionList('|')}); ${formatTriageActionSideEffects()}
  triage propose     Propose a triage disposition at TRIAGE without transitioning: requires --action <action> and optional --notes "<text>" (-m fallback; required for dismiss); a human then approves
  triage approve     Apply the recorded triage proposal once as human approval and clear it; refuses when stale, missing or not at TRIAGE (subagents are blocked; run after operator confirmation)
  triage --feedback <text> Record an operator free-text note (note:<sha256> dedup; opens TRIAGE from COMPLETED) at COMPLETED, AWAIT_CI or TRIAGE with an OPEN PR; refused pointing to plan deviation at other stages (root/operator only)
  review            Record an AI Reviewer Subagent's verdict (--verdict-file <path> | --review-output <text> | --verdict-stdin | --critique-report <path|-> | ${FLAG_REFUTE} <path>:<line>[#<severity>]=<reason>); with no verdict it runs the critique-based review
  gate-report       File a dispatched Quality Gate Subagent's GATE_REPORT_JSON evidence block (--report-file <path|-> | --report-stdin); 'transition REVIEW' ingests it
  deviation         File a dispatched implementer's PLAN_DEVIATION block (--deviation-file <path|-> | --deviation-stdin), acknowledge one (--ack <id> --reason <text>), or list them; 'transition REVIEW' refuses while one is unacknowledged
  usage             Record per-stage provider token usage (--usage-file <path|->) into the task checkpoint and Summary.md, and enforce the token-budget circuit breaker; supports --json and --dry-run
  ingest             File a per-source INGEST result (--ingest-source <name> --ingest-status COMPLETED|FAILED|SKIPPED --digest-file <path|-> [--reason <text>] [--usage-file <path|->]) into the task checkpoint and Summary.md at INGEST; with no --ingest-source, list reconciled source statuses (--json); supports --dry-run
  interview          Record INTERVIEW spec answers (--answers-file <path> | --answers-stdin) into artifacts/plans/<issue>-<slug>/spec.md and advance to PLAN, or --skip-interview to bypass the gate; supports --json and --dry-run
  lease [cmd]       Inspect or renew the active stage dispatch lease (status | heartbeat); status is read-only, heartbeat renews an unexpired lease (never an expired one)
  mcp                Serve the stdio MCP server (codeloop mcp; newline-delimited JSON-RPC 2.0 on stdin/stdout; tools: next, status, branch-info, triage-list, gate-report, review, deviation; the child CLI inherits AGY_SUBAGENT guardrails)
        Accepted shape for --deviation-file / --deviation-stdin (one block per changed literal):
${PLAN_DEVIATION_EXAMPLE}
        ${PLAN_DEVIATION_PROSE_LABELS} are also accepted. Filing is legal at IMPLEMENT, QUALITY_GATE, REVIEW and COMMIT; 'transition REVIEW' and \`codeloop commit\` refuse while one is unacknowledged.
      A PASSED block whose executed test command has no MEASURED positive total is refused. A runner that prints no count (e.g. \`go test ./...\`) must declare \`${TOKEN_TEST_METRICS}: <n> passed, <n> failed, <n> skipped\` in its output.

Operational Flags:
      --yolo         Enable unattended fast-path (equivalent to 'yolo' command)
      --commit-after Automatically draft and commit changes if quality gates and AI review pass (implies --create-pr, so the run is delivered)
      --step         Pause compound execution after quality gates (before AI review)
  -y, --yes          Skip interactive confirmation prompt (auto-approve commit)
  -m, --message <msg> Explicit conventional commit message override; for 'triage dismiss' the dismissal notes — required, since a dismissal without them is refused and writes nothing
      --feedback <text> Operator free-text triage note (codeloop triage --feedback; COMPLETED, AWAIT_CI or TRIAGE with OPEN PR; note: key dedup)
      --action <action> Triage disposition action to propose (codeloop triage propose --action <action>)
      --notes <text> Reason/notes for a proposed triage disposition (codeloop triage propose; -m fallback)
      --message-file <path> Read commit message from file
      --verdict-file <path> Read an AI Reviewer Subagent's verdict block from a file (codeloop review)
      --review-output <text> Pass an AI Reviewer Subagent's verdict block inline (codeloop review)
      --verdict-stdin   Read an AI Reviewer Subagent's verdict block from stdin (codeloop review)
      --critique-report <path|->  Cross-check the verdict against a critique CLI JSON report (codeloop review); \`codeloop review\` records it as verified only when a matching \`<path>.provenance.json\` sidecar names this review's base and HEAD
      ${FLAG_REFUTE} <path>:<line>[#<severity>]=<reason>  Refute a critique finding you have verified is false (repeatable; codeloop review with a filed APPROVED verdict only). The reason is mandatory — a refutation without one is refused, and every refuted finding is named on stderr and recorded as reviewRefutations.
      --report-file <path|->  Read a Quality Gate Subagent's GATE_REPORT_JSON block from a file (codeloop gate-report)
      --report-stdin     Read a Quality Gate Subagent's GATE_REPORT_JSON block from stdin (codeloop gate-report)
      --deviation-file <path|->  Read an implementer's PLAN_DEVIATION block from a file (codeloop deviation) — a PLAN_DEVIATION block with "planSection", "planLiteral", "implementedAssertion" and "reason" (optional "files"); prose labels are also accepted
      --deviation-stdin  Read an implementer's PLAN_DEVIATION block from stdin (codeloop deviation) — a PLAN_DEVIATION block with "planSection", "planLiteral", "implementedAssertion" and "reason" (optional "files"); prose labels are also accepted
      --ack <id>         Acknowledge a recorded plan deviation; requires --reason (codeloop deviation)
      --create-pr    Automatically create a PR after commit. When the PR targets a collector branch (phase/* or feature/*) — not the default branch — \`commit\` states the measured base and, when an issue is associated, prints conditional advice: if \`Closes #N\` does not close the issue on merge, run \`codeloop sync\`. The advice is printed only when a PR exists.
  -s, --staged       Inspect / commit staged changes only (git diff --cached)
  -f, --force        Force operation (force abort, fresh version check or reinstallation)
      --quarantine   Quarantine uncommitted changes to a dedicated branch during abort
      --no-quarantine  Abort without stashing worktrees (alias: --keep-worktrees)
      --signal-abort  Emergency stop for every signal: SIGINT/SIGTERM/SIGUSR1 run the abort protocol (SIGUSR1 is the default emergency signal)
      --no-signal-abort  Wrapper opt-out: every signal terminates passively and preserves the checkpoint and worktree (same as CODELOOP_SIGNAL_ABORT=off)
      --issue <num>  Associate execution with GitHub issue number (digits only; e.g. --issue 250)
      --title <text>  Specify the plan title; the artifact folder and filename are derived from it and bounded (long titles are truncated and hashed)
      --type <type>  Specify plan type (discovery | implementation | auto); auto infers from the issue kind (bug -> DISCOVERY entry, otherwise -> PLAN), and an explicit value also selects the entry stage
      --config <path> Path to custom configuration file (.agyloop.json)
      --workspace <dir> Rebind the whole run (checkpoint + the repository it provisions, measures and branches in) to <dir>; default: the current directory.
      --model <name> Override agent runner model (e.g. ornith:9b-128k)
      --worktree     Enable git worktree isolation for task execution (default: true)
      --no-worktree  Disable worktree isolation and execute directly in root workspace
      --no-sync      Skip the automatic collector sync before implementation or planning
      --no-ingest    Skip the configured inbound INGEST stage (plan, implement, yolo, default); preserves INITIALIZED -> DISCOVERY/PLAN
      --ingest-source <name>  Ingest source name to file a result for (codeloop ingest)
      --ingest-status <status>  Ingest status: COMPLETED | FAILED | SKIPPED (codeloop ingest)
      --digest-file <path|->  Read the distilled digest from a file, or '-' for stdin (codeloop ingest, COMPLETED only)
      --skip-interview  Explicit opt-in: bypass the INTERVIEW spec gate (plan, yolo, default)
      --answers-file <path|->  Read INTERVIEW answers JSON from a file, or '-' for stdin (codeloop interview)
      --answers-stdin  Read INTERVIEW answers JSON from stdin (codeloop interview)
      --keep-worktree Keep git worktree after commit completion (prevent auto-teardown)
      --subagents    Prune external Antigravity subagent worktrees (used with worktree prune/clean)
      --all          Include/prune all worktrees (used with worktree list/prune/clean)
      --prune-stale  Clear the checkpoint descriptor of a worktree whose directory no longer exists (used with worktree remove <id>)
      --json         Machine-readable JSON (supported by: init, next, branch-info, status, resume, halt, usage, ingest, lease status, lease heartbeat, critique status, ether status, triage, review, gate-report, deviation, phase status, phase next, phase run, swarm)
      --mode <mode>  Execution mode override for swarm / phase run (serial | swarm | hybrid)
      --out <path>   Explicit output file path (only supported by phase prompt; without it the prompt goes to stdout; --dry-run writes nothing)
      --usage-file <path|->  Read a per-stage token usage JSON payload from a file (or '-' for stdin) (codeloop usage, codeloop ingest)
      --simple       Plain-language 4-step view (Step / Status / Flag; status and next)
      --base-branch <branch> Override base branch for worktree or milestone release
      --refresh      Force refresh of discovered Gemini models or milestone release PR
      --dry-run      Simulate execution without modifying state (mutating commands only; read-only commands refuse it — see the command table above)
      --plan-path <f> Supply an existing plan file the lifecycle executes instead of scaffolding a new plan (plan, implement, yolo)
      --plan-dir <d>  Supply an existing plan directory (plan, implement, yolo)
      --issues <n[,n]>  Source issue numbers to migrate (repeatable; the long form is --issues because --issue is CodeLoop's global single-issue flag) (migrate-issue)
  -i <n[,n]>         Short form of --issues (migrate-issue)
      --dest <owner/repo>  Destination repository (required) (migrate-issue)
  -d <owner/repo>    Short form of --dest (migrate-issue)
      --source <owner/repo>  Source repository (defaults to the current repository) (migrate-issue)
      --milestone <title>  Assign this destination milestone on create, validated against the destination (migrate-issue)
      --add-label <label>  Add a destination label (repeatable; only labels that already exist are applied) (migrate-issue)
      --map-label FROM=TO  Map a source label to a destination label (repeatable) (migrate-issue)
      --rewrite-ref OLD=NEW  Rewrite every literal OLD to NEW across the migrated body (repeatable) (migrate-issue)
      --no-comments      Do not copy the source comments (migrate-issue)
      --keep-source      Leave the source issue open and post no back-link (migrate-issue)
      --plans-dir <dir>  Plan-directory root to relocate (default: <workspace>/artifacts/plans) (migrate-issue)
      --create-plan-dir  Create the destination plan directory when none exists (migrate-issue)
      --restart      Explicit opt-in: on a COMPLETED checkpoint, reset it and re-open — at TRIAGE when the pull request carries undispositioned review feedback (that feedback wins over DISCOVERY), otherwise at DISCOVERY. Plain 'next' never advances a stage except the documented TRIAGE exit (a MERGED/CLOSED PR ends the gate as COMPLETED); otherwise it writes only the context fields named above.
      --skip-discovery  Explicit opt-in: bypass the DISCOVERY RCA park (auditable in state history).
  -h, --help         Show this help message and exit
  -v, --version      Show version information and exit

Exit Codes:
  0   Success
  1   Failure (gate, review, config or usage error). Work is NOT checkpointed for resume.
  2   Provider quota exhausted (HTTP 429 / RESOURCE_EXHAUSTED / rate-limit rejection).
      Recoverable: state is checkpointed at the CIRCUIT_BREAKER gate and nothing is lost.
      Resume with '${RESUME_COMMAND}' once the quota window resets — 'codeloop next' only
      reports the pause, it does not clear it.
      External runners report quota via 'codeloop halt --reason quota' — the in-process runner is intentionally not wired into the lifecycle.
      CI: treat 2 as failure too, but distinguish it from 1 to avoid hot-retrying a
      provider that will keep rejecting until the window reopens.
  130 Interrupted by SIGINT. Passive by default: the checkpoint and worktree are preserved;
      with --signal-abort / CODELOOP_SIGNAL_ABORT=abort it runs the emergency abort instead.
  143 Terminated by SIGTERM. Passive by default: the checkpoint and worktree are preserved;
      with --signal-abort / CODELOOP_SIGNAL_ABORT=abort it runs the emergency abort instead.
  138 Terminated by SIGUSR1. Runs the emergency abort by default; --no-signal-abort /
      CODELOOP_SIGNAL_ABORT=off makes it passive instead.

Examples:
  codeloop                               Standard continuous loop (stops at [APPROVAL] and [COMMIT] gates)
  codeloop plan --issue 32               Scaffold the persistent plan for issue #32 and leave the checkpoint at [PLAN] (codeloop next dispatches the planner)
  codeloop implement                    Resume implementation from approved plan in artifacts/plans/
  codeloop resume                       Clear a persisted gate pause (e.g. CIRCUIT_BREAKER) and checkpoint the wait time
  codeloop commit                        Draft Conventional Commit and prompt for human approval
  codeloop commit -y                     Draft Conventional Commit and commit immediately
  codeloop opencode install              Install the OpenCode skill to ~/.config/opencode/skills/ and register the /codeloop command
  codeloop critique status               Inspect critique resolution, installed version, and update status
  codeloop critique install              Install latest critique CLI into user data directory
  codeloop critique update               Update critique CLI to latest release
  codeloop ether status                  Inspect Ether binary resolution, version, doctor health, and warnings
  codeloop ether install                 Install Ether >= 0.1.5 into the managed user data directory (checksum-verified)
  codeloop ether update                  Update the managed Ether binary to the latest release (>= 0.1.5)
  codeloop ether install --dry-run       Preview the managed install target without writing anything
  codeloop release phase/1-bridge-arch   Generate milestone release PR to main with SemVer label
  codeloop release --dry-run             Preview calculated SemVer bump and compiled changelog
  codeloop yolo                          Unattended fast-path (auto-approves plan gate, runs gates and review)
  codeloop yolo --commit-after           100% end-to-end hands-off loop: plan -> implement -> gates -> review -> commit
  codeloop --yolo --commit-after         Equivalent hands-off execution using flag syntax
  codeloop init                          Detect project and scaffold .codeloop/config.json
  codeloop init --dry-run --json         Preview generated config without writing anything
  codeloop worktree list                 List isolated git worktrees and their status (active | prunable)
  codeloop worktree prune                Prune dangling worktrees and lock metadata
`);
}
export function parseArguments(args: readonly string[]): ParsedCliArgs {
  let command: string | null = null;
  const options: CliOptions = {
    commitAfter: false,
    yolo: false,
    dryRun: false,
    issue: null,
    title: null,
    type: null,
    configPath: null,
    refresh: false,
    help: false,
    version: false,
    stageArg: null,
    roleArg: null,
    yes: false,
    message: null,
    staged: false,
    worktree: true,
    noWorktree: false,
    noIngest: false,
    skipInterview: false,
    answersFile: null,
    answersFileRequested: false,
    answersStdin: false,
    ingestSource: null,
    ingestSourceRequested: false,
    ingestStatus: null,
    ingestStatusRequested: false,
    digestFile: null,
    digestFileRequested: false,
    noSync: false,
    keepWorktree: false,
    json: false,
    simple: false,
    baseBranch: null,
    phaseBranch: null,
    worktreeSubcommand: null,
    worktreeTarget: null,
    pruneStale: false,
    subagents: false,
    all: false,
    critiqueSubcommand: null,
    etherSubcommand: null,
    opencodeSubcommand: null,
    leaseSubcommand: null,
    model: null,
    force: false,
    triageAction: null,
    step: false,
    messageFile: null,
    createPr: false,
    quarantine: false,
    noQuarantine: false,
    signalAbort: null,
    reason: null,
    retryAfter: null,
    restart: false,
    skipDiscovery: false,
    verdictFile: null,
    reviewOutput: null,
    verdictFileRequested: false,
    reviewOutputRequested: false,
    verdictStdin: false,
    critiqueReport: null,
    critiqueReportRequested: false,
    reportFile: null,
    reportStdin: false,
    reportFileRequested: false,
    deviationFile: null,
    deviationStdin: false,
    deviationFileRequested: false,
    ack: null,
    ackRequested: false,
    planPath: null,
    planDir: null,
    planPathRequested: false,
    planDirRequested: false,
    refuteSpecs: [],
    refuteRequested: false,
    migrationIssues: [],
    migrationIssuesRequested: false,
    migrationSource: null,
    migrationDest: null,
    migrationMilestone: null,
    migrationAddLabels: [],
    migrationLabelMaps: [],
    migrationRefRewrites: [],
    migrationCopyComments: true,
    migrationKeepSource: false,
    migrationPlansDir: null,
    migrationCreatePlanDir: false,
    migrationValuelessFlags: [],
    feedback: null,
    feedbackRequested: false,
    action: null,
    actionRequested: false,
    notes: null,
    notesRequested: false,
    outPath: null,
    outPathRequested: false,
    usageFile: null,
    usageFileRequested: false,
    phaseSubcommand: null,
    phaseArgs: [], swarmMilestone: null, mode: null, modeRequested: false
  };
  const positional: string[] = [];
  // Issue #248: the diagnostic channel for unrecognised tokens. The parser is
  // deliberately non-throwing (main() parses speculatively inside a swallowing
  // try/catch, so a throw here would be swallowed and resurface as `Fatal:` +
  // stack); the return value is the channel.
  const unknownFlags: string[] = [];
  // Triage proposal and operator feedback value flags (issue #574). Valueless
  // occurrences set Requested with null so runTriageCommand refuses loudly.
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const interviewNext = consumeInterviewFlag(args, i, arg, options);
    if (interviewNext >= 0) { i = interviewNext; continue; }
    const modeNext = consumeModeFlag(args, i, arg, options);
    if (modeNext >= 0) { i = modeNext; continue; }
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--version' || arg === '-v') {
      options.version = true;
    } else if (arg === '--commit-after') {
      options.commitAfter = true;
    } else if (arg === '--step') {
      options.step = true;
    } else if (arg === '--yolo') {
      options.yolo = true;
    } else if (arg === '--yes' || arg === '-y') {
      options.yes = true;
    } else if (arg === '--staged' || arg === '-s') {
      options.staged = true;
    } else if (arg === '--worktree') {
      options.worktree = true;
      options.noWorktree = false;
    } else if (arg === '--no-worktree') {
      options.worktree = false;
      options.noWorktree = true;
    } else if (arg === '--no-sync') {
      // Issues #514 AC3, #533 AC3: opt out of the automatic collector sync
      // before implementation or planning, so neither command waits on a full
      // merged-PR history walk.
      options.noSync = true;
    } else if (arg === '--no-ingest') {
      // Issue #609: explicit opt-out of the configured INGEST stage.
      options.noIngest = true;
    } else if (arg === '--ingest-source') {
      options.ingestSourceRequested = true;
      if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
        options.ingestSource = args[++i];
      } else {
        options.ingestSource = null;
      }
    } else if (arg.startsWith('--ingest-source=')) {
      options.ingestSourceRequested = true;
      options.ingestSource = arg.split('=')[1] || null;
    } else if (arg === '--ingest-status') {
      options.ingestStatusRequested = true;
      if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
        options.ingestStatus = args[++i];
      } else {
        options.ingestStatus = null;
      }
    } else if (arg.startsWith('--ingest-status=')) {
      options.ingestStatusRequested = true;
      options.ingestStatus = arg.split('=')[1] || null;
    } else if (arg === '--digest-file') {
      options.digestFileRequested = true;
      if (i + 1 < args.length && (args[i + 1] === '-' || !args[i + 1].startsWith('-'))) {
        options.digestFile = args[++i];
      } else {
        options.digestFile = null;
      }
    } else if (arg.startsWith('--digest-file=')) {
      options.digestFileRequested = true;
      options.digestFile = arg.split('=')[1] || null;
    } else if (arg === '--signal-abort') {
      // Issue #542: explicit opt-in to the emergency abort for every signal.
      options.signalAbort = 'abort';
    } else if (arg.startsWith('--signal-abort=')) {
      const value = arg.split('=')[1];
      options.signalAbort = value === 'off' || value === 'false' ? 'off' : 'abort';
    } else if (arg === '--no-signal-abort') {
      // Issue #542: wrapper opt-out — every signal becomes passive.
      options.signalAbort = 'off';
    } else if (arg === '--keep-worktree') {
      options.keepWorktree = true;
    } else if (arg === '--subagents') {
      options.subagents = true;
    } else if (arg === '--all') {
      options.all = true;
    } else if (arg === '--prune-stale') {
      options.pruneStale = true;
    } else if (arg.startsWith('--prune-stale=')) {
      options.pruneStale = arg.split('=')[1] !== 'false';
    } else if (arg === '--json') {
      options.json = true;
    } else if (arg === '--simple') {
      options.simple = true;
    } else if (arg === '--force' || arg === '-f') {
      options.force = true;
    } else if (arg === '--quarantine') {
      options.quarantine = true;
    } else if (arg === '--no-quarantine' || arg === '--keep-worktrees') {
      // #266 AC-5. `--keep-worktrees` is PLURAL and distinct from the existing
      // singular `--keep-worktree` (keep the worktree after commit), so this is
      // matched by exact equality only — never by prefix.
      options.noQuarantine = true;
    } else if (arg === '--reason') {
      if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
        options.reason = args[++i];
      } else {
        options.reason = null;
      }
    } else if (arg.startsWith('--reason=')) {
      options.reason = arg.split('=')[1] || null;
    } else if (arg === '--retry-after') {
      if (i + 1 < args.length) {
        const next = args[i + 1];
        // A negative-looking token (`-5`) is captured so the halt handler can
        // reject it as invalid; any other flag means the value was omitted.
        if (!next.startsWith('-') || /^-\d/.test(next)) {
          options.retryAfter = args[++i];
        } else {
          options.retryAfter = null;
        }
      } else {
        options.retryAfter = null;
      }
    } else if (arg.startsWith('--retry-after=')) {
      options.retryAfter = arg.split('=')[1] || null;
    } else if (arg === '--base-branch') {
      if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
        options.baseBranch = args[++i];
      } else {
        options.baseBranch = null;
      }
    } else if (arg.startsWith('--base-branch=')) {
      options.baseBranch = arg.split('=')[1] || null;
    } else if (arg === '--message' || arg === '-m') {
      if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
        options.message = args[++i];
      } else {
        options.message = null;
      }
    } else if (arg.startsWith('--message=')) {
      options.message = arg.split('=')[1] || null;
    } else if (arg === '--message-file') {
      if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
        options.messageFile = args[++i];
      } else {
        options.messageFile = null;
      }
    } else if (arg.startsWith('--message-file=')) {
      options.messageFile = arg.split('=')[1] || null;
    } else if (arg === '--feedback') {
      options.feedbackRequested = true;
      if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
        options.feedback = args[++i];
      } else {
        options.feedback = null;
      }
    } else if (arg.startsWith('--feedback=')) {
      options.feedbackRequested = true;
      options.feedback = arg.slice('--feedback='.length) || null;
    } else if (arg === '--action') {
      options.actionRequested = true;
      if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
        options.action = args[++i];
      } else {
        options.action = null;
      }
    } else if (arg.startsWith('--action=')) {
      options.actionRequested = true;
      options.action = arg.slice('--action='.length) || null;
    } else if (arg === '--notes') {
      options.notesRequested = true;
      if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
        options.notes = args[++i];
      } else {
        options.notes = null;
      }
    } else if (arg.startsWith('--notes=')) {
      options.notesRequested = true;
      options.notes = arg.slice('--notes='.length) || null;
    } else if (arg === '--out') {
      options.outPathRequested = true;
      if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
        options.outPath = args[++i];
      } else {
        options.outPath = null;
      }
    } else if (arg.startsWith('--out=')) {
      options.outPathRequested = true;
      options.outPath = arg.slice('--out='.length) || null;
    } else if (arg === FLAG_USAGE_FILE) {
      // Issue #604: a literal `-` is a VALUE (stdin), never a missing value.
      options.usageFileRequested = true;
      if (i + 1 < args.length && (args[i + 1] === '-' || !args[i + 1].startsWith('-'))) {
        options.usageFile = args[++i];
      } else {
        options.usageFile = null;
      }
    } else if (arg.startsWith(`${FLAG_USAGE_FILE}=`)) {
      options.usageFileRequested = true;
      options.usageFile = arg.split('=')[1] || null;
    } else if (arg === FLAG_PLAN_PATH) {
      // Issue #267: implemented, never silently discarded. A missing value is
      // recorded as requested-but-null so runCli can fail loudly (mirrors the
      // `--verdict-file` contract from #269).
      options.planPathRequested = true;
      if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
        options.planPath = args[++i];
      } else {
        options.planPath = null;
      }
    } else if (arg.startsWith(`${FLAG_PLAN_PATH}=`)) {
      options.planPathRequested = true;
      options.planPath = arg.split('=')[1] || null;
    } else if (arg === FLAG_PLAN_DIR) {
      options.planDirRequested = true;
      if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
        options.planDir = args[++i];
      } else {
        options.planDir = null;
      }
    } else if (arg.startsWith(`${FLAG_PLAN_DIR}=`)) {
      options.planDirRequested = true;
      options.planDir = arg.split('=')[1] || null;
    } else if (arg === '--refute') {
      // Issue #349: the operator refutation channel. A missing value is
      // RECORDED (`refuteRequested` with no spec) and refused later, so the
      // parser never throws and the diagnostic names the flag, not a stack.
      options.refuteRequested = true;
      if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
        options.refuteSpecs.push(args[++i]);
      }
    } else if (arg.startsWith('--refute=')) {
      options.refuteRequested = true;
      const refuteValue = arg.slice('--refute='.length);
      if (refuteValue.length > 0) {
        options.refuteSpecs.push(refuteValue);
      }
    } else if (arg === FLAG_VERDICT_FILE) {
      // A flag whose value is missing sets the option to `null` — never a
      // silent default (issue #269): a verdict that was never read must fail
      // loudly, not fall through to the critique path. The `...Requested`
      // marker records that the flag WAS given, so the review command can
      // tell "no value" apart from "no flag" (issue #269, R1).
      options.verdictFileRequested = true;
      if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
        options.verdictFile = args[++i];
      } else {
        options.verdictFile = null;
      }
    } else if (arg.startsWith(`${FLAG_VERDICT_FILE}=`)) {
      options.verdictFileRequested = true;
      options.verdictFile = arg.split('=')[1] || null;
    } else if (arg === FLAG_REVIEW_OUTPUT) {
      options.reviewOutputRequested = true;
      if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
        options.reviewOutput = args[++i];
      } else {
        options.reviewOutput = null;
      }
    } else if (arg.startsWith(`${FLAG_REVIEW_OUTPUT}=`)) {
      options.reviewOutputRequested = true;
      options.reviewOutput = arg.split('=')[1] || null;
    } else if (arg === FLAG_VERDICT_STDIN) {
      options.verdictStdin = true;
    } else if (arg.startsWith(`${FLAG_VERDICT_STDIN}=`)) {
      options.verdictStdin = arg.split('=')[1] !== 'false';
    } else if (arg === FLAG_CRITIQUE_REPORT) {
      // Issue #297: the Tier 1 evidence channel. A literal `-` is a VALUE
      // (stdin), never a missing value — so it is accepted even though it
      // starts with a dash.
      options.critiqueReportRequested = true;
      if (i + 1 < args.length && (args[i + 1] === CRITIQUE_REPORT_STDIN || !args[i + 1].startsWith('-'))) {
        options.critiqueReport = args[++i];
      } else {
        options.critiqueReport = null;
      }
    } else if (arg.startsWith(`${FLAG_CRITIQUE_REPORT}=`)) {
      options.critiqueReportRequested = true;
      options.critiqueReport = arg.split('=')[1] || null;
    } else if (arg === FLAG_REPORT_FILE) {
      // Issue #284: the gate evidence channel. A literal `-` is a VALUE (stdin).
      options.reportFileRequested = true;
      if (i + 1 < args.length && (args[i + 1] === '-' || !args[i + 1].startsWith('-'))) {
        options.reportFile = args[++i];
      } else {
        options.reportFile = null;
      }
    } else if (arg.startsWith(`${FLAG_REPORT_FILE}=`)) {
      options.reportFileRequested = true;
      options.reportFile = arg.split('=')[1] || null;
    } else if (arg === FLAG_REPORT_STDIN) {
      options.reportStdin = true;
    } else if (arg.startsWith(`${FLAG_REPORT_STDIN}=`)) {
      options.reportStdin = arg.split('=')[1] !== 'false';
    } else if (arg === FLAG_DEVIATION_FILE) {
      // Issue #432: the deviation channel. A literal `-` is a VALUE (stdin).
      options.deviationFileRequested = true;
      if (i + 1 < args.length && (args[i + 1] === '-' || !args[i + 1].startsWith('-'))) {
        options.deviationFile = args[++i];
      } else {
        options.deviationFile = null;
      }
    } else if (arg.startsWith(`${FLAG_DEVIATION_FILE}=`)) {
      options.deviationFileRequested = true;
      options.deviationFile = arg.split('=')[1] || null;
    } else if (arg === FLAG_DEVIATION_STDIN) {
      options.deviationStdin = true;
    } else if (arg.startsWith(`${FLAG_DEVIATION_STDIN}=`)) {
      options.deviationStdin = arg.split('=')[1] !== 'false';
    } else if (arg === FLAG_ACK) {
      options.ackRequested = true;
      if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
        options.ack = args[++i];
      } else {
        options.ack = null;
      }
    } else if (arg.startsWith(`${FLAG_ACK}=`)) {
      options.ackRequested = true;
      options.ack = arg.split('=')[1] || null;
    } else if (arg === FLAG_REASON) {
      options.reason = i + 1 < args.length && !args[i + 1].startsWith('-') ? args[++i] : null;
    } else if (arg.startsWith(`${FLAG_REASON}=`)) {
      options.reason = arg.split('=')[1] || null;
    } else if (arg === '--create-pr') {
      options.createPr = true;
    } else if (arg === '--restart') {
      // `next`-scoped: only read in the `next` case, where it is the single
      // authorisation to destroy a COMPLETED checkpoint (issue #237).
      options.restart = true;
    } else if (arg.startsWith('--restart=')) {
      options.restart = arg.split('=')[1] !== 'false';
    } else if (arg === '--skip-discovery') {
      options.skipDiscovery = true;
    } else if (arg.startsWith('--skip-discovery=')) {
      options.skipDiscovery = arg.split('=')[1] !== 'false';
    } else if (arg === '--dry-run') {
      options.dryRun = true;
    } else if (arg === '--issues' || arg === '-i') {
      // Issue #557: repeatable and kept RAW. A value that is missing (or is
      // another flag) records "requested, no value" so the command refuses it
      // loudly instead of migrating zero issues.
      options.migrationIssuesRequested = true;
      if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
        options.migrationIssues.push(args[++i]);
      }
    } else if (arg.startsWith('--issues=')) {
      options.migrationIssuesRequested = true;
      const issuesValue = arg.slice('--issues='.length);
      if (issuesValue.length > 0) {
        options.migrationIssues.push(issuesValue);
      }
    } else if (arg === '--dest' || arg === '-d') {
      if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
        options.migrationDest = args[++i];
      } else {
        options.migrationDest = null;
        options.migrationValuelessFlags.push('--dest');
      }
    } else if (arg.startsWith('--dest=')) {
      const destValue = arg.split('=')[1];
      if (destValue) {
        options.migrationDest = destValue;
      } else {
        options.migrationDest = null;
        options.migrationValuelessFlags.push('--dest');
      }
    } else if (arg === '--source') {
      if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
        options.migrationSource = args[++i];
      } else {
        options.migrationSource = null;
        options.migrationValuelessFlags.push('--source');
      }
    } else if (arg.startsWith('--source=')) {
      const sourceValue = arg.split('=')[1];
      if (sourceValue) {
        options.migrationSource = sourceValue;
      } else {
        options.migrationSource = null;
        options.migrationValuelessFlags.push('--source');
      }
    } else if (arg === '--milestone') {
      if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
        options.migrationMilestone = args[++i];
      } else {
        options.migrationMilestone = null;
        options.migrationValuelessFlags.push('--milestone');
      }
    } else if (arg.startsWith('--milestone=')) {
      const milestoneValue = arg.split('=')[1];
      if (milestoneValue) {
        options.migrationMilestone = milestoneValue;
      } else {
        options.migrationMilestone = null;
        options.migrationValuelessFlags.push('--milestone');
      }
    } else if (arg === '--add-label') {
      if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
        options.migrationAddLabels.push(args[++i]);
      } else {
        options.migrationValuelessFlags.push('--add-label');
      }
    } else if (arg.startsWith('--add-label=')) {
      const labelValue = arg.split('=')[1];
      if (labelValue) {
        options.migrationAddLabels.push(labelValue);
      } else {
        options.migrationValuelessFlags.push('--add-label');
      }
    } else if (arg === '--map-label') {
      if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
        options.migrationLabelMaps.push(args[++i]);
      } else {
        options.migrationValuelessFlags.push('--map-label');
      }
    } else if (arg.startsWith('--map-label=')) {
      const mappingValue = arg.split('=')[1];
      if (mappingValue) {
        options.migrationLabelMaps.push(mappingValue);
      } else {
        options.migrationValuelessFlags.push('--map-label');
      }
    } else if (arg === '--rewrite-ref') {
      if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
        options.migrationRefRewrites.push(args[++i]);
      } else {
        options.migrationValuelessFlags.push('--rewrite-ref');
      }
    } else if (arg.startsWith('--rewrite-ref=')) {
      const rewriteValue = arg.split('=')[1];
      if (rewriteValue) {
        options.migrationRefRewrites.push(rewriteValue);
      } else {
        options.migrationValuelessFlags.push('--rewrite-ref');
      }
    } else if (arg === '--no-comments') {
      options.migrationCopyComments = false;
    } else if (arg === '--keep-source') {
      options.migrationKeepSource = true;
    } else if (arg === '--plans-dir') {
      if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
        options.migrationPlansDir = args[++i];
      } else {
        options.migrationPlansDir = null;
        options.migrationValuelessFlags.push('--plans-dir');
      }
    } else if (arg.startsWith('--plans-dir=')) {
      const plansDirValue = arg.split('=')[1];
      if (plansDirValue) {
        options.migrationPlansDir = plansDirValue;
      } else {
        options.migrationPlansDir = null;
        options.migrationValuelessFlags.push('--plans-dir');
      }
    } else if (arg === '--create-plan-dir') {
      options.migrationCreatePlanDir = true;
    } else if (arg === '--refresh') {
      options.refresh = true;
    } else if (arg === '--issue') {
      if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
        options.issue = args[++i];
      } else {
        options.issue = null;
      }
    } else if (arg.startsWith('--issue=')) {
      options.issue = arg.split('=')[1] || null;
    } else if (arg === '--title') {
      if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
        options.title = args[++i];
      } else {
        options.title = null;
      }
    } else if (arg.startsWith('--title=')) {
      options.title = arg.split('=')[1] || null;
    } else if (arg === '--type') {
      if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
        options.type = args[++i];
      } else {
        options.type = null;
      }
    } else if (arg.startsWith('--type=')) {
      options.type = arg.split('=')[1] || null;
    } else if (arg === '--config') {
      if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
        options.configPath = args[++i];
      } else {
        options.configPath = null;
      }
    } else if (arg.startsWith('--config=')) {
      options.configPath = arg.split('=')[1] || null;
    } else if (arg === '--model') {
      if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
        options.model = args[++i];
      } else {
        options.model = null;
      }
    } else if (arg.startsWith('--model=')) {
      options.model = arg.split('=')[1] || null;
    } else if (arg === '--workspace' || arg === '--workspace-dir') {
      if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
        options.workspaceDir = args[++i];
      }
    } else if (arg.startsWith('--workspace=')) {
      options.workspaceDir = arg.split('=')[1] || undefined;
    } else if (arg.startsWith('--workspace-dir=')) {
      options.workspaceDir = arg.split('=')[1] || undefined;
    } else if (arg === '--') {
      // Conventional end-of-options: everything after it is positional, so
      // `codeloop status -- --json` runs `status` with `--json` as a positional
      // rather than inventing an unknown flag (#248, R15).
      positional.push(...args.slice(i + 1));
      break;
    } else if (arg.startsWith('-') && arg !== '-') {
      // The terminal branch that did not exist: an unrecognised flag is
      // RECORDED, never silently discarded (#248). `runCli` rejects the whole
      // invocation before dispatch. A bare `-` is a positional.
      unknownFlags.push(arg);
    } else {
      positional.push(arg);
    }
  }
  if (positional.length > 0) {
    let cmdIndex = 0;
    const match0 = positional[0].match(REGEX_POSITIONAL_ISSUE_ID);
    if (match0) {
      options.issue = match0[1];
      cmdIndex = 1;
    }
    if (cmdIndex < positional.length) {
      command = positional[cmdIndex];
      if (command === 'transition' && cmdIndex + 1 < positional.length) {
        options.stageArg = positional[cmdIndex + 1].toUpperCase();
      } else if (command === 'prompt' && cmdIndex + 1 < positional.length) {
        options.roleArg = positional[cmdIndex + 1].toLowerCase();
      } else if (command === 'worktree') {
        options.worktreeSubcommand = cmdIndex + 1 < positional.length ? positional[cmdIndex + 1].toLowerCase() : 'list';
        options.worktreeTarget = cmdIndex + 2 < positional.length ? positional[cmdIndex + 2] : null;
      } else if (command === 'release') {
        options.phaseBranch = cmdIndex + 1 < positional.length ? positional[cmdIndex + 1] : null;
      } else if (command === 'critique') {
        options.critiqueSubcommand = cmdIndex + 1 < positional.length ? positional[cmdIndex + 1].toLowerCase() : 'status';
      } else if (command === COMMAND_ETHER) {
        options.etherSubcommand = cmdIndex + 1 < positional.length ? positional[cmdIndex + 1].toLowerCase() : 'status';
      } else if (command === COMMAND_LEASE) {
        options.leaseSubcommand =
          cmdIndex + 1 < positional.length
            ? positional[cmdIndex + 1].toLowerCase()
            : LEASE_SUBCOMMAND_STATUS;
      } else if (command === 'opencode') {
        options.opencodeSubcommand = cmdIndex + 1 < positional.length ? positional[cmdIndex + 1].toLowerCase() : 'install';
      } else if (command === 'triage') {
        options.triageAction = cmdIndex + 1 < positional.length ? positional[cmdIndex + 1].toLowerCase() : null;
      } else if (command === 'phase') {
        options.phaseSubcommand =
          cmdIndex + 1 < positional.length ? positional[cmdIndex + 1].toLowerCase() : null;
        options.phaseArgs =
          cmdIndex + 2 < positional.length ? positional.slice(cmdIndex + 2) : [];
      } else if (command === COMMAND_SWARM) {
        // Issue #612: `swarm <milestone>` never consumes a numeric milestone as --issue.
        options.swarmMilestone = cmdIndex + 1 < positional.length ? positional.slice(cmdIndex + 1).join(' ').trim() || null : null;
      } else if (cmdIndex + 1 < positional.length) {
        const matchNext = positional[cmdIndex + 1].match(REGEX_POSITIONAL_ISSUE_ID);
        if (matchNext) {
          options.issue = matchNext[1];
        }
      }
    }
  }
  return { command, options, unknownFlags };
}
