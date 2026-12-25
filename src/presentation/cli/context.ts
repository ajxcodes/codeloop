import { CliOptions } from './types';
import { computePromptsAllowed } from './runtime-guards';
import { FindingRefutation, TaskTokenLedger, resolveHostToolVocabulary, CleanRoomPolicy } from '../../domain';
import { FileStateRepository, FileConfigRepository, GeminiModelCatalog, FilePlanGenerator, FilePromptRepository, ProcessCommandExecutor, FileBuildDetector, FileStandardsRepository, CliCritiqueGateway, GithubCritiqueInstallerGateway, CliEtherSandboxGateway, GithubEtherInstallerGateway, ReadlineConfirmationPrompt, GitWorktreeManager, RunnerFactory, FileGateReportRepository, FileSourceReader, FileIssueMigrationWorkspace, VcsGatewayFactory, WorkspaceScopedConfigRepository, resolveWorkspaceScope, FileVisualParityAdapter, FileCiPoller } from '../../infrastructure';
import type { ResolvedWorkspaceScope } from '../../infrastructure';
import type { StateRepository, VcsPlatformGateway, ConfigRepository, WorkspacePackageConfig } from '../../ports';
import { RunLifecycleUseCase, InferBaseBranchUseCase, ManageCritiqueUseCase, ManageIssueMigrationUseCase, EtherSandboxService, VisualParityService } from '../../application';
import type { AgentRunnerPort, CodeLoopConfig } from '../../ports';
import type { HostToolVocabulary } from '../../domain';

/**
 * The ONE command context every extracted handler consumes (issue #547).
 *
 * `runCli` validates the invocation, builds this context exactly once and hands
 * it to `dispatch`, so "one context, many branches" — the invariant #441
 * established with `resolveCommandContext` — survives the split.
 */
export interface CliCommandContext {
  readonly command: string | null;
  readonly options: CliOptions;
  readonly issueValue: number | undefined;
  readonly effectiveCommand: string | null;
  readonly refutations: readonly FindingRefutation[];
  readonly lifecycleWorkspaceDir: string;
  readonly stateRoot: string;
  readonly workspacePackage: WorkspacePackageConfig | null;
  readonly workspaceScope: ResolvedWorkspaceScope;
  /** Resolved clean-room policy for this invocation, or null when disabled (issue #614). */
  readonly cleanRoomPolicy: CleanRoomPolicy | null;
  readonly promptsAllowed: boolean;
  readonly stateRepo: FileStateRepository;
  readonly githubGateway: VcsPlatformGateway;
  readonly configRepo: ConfigRepository;
  readonly modelCatalog: GeminiModelCatalog;
  readonly planGenerator: FilePlanGenerator;
  readonly promptRepo: FilePromptRepository;
  readonly commandExecutor: ProcessCommandExecutor;
  readonly buildDetector: FileBuildDetector;
  readonly standardsRepo: FileStandardsRepository;
  readonly critique: CliCritiqueGateway;
  readonly critiqueInstaller: GithubCritiqueInstallerGateway;
  readonly etherSandboxService: EtherSandboxService;
  readonly confirmationPrompt: ReadlineConfirmationPrompt;
  readonly worktreeManager: GitWorktreeManager;
  readonly config: CodeLoopConfig;
  readonly hostVocabulary: HostToolVocabulary | null;
  readonly runner: AgentRunnerPort;
  readonly makeLifecycleUseCase: (repo: StateRepository) => RunLifecycleUseCase;
  readonly makeInferBaseBranchUseCase: (repo: StateRepository) => InferBaseBranchUseCase;
  readonly manageCritiqueUseCase: ManageCritiqueUseCase;
  /** The filesystem side of `migrate-issue` (issue #557). */
  readonly migrationWorkspace: FileIssueMigrationWorkspace;
  /** The shared tracker bookkeeper `migrate-issue` reuses to close sources. */
  readonly manageIssueMigrationUseCase: ManageIssueMigrationUseCase;
  /** Durable AWAIT_CI background poller lock/launcher (issue #601). */
  readonly ciPoller: FileCiPoller;
}

/** The invocation facts `runCli` resolves before any adapter is constructed. */
export interface CliCommandContextParams {
  readonly command: string | null;
  readonly options: CliOptions;
  readonly issueValue: number | undefined;
  readonly effectiveCommand: string | null;
  readonly refutations: readonly FindingRefutation[];
  readonly lifecycleWorkspaceDir: string;
}

/**
 * Builds every adapter, the loaded config and the use-case factories ONCE.
 *
 * The body is the adapter block `runCli` used to inline; only the receiver
 * changed (issue #547, behaviour identical).
 */
export function createCommandContext(params: CliCommandContextParams): CliCommandContext {
  const { command, options, issueValue, effectiveCommand, refutations, lifecycleWorkspaceDir } = params;
  const rawConfigRepo = new FileConfigRepository();
  const rawConfig = rawConfigRepo.loadConfig({
    customPath: options.configPath,
    model: options.model || undefined,
    cwd: lifecycleWorkspaceDir
  });
  const workspaceScope = resolveWorkspaceScope({
    cwd: process.cwd(),
    workspaceDir: options.workspaceDir,
    config: rawConfig
  });
  const scopedLifecycleWorkspaceDir = workspaceScope.workspaceDir;
  const configRepo = new WorkspaceScopedConfigRepository({
    inner: rawConfigRepo,
    workspacePackage: workspaceScope.package
  });
  const stateRepo = new FileStateRepository({
    workspaceDir: workspaceScope.stateRoot,
    issue: issueValue
  });
  const modelCatalog = new GeminiModelCatalog({ configRepo });
  const planGenerator = new FilePlanGenerator({ packageName: workspaceScope.plansPackage });
  const promptRepo = new FilePromptRepository();
  const commandExecutor = new ProcessCommandExecutor();
  const visualParityService = new VisualParityService(
    new FileVisualParityAdapter(commandExecutor)
  );
  const buildDetector = new FileBuildDetector({ packagePath: workspaceScope.packagePath });
  const standardsRepo = new FileStandardsRepository();
  const critique = new CliCritiqueGateway();
  const critiqueInstaller = new GithubCritiqueInstallerGateway();
  const etherSandboxService = new EtherSandboxService(
    new CliEtherSandboxGateway({ commandExecutor }),
    new GithubEtherInstallerGateway({ commandExecutor })
  );
  // Single source of truth for prompt permission (issue #218 AC6). Computed once and
  // reused by every prompt-issuing call site; also handed to the readline adapter so
  // a non-interactive session cannot block even if a caller forgets to gate.
  const promptsAllowed = computePromptsAllowed(
    options,
    Boolean(process.stdin.isTTY),
    Boolean(process.stdout.isTTY)
  );
  const confirmationPrompt = new ReadlineConfirmationPrompt({ interactive: promptsAllowed });
  const worktreeManager = new GitWorktreeManager(commandExecutor, {
    packageName: workspaceScope.packageName,
    packagePath: workspaceScope.packagePath,
    worktreesDir: workspaceScope.worktreesDir
  });

  const config = configRepo.loadConfig({
    customPath: options.configPath,
    model: options.model || undefined,
    cwd: lifecycleWorkspaceDir
  });
  const githubGateway = VcsGatewayFactory.create({
    config,
    env: process.env,
    cwd: scopedLifecycleWorkspaceDir
  });

  // Issue #290: the host the role prompts describe. Resolved ONCE here, beside
  // the config load, so every operator surface below reads the same selection
  // (`config.runner` already carries the CODELOOP_RUNNER override).
  const hostVocabulary = resolveHostToolVocabulary(config.runner);

  const cumulativeTokens = (): number => {
    try {
      const snapshot = stateRepo.load();
      if (!snapshot || !Array.isArray(snapshot.tokenLedger)) {
        return 0;
      }
      return new TaskTokenLedger(snapshot.tokenLedger).cumulativeTokens;
    } catch {
      return 0;
    }
  };

  const runner = RunnerFactory.createRunner({
    config,
    commandExecutor,
    eventSink: stateRepo,
    cumulativeTokens
  });

  // Factories (issue #250): the lifecycle and the branch inference must be built
  // against the RESOLVED repository, so a task-scoped command writes the task
  // checkpoint and never the root. The previous single top-level instance was
  // bound to the unscoped repository, so `transition` wrote the root while
  // `status` read the task file.
  const makeLifecycleUseCase = (repo: StateRepository): RunLifecycleUseCase =>
    new RunLifecycleUseCase({
      stateRepo: repo,
      configRepo,
      planGenerator,
      githubGateway,
      commandExecutor,
      buildDetector,
      standardsRepo,
      critique,
      critiqueInstaller,
      confirmationPrompt,
      worktreeManager,
      gateReportRepo: new FileGateReportRepository({
        workspaceDir: workspaceScope.stateRoot,
        issue: issueValue ?? null
      }),
      sourceFileReader: new FileSourceReader(),
      etherSandboxService,
      visualParityService
    });

  const makeInferBaseBranchUseCase = (repo: StateRepository): InferBaseBranchUseCase =>
    new InferBaseBranchUseCase(worktreeManager, githubGateway, repo, configRepo);

  const manageCritiqueUseCase = new ManageCritiqueUseCase(critique, critiqueInstaller);
  const migrationWorkspace = new FileIssueMigrationWorkspace();
  const manageIssueMigrationUseCase = new ManageIssueMigrationUseCase(githubGateway);
  const cleanRoomPolicy = options.cleanRoom
    ? CleanRoomPolicy.fromLists({
        allowedInputs: options.cleanRoomAllowedInputs,
        forbiddenPaths: options.cleanRoomForbiddenPaths
      })
    : null;
  const ciPoller = new FileCiPoller();

  return {
    command,
    options,
    issueValue,
    effectiveCommand,
    refutations,
    lifecycleWorkspaceDir: scopedLifecycleWorkspaceDir,
    stateRoot: workspaceScope.stateRoot,
    workspacePackage: workspaceScope.package,
    workspaceScope,
    cleanRoomPolicy,
    promptsAllowed,
    stateRepo,
    githubGateway,
    configRepo,
    modelCatalog,
    planGenerator,
    promptRepo,
    commandExecutor,
    buildDetector,
    standardsRepo,
    critique,
    critiqueInstaller,
    etherSandboxService,
    confirmationPrompt,
    worktreeManager,
    config,
    hostVocabulary,
    runner,
    makeLifecycleUseCase,
    makeInferBaseBranchUseCase,
    manageCritiqueUseCase,
    migrationWorkspace,
    manageIssueMigrationUseCase,
    ciPoller
  };
}
