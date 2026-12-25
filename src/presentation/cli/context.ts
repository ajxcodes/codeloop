import { CliOptions } from './types';
import { computePromptsAllowed } from './runtime-guards';
import { FindingRefutation, TaskTokenLedger, resolveHostToolVocabulary } from '../../domain';
import { FileStateRepository, FileConfigRepository, GeminiModelCatalog, FilePlanGenerator, FilePromptRepository, ProcessCommandExecutor, FileBuildDetector, FileStandardsRepository, CliCritiqueGateway, GithubCritiqueInstallerGateway, CliEtherSandboxGateway, GithubEtherInstallerGateway, ReadlineConfirmationPrompt, GitWorktreeManager, RunnerFactory, FileGateReportRepository, FileSourceReader, FileIssueMigrationWorkspace, VcsGatewayFactory } from '../../infrastructure';
import type { StateRepository, VcsPlatformGateway } from '../../ports';
import { RunLifecycleUseCase, InferBaseBranchUseCase, ManageCritiqueUseCase, ManageIssueMigrationUseCase, EtherSandboxService } from '../../application';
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
  readonly promptsAllowed: boolean;
  readonly stateRepo: FileStateRepository;
  readonly githubGateway: VcsPlatformGateway;
  readonly configRepo: FileConfigRepository;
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
  const stateRepo = new FileStateRepository({ workspaceDir: options.workspaceDir, issue: issueValue });
  const configRepo = new FileConfigRepository();
  const modelCatalog = new GeminiModelCatalog({ configRepo });
  const planGenerator = new FilePlanGenerator();
  const promptRepo = new FilePromptRepository();
  const commandExecutor = new ProcessCommandExecutor();
  const buildDetector = new FileBuildDetector();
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
  const worktreeManager = new GitWorktreeManager(commandExecutor);

  const config = configRepo.loadConfig({
    customPath: options.configPath,
    model: options.model || undefined,
    cwd: lifecycleWorkspaceDir
  });
  const githubGateway = VcsGatewayFactory.create({
    config,
    env: process.env,
    cwd: lifecycleWorkspaceDir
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
        workspaceDir: lifecycleWorkspaceDir,
        issue: issueValue ?? null
      }),
      sourceFileReader: new FileSourceReader(),
      etherSandboxService
    });

  const makeInferBaseBranchUseCase = (repo: StateRepository): InferBaseBranchUseCase =>
    new InferBaseBranchUseCase(worktreeManager, githubGateway, repo, configRepo);

  const manageCritiqueUseCase = new ManageCritiqueUseCase(critique, critiqueInstaller);
  const migrationWorkspace = new FileIssueMigrationWorkspace();
  const manageIssueMigrationUseCase = new ManageIssueMigrationUseCase(githubGateway);

  return {
    command,
    options,
    issueValue,
    effectiveCommand,
    refutations,
    lifecycleWorkspaceDir,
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
    manageIssueMigrationUseCase
  };
}
