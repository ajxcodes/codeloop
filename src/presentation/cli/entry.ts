import { CliOptions } from './types';
import { parseArguments, printHelp } from './parsing';
import { renderAbortDryRun, renderAbortQuarantine } from './renderers';
import { installStreamErrorGuards } from './runtime-guards';
import { decideSignalDisposition, AbortPipelineUseCase, recordedWorktreePath, resolveSignalAbortMode, SIGNAL_ABORT_ENV, EtherSandboxService } from '../../application';
import { FileStateRepository, ProcessCommandExecutor, GitWorktreeManager, FilePlanGenerator, FileConfigRepository, CliEtherSandboxGateway, GithubEtherInstallerGateway, WorkspaceScopedConfigRepository, resolveWorkspaceScope } from '../../infrastructure';
import { parseIssueToken, StateMachineSnapshot, COMMAND_NEXT, COMMAND_ABORT, EXIT_CODE_FAILURE, EXIT_CODE_SUCCESS, CLI_VERSION, FLAG_PLAN_PATH, FLAG_PLAN_DIR, FLAG_USAGE_FILE, FindingRefutation, NOTE_REFUTATION_REQUIRES_VALUE, ValidationError, COMMAND_TRIAGE, COMMAND_HALT, STATE_MUTATING_COMMANDS, ENV_CI_POLL_WORKER } from '../../domain';
import * as fs from 'fs';
import { formatPreservedTermination } from '../signal-termination';
import { validateUnknownFlags, validateCapability, validatePlanInputScope, validateRefutationScope, validateMigrationFlagScope, validateTriageFlagScope, validateSimpleFlagScope, validateOutFlagScope, validateUsageFileScope, validateIngestFlagScope, validateIngestValueFlags, validateInterviewFlagScope, validateInterviewValueFlags, validateModeFlagScope, validateCleanRoomFlagScope } from '../cli-flags';
import * as path from 'path';
import { createCommandContext } from './context';
import { dispatch } from './dispatch';

/**
 * Flushes stdout and stderr before exiting (issue #542).
 *
 * `process.exit` truncates a pipe write that is still queued; an empty write's
 * callback fires once the stream has drained, and a 250 ms timer is the
 * fallback so a wedged stream cannot keep a terminated process alive forever.
 */
async function exitAfterFlush(code: number): Promise<void> {
  await new Promise<void>((resolve) => {
    let pending = 2;
    const done = (): void => {
      pending -= 1;
      if (pending === 0) resolve();
    };
    try {
      process.stdout.write('', done);
    } catch {
      done();
    }
    try {
      process.stderr.write('', done);
    } catch {
      done();
    }
    setTimeout(resolve, 250);
  });
  process.exit(code);
}

/**
 * The migration-only flags actually present on this invocation (issue #557).
 *
 * Derived from the parsed options rather than a second parser, so the scope
 * gate and the command handler can never disagree about what was given.
 */
function requestedMigrationFlags(options: CliOptions): string[] {
  const valueless = options.migrationValuelessFlags;
  const flags: string[] = [];
  if (options.migrationIssuesRequested) flags.push('--issues');
  if (options.migrationDest !== null || valueless.includes('--dest')) flags.push('--dest');
  if (options.migrationSource !== null || valueless.includes('--source')) flags.push('--source');
  if (options.migrationMilestone !== null || valueless.includes('--milestone')) {
    flags.push('--milestone');
  }
  if (options.migrationAddLabels.length > 0 || valueless.includes('--add-label')) {
    flags.push('--add-label');
  }
  if (options.migrationLabelMaps.length > 0 || valueless.includes('--map-label')) {
    flags.push('--map-label');
  }
  if (options.migrationRefRewrites.length > 0 || valueless.includes('--rewrite-ref')) {
    flags.push('--rewrite-ref');
  }
  if (!options.migrationCopyComments) flags.push('--no-comments');
  if (options.migrationKeepSource) flags.push('--keep-source');
  if (options.migrationPlansDir !== null || valueless.includes('--plans-dir')) {
    flags.push('--plans-dir');
  }
  if (options.migrationCreatePlanDir) flags.push('--create-plan-dir');
  return flags;
}

/** Triage-only flags present on this invocation (issue #574). */
function requestedTriageFlags(options: CliOptions): string[] {
  const flags: string[] = [];
  if (options.feedbackRequested) flags.push('--feedback');
  if (options.actionRequested) flags.push('--action');
  if (options.notesRequested) flags.push('--notes');
  return flags;
}

/** Best-effort scope resolution for signal/abort handlers; never throws. */
function resolveSignalWorkspace(parsedOptions: CliOptions | null) {
  try {
    const rawRepo = new FileConfigRepository();
    const rawConfig = rawRepo.loadConfig({
      customPath: parsedOptions?.configPath ?? null,
      cwd: parsedOptions?.workspaceDir || process.cwd()
    });
    const scope = resolveWorkspaceScope({
      cwd: process.cwd(),
      workspaceDir: parsedOptions?.workspaceDir ?? null,
      config: rawConfig
    });
    return { rawRepo, rawConfig, scope };
  } catch {
    return null;
  }
}

export async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  let parsedOptions: CliOptions | null = null;
  try {
    const parsed = parseArguments(rawArgs);
    parsedOptions = parsed.options;
  } catch {
    // Non-fatal fallback if parsing raw args fails
  }

  // Issue #542: the FIRST signal decides the disposition. A second delivery
  // while the first is settling is reported and ignored (the listeners are
  // `process.on`, not `process.once`) so a half-written stash or audit block
  // cannot be truncated, and the first disposition's exit code wins (AC9).
  let terminationStarted = false;
  let terminationSettled: Promise<void> | null = null;

  const runOperatorAbort = async (
    issueValue: number | undefined,
    disposition: ReturnType<typeof decideSignalDisposition>
  ): Promise<void> => {
    try {
      const resolved = resolveSignalWorkspace(parsedOptions);
      const stateRepo = new FileStateRepository({
        workspaceDir: resolved?.scope.stateRoot ?? parsedOptions?.workspaceDir,
        issue: issueValue
      });
      const commandExecutor = new ProcessCommandExecutor();
      let config;
      try {
        if (resolved) {
          config = new WorkspaceScopedConfigRepository({
            inner: resolved.rawRepo,
            workspacePackage: resolved.scope.package
          }).loadConfig({
            customPath: parsedOptions?.configPath ?? null,
            cwd: resolved.scope.workspaceDir
          });
        } else {
          config = new FileConfigRepository().loadConfig({
            customPath: parsedOptions?.configPath ?? null,
            cwd: parsedOptions?.workspaceDir || process.cwd()
          });
        }
      } catch {
        config = undefined;
      }
      const etherSandboxService = new EtherSandboxService(
        new CliEtherSandboxGateway({ commandExecutor }),
        new GithubEtherInstallerGateway({ commandExecutor })
      );
      const abortUseCase = new AbortPipelineUseCase({
        stateRepo,
        commandExecutor,
        worktreeManager: new GitWorktreeManager(commandExecutor, {
          packageName: resolved?.scope.packageName ?? null,
          packagePath: resolved?.scope.packagePath ?? null,
          worktreesDir: resolved?.scope.worktreesDir ?? null
        }),
        planGenerator: new FilePlanGenerator({
          packageName: resolved?.scope.plansPackage ?? null
        })
      });
      const result = await abortUseCase.execute({
        workspaceDir: resolved?.scope.workspaceDir ?? parsedOptions?.workspaceDir,
        issue: issueValue,
        force: disposition.force,
        quarantine: parsedOptions?.quarantine === true,
        noQuarantine: !disposition.quarantine,
        dryRun: parsedOptions?.dryRun === true,
        reason: disposition.reason,
        etherSandboxService,
        config
      });
      if (result.dryRun) {
        renderAbortDryRun(result);
      } else {
        renderAbortQuarantine(result);
      }
    } catch (err: unknown) {
      console.error(
        `⚠ Signal abort failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    await exitAfterFlush(disposition.exitCode);
  };

  const runSignalTermination = (signal: string): void => {
    if (terminationStarted) {
      console.error('[SIG] Termination already in progress — ignoring this signal.');
      return;
    }
    terminationStarted = true;

    const parsedToken = parseIssueToken(parsedOptions?.issue);
    const issueValue = parsedToken.kind === 'valid' ? parsedToken.issue : undefined;
    const resolved = resolveSignalWorkspace(parsedOptions);
    const stateRepo = new FileStateRepository({
      workspaceDir: resolved?.scope.stateRoot ?? parsedOptions?.workspaceDir,
      issue: issueValue
    });

    // Synchronous, best-effort checkpoint read: the disposition must be decided
    // before the first `await` so `runCli`'s continuation cannot win the exit
    // race. A corrupt checkpoint (#250) is tolerated — the preserve path must
    // never throw, and the abort path already handles it.
    let snapshot: StateMachineSnapshot | null;
    try {
      snapshot = stateRepo.load();
    } catch {
      snapshot = null;
    }

    const worktreePath = recordedWorktreePath(snapshot);
    const stage = snapshot?.currentStage ?? null;
    const mode = resolveSignalAbortMode({
      flag: parsedOptions?.signalAbort ?? null,
      env: process.env[SIGNAL_ABORT_ENV]
    });
    const disposition = decideSignalDisposition({
      signal,
      mode,
      stage,
      hasWorktree: worktreePath !== null,
      forceRequested: parsedOptions?.force === true,
      noQuarantineRequested: parsedOptions?.noQuarantine === true
    });

    if (disposition.kind === 'preserve') {
      // AC1/AC2: touch no checkpoint, worktree, container or audit state. The
      // only side effect is forwarding SIGTERM to tracked children — never the
      // abort protocol's SIGKILL.
      fs.writeSync(
        2,
        formatPreservedTermination({
          signal,
          stage,
          checkpointPath: stateRepo.getStateFilePath(),
          worktreePath,
          resumeCommand:
            issueValue === undefined
              ? null
              : `codeloop ${COMMAND_NEXT} --issue ${issueValue}`,
          abortCommand:
            issueValue === undefined
              ? null
              : `codeloop ${COMMAND_ABORT} --issue ${issueValue}`
        })
      );
      try {
        ProcessCommandExecutor.killAll('SIGTERM');
      } catch {
        // Best-effort: a child that already exited cannot fail the report.
      }
      process.exit(disposition.exitCode);
    }

    // AC4: the banner is printed BEFORE the first await so the operator learns
    // what is happening even if the abort itself wedges.
    console.error(
      `\n[${signal}] Operator abort requested — running the emergency abort protocol...`
    );
    terminationSettled = runOperatorAbort(issueValue, disposition);
  };

  // Issue #601: the detached AWAIT_CI poll worker exits after its terminal
  // outcome; signal handlers for operator abort must never run inside it.
  if (process.env[ENV_CI_POLL_WORKER] !== '1') {
    process.on('SIGINT', () => runSignalTermination('SIGINT'));
    process.on('SIGTERM', () => runSignalTermination('SIGTERM'));
    if (process.platform !== 'win32') {
      process.on('SIGUSR1', () => runSignalTermination('SIGUSR1'));
    }
  }

  try {
    const code = await runCli(rawArgs);
    if (terminationStarted) {
      if (terminationSettled) await terminationSettled;
      return;
    }
    if (code !== 0) {
      process.exit(code);
    }
  } catch (err: unknown) {
    if (terminationStarted) {
      if (terminationSettled) await terminationSettled;
      return;
    }
    console.error('Fatal:', err);
    process.exit(EXIT_CODE_FAILURE);
  }
}

export async function runCli(rawArgs: readonly string[] = process.argv.slice(2)): Promise<number> {
  // Issue #315 (Defect A): FIRST statement, before any command can write. The
  // guard lives in the entrypoint so `bin/codeloop.js` and every in-process
  // caller (the dist-level suites included) get it.
  installStreamErrorGuards();

  const { command, options, unknownFlags } = parseArguments(rawArgs);

  // Issue #248: unknown flags are rejected FIRST — before help, before version
  // and before any adapter, repository load or command body. A misspelled
  // `--dry-runn` must never become "no --dry-run at all" (#248 AC-248.9/10).
  const unknownViolations = validateUnknownFlags(unknownFlags);
  if (unknownViolations.length > 0) {
    for (const line of unknownViolations) {
      console.error(line);
    }
    return EXIT_CODE_FAILURE;
  }

  if (options.help) {
    printHelp();
    return EXIT_CODE_SUCCESS;
  }

  if (options.version) {
    console.log(`codeloop v${CLI_VERSION}`);
    return EXIT_CODE_SUCCESS;
  }

  // CHOKEPOINT 1 (issue #250, Scope B). ONE grammar for the `--issue` token,
  // applied before any command runs and before any checkpoint is read or
  // written. A token with trailing garbage is REJECTED, never clamped: the
  // four competing parsers this replaces disagreed about what `999abc` meant
  // (999 / the root / the literal file `tasks/999abc.json` / silently ignored),
  // which is how `status` came to read `tasks/999.json` while `halt` wrote
  // `.agyloop/state.json`.
  const issueToken = parseIssueToken(options.issue);
  if (issueToken.kind === 'invalid') {
    // stderr: stdout stays parseable for `--json` consumers.
    console.error(`✗ ${issueToken.message}`);
    return EXIT_CODE_FAILURE;
  }
  const issueValue: number | undefined = issueToken.kind === 'valid' ? issueToken.issue : undefined;

  // Treat 'yolo' subcommand or --yolo flag as YOLO execution. Computed BEFORE
  // the capability gate so the gate sees the command that will actually run.
  const effectiveCommand = command === null && options.yolo ? 'yolo' : command;

  // Issue #248: a flag the selected command cannot honour is a REFUSAL, not a
  // silent no-op. Runs before any adapter is constructed, so no mutation is
  // even possible (#248 AC-248.11).
  const capabilityViolations = validateCapability({
    command: effectiveCommand,
    yolo: options.yolo,
    worktreeSubcommand: options.worktreeSubcommand,
    critiqueSubcommand: options.critiqueSubcommand,
    etherSubcommand: options.etherSubcommand,
    opencodeSubcommand: options.opencodeSubcommand,
    phaseSubcommand: options.phaseSubcommand,
    leaseSubcommand: options.leaseSubcommand,
    awaitCiSubcommand: options.awaitCiSubcommand,
    dryRun: options.dryRun,
    json: options.json
  });
  if (capabilityViolations.length > 0) {
    for (const line of capabilityViolations) {
      console.error(line);
    }
    return EXIT_CODE_FAILURE;
  }

  // Issue #612: `--mode` is scoped to `swarm` / `phase run` and must carry a
  // valid execution mode. Refused before any adapter is constructed.
  const modeViolations = validateModeFlagScope({
    command: effectiveCommand,
    phaseSubcommand: options.phaseSubcommand,
    modeRequested: options.modeRequested,
    mode: options.mode
  });
  if (modeViolations.length > 0) {
    for (const line of modeViolations) {
      console.error(line);
    }
    return EXIT_CODE_FAILURE;
  }

  // Issue #267: plan inputs are scoped to the commands that execute a plan,
  // and a present-but-valueless flag is a LOUD failure — never a silent
  // fall-through to a freshly scaffolded plan directory.
  const planInputViolations = validatePlanInputScope({
    command: effectiveCommand,
    planPathRequested: options.planPathRequested,
    planDirRequested: options.planDirRequested
  });
  const planInputMissing: string[] = [];
  if (options.planPathRequested && options.planPath === null) {
    planInputMissing.push(
      `✗ '${FLAG_PLAN_PATH}' was provided without a value. Nothing was changed; supply a plan file path (or remove the flag).`
    );
  }
  if (options.planDirRequested && options.planDir === null) {
    planInputMissing.push(
      `✗ '${FLAG_PLAN_DIR}' was provided without a value. Nothing was changed; supply a plan directory path (or remove the flag).`
    );
  }
  if (planInputViolations.length > 0 || planInputMissing.length > 0) {
    for (const line of [...planInputViolations, ...planInputMissing]) {
      console.error(line);
    }
    return EXIT_CODE_FAILURE;
  }

  // Issue #557: the migration flags are scoped to `migrate-issue`. A flag the
  // selected command cannot honour is refused, never silently dropped.
  const migrationFlagsRequested = requestedMigrationFlags(options);
  const migrationFlagViolations = validateMigrationFlagScope({
    command: effectiveCommand,
    migrationFlagsRequested
  });
  // Issue #557 (review round 1): a migration VALUE flag given without a value
  // is a LOUD failure, never "no milestone at all". `--milestone --keep-source`
  // must not run a real migration with the milestone silently dropped.
  const migrationMissing: string[] = [];
  if (migrationFlagViolations.length === 0) {
    for (const flag of options.migrationValuelessFlags) {
      migrationMissing.push(
        `✗ '${flag}' was provided without a value. Nothing was changed; supply a value (or remove the flag).`
      );
    }
  }
  if (migrationFlagViolations.length > 0 || migrationMissing.length > 0) {
    for (const line of [...migrationFlagViolations, ...migrationMissing]) {
      console.error(line);
    }
    return EXIT_CODE_FAILURE;
  }

  // Issue #574: triage-only flags never silently drop on other commands.
  const triageFlagViolations = validateTriageFlagScope({
    command: effectiveCommand,
    flags: requestedTriageFlags(options)
  });
  if (triageFlagViolations.length > 0) {
    for (const line of triageFlagViolations) {
      console.error(line);
    }
    return EXIT_CODE_FAILURE;
  }

  // Issue #575/#576: `--simple` is scoped to `status` and `next`.
  const simpleViolations = validateSimpleFlagScope({
    command: effectiveCommand,
    simple: options.simple
  });
  if (simpleViolations.length > 0) {
    for (const line of simpleViolations) {
      console.error(line);
    }
    return EXIT_CODE_FAILURE;
  }

  // Issue #593: `--out` is scoped to `phase prompt` and requires a value.
  const outViolations = validateOutFlagScope({
    command: effectiveCommand,
    phaseSubcommand: options.phaseSubcommand,
    outPathRequested: options.outPathRequested,
    outPath: options.outPath
  });
  if (outViolations.length > 0) {
    for (const line of outViolations) {
      console.error(line);
    }
    return EXIT_CODE_FAILURE;
  }

  // Issue #604: `--usage-file` is scoped to `usage` and a present-but-valueless
  // flag is a loud refusal before any adapter is constructed.
  const usageFileViolations = validateUsageFileScope({
    command: effectiveCommand,
    usageFileRequested: options.usageFileRequested
  });
  const usageFileMissing: string[] = [];
  if (usageFileViolations.length === 0 && options.usageFileRequested && options.usageFile === null) {
    usageFileMissing.push(
      `✗ '${FLAG_USAGE_FILE}' was provided without a value. Nothing was changed; supply a usage file path (or '-').`
    );
  }
  if (usageFileViolations.length > 0 || usageFileMissing.length > 0) {
    for (const line of [...usageFileViolations, ...usageFileMissing]) {
      console.error(line);
    }
    return EXIT_CODE_FAILURE;
  }

  // Issue #609: ingest flags are scoped to `ingest`, `--no-ingest` to planning
  // commands, and present-but-valueless value flags are refused loudly.
  const ingestFlagViolations = validateIngestFlagScope({
    command: effectiveCommand,
    ingestSourceRequested: options.ingestSourceRequested,
    ingestStatusRequested: options.ingestStatusRequested,
    digestFileRequested: options.digestFileRequested,
    noIngest: options.noIngest
  });
  const ingestValueViolations =
    ingestFlagViolations.length === 0
      ? validateIngestValueFlags({
          ingestSourceRequested: options.ingestSourceRequested,
          ingestSource: options.ingestSource,
          ingestStatusRequested: options.ingestStatusRequested,
          ingestStatus: options.ingestStatus,
          digestFileRequested: options.digestFileRequested,
          digestFile: options.digestFile
        })
      : [];
  if (ingestFlagViolations.length > 0 || ingestValueViolations.length > 0) {
    for (const line of [...ingestFlagViolations, ...ingestValueViolations]) {
      console.error(line);
    }
    return EXIT_CODE_FAILURE;
  }

  // Issue #610: INTERVIEW flags are scoped to `interview` / planning commands,
  // and a present-but-valueless `--answers-file` is refused loudly.
  const interviewFlagViolations = validateInterviewFlagScope({
    command: effectiveCommand,
    skipInterview: options.skipInterview,
    answersFileRequested: options.answersFileRequested,
    answersStdin: options.answersStdin
  });
  const interviewValueViolations =
    interviewFlagViolations.length === 0
      ? validateInterviewValueFlags({
          answersFileRequested: options.answersFileRequested,
          answersFile: options.answersFile
        })
      : [];
  if (interviewFlagViolations.length > 0 || interviewValueViolations.length > 0) {
    for (const line of [...interviewFlagViolations, ...interviewValueViolations]) {
      console.error(line);
    }
    return EXIT_CODE_FAILURE;
  }

  // Issue #614: clean-room flags are scoped to task-executing commands, need
  // both lists, and every present-but-valueless list flag is refused loudly.
  const cleanRoomViolations = validateCleanRoomFlagScope({
    command: effectiveCommand,
    cleanRoom: options.cleanRoom,
    cleanRoomAllowRequested: options.cleanRoomAllowRequested,
    cleanRoomForbidRequested: options.cleanRoomForbidRequested,
    allowedInputs: options.cleanRoomAllowedInputs,
    forbiddenPaths: options.cleanRoomForbiddenPaths,
    valuelessFlags: options.cleanRoomValuelessFlags
  });
  if (cleanRoomViolations.length > 0) {
    for (const line of cleanRoomViolations) {
      console.error(line);
    }
    return EXIT_CODE_FAILURE;
  }

  // Issue #349, CHOKEPOINT 2: `--refute` is scoped to `review`, a missing value
  // is a loud failure, and every token is parsed into a `FindingRefutation`
  // BEFORE any repository is constructed — so a malformed refutation can never
  // touch state, and every command gets the same diagnostic.
  const refutations: FindingRefutation[] = [];
  const refutationViolations = validateRefutationScope({
    command: effectiveCommand,
    refuteRequested: options.refuteRequested
  });
  const refutationInvalid: string[] = [];
  if (refutationViolations.length === 0 && options.refuteRequested) {
    if (options.refuteSpecs.length === 0) {
      refutationInvalid.push(NOTE_REFUTATION_REQUIRES_VALUE);
    } else {
      for (const spec of options.refuteSpecs) {
        try {
          refutations.push(FindingRefutation.parse(spec));
        } catch (err: unknown) {
          // A ValidationError wraps the operator-facing note in its `reason`;
          // printing the wrapper ("Validation failed for field 'refute': …")
          // would bury the diagnostic the operator has to act on.
          if (err instanceof ValidationError) {
            const reason = err.details?.reason;
            refutationInvalid.push(typeof reason === 'string' ? reason : err.message);
          } else {
            refutationInvalid.push(err instanceof Error ? err.message : String(err));
          }
        }
      }
    }
  }
  if (refutationViolations.length > 0 || refutationInvalid.length > 0) {
    for (const line of [...refutationViolations, ...refutationInvalid]) {
      console.error(line);
    }
    return EXIT_CODE_FAILURE;
  }

  // Issue #267: a supplied plan path is relative to the OPERATOR's cwd (the
  // repo root), not to the task worktree the implementation later runs in.
  // Resolve it ONCE here, so every downstream use case receives an absolute
  // path that is valid from any workspace.
  if (options.planPath) {
    options.planPath = path.resolve(options.planPath);
  }
  if (options.planDir) {
    options.planDir = path.resolve(options.planDir);
  }

  // Issue #425: ONE workspace for the whole invocation. `--workspace` must rebind
  // BOTH halves of a run — the checkpoint that is read AND the repository the run
  // provisions/measures in — so the lifecycle gets this value, never the process cwd.
  const lifecycleWorkspaceDir = path.resolve(options.workspaceDir || process.cwd());

  const ctx = createCommandContext({
    command,
    options,
    issueValue,
    effectiveCommand,
    refutations,
    lifecycleWorkspaceDir
  });

  // Issue #574: triage carve-out covers read-only list mode, `propose`, and
  // policy-permitted direct `<action>` only. `approve` and `--feedback` are
  // root/operator-only (a subagent can never self-approve or fabricate an
  // operator note). `halt` stays permitted so a runner can report quota.
  const triageSubagentAllowed =
    effectiveCommand === COMMAND_TRIAGE &&
    !options.feedbackRequested &&
    options.triageAction !== 'approve';
  if (process.env.AGY_SUBAGENT === '1' && !triageSubagentAllowed && effectiveCommand !== COMMAND_HALT && (STATE_MUTATING_COMMANDS as readonly (string | null)[]).includes(effectiveCommand)) {
    console.error('Error: Execution blocked. Subagents are not permitted to mutate global pipeline state.');
    console.error(`Command '${effectiveCommand === null ? '(default)' : effectiveCommand}' violates the Zero Direct Root Mutation invariant.`);
    return EXIT_CODE_FAILURE;
  }

  return await dispatch(ctx);
}
