/**
 * codeloop - Shared next-action factory (issue #593)
 *
 * Builds the exact `GetNextActionUseCase` wiring used by `codeloop next` and
 * adapts it for phase orchestration's `PhaseIssueDirectiveReader`.
 */

import {
  DetectImplementationDiffUseCase,
  GetNextActionUseCase,
  type PhaseIssueDirectiveReader
} from '../../application';
import {
  CliCiLogDistiller,
  FileGateReportRepository,
  FileWorkspaceMutationProbe
} from '../../infrastructure';
import type { StateRepository } from '../../ports';
import type { StateMachineSnapshot } from '../../domain';
import type { CliCommandContext } from './context';

export function buildGetNextActionUseCase(
  cliContext: CliCommandContext,
  repo: StateRepository,
  _issue?: number | string | null
): GetNextActionUseCase {
  void _issue;
  const {
    configRepo,
    planGenerator,
    githubGateway,
    worktreeManager,
    buildDetector,
    makeInferBaseBranchUseCase,
    critique,
    commandExecutor,
    options,
    etherSandboxService
  } = cliContext;
  return new GetNextActionUseCase(
    repo,
    configRepo,
    planGenerator,
    githubGateway,
    undefined,
    worktreeManager,
    buildDetector,
    makeInferBaseBranchUseCase(repo),
    critique,
    new DetectImplementationDiffUseCase(commandExecutor),
    new FileGateReportRepository({ workspaceDir: options.workspaceDir || process.cwd() }),
    new FileWorkspaceMutationProbe(commandExecutor),
    new CliCiLogDistiller({ commandExecutor }),
    etherSandboxService,
    commandExecutor
  );
}

export function createPhaseIssueDirectiveReader(
  cliContext: CliCommandContext,
  stateRepo: StateRepository
): PhaseIssueDirectiveReader {
  const scopedRepoFor = (issue: number): StateRepository => {
    if (typeof stateRepo.forIssue === 'function') {
      return stateRepo.forIssue(issue);
    }
    return stateRepo;
  };
  return {
    async readSnapshot(issue: number): Promise<StateMachineSnapshot | null> {
      const repo = scopedRepoFor(issue);
      return await Promise.resolve(repo.load());
    },
    async getDirective(
      issue: number,
      options: { readonly dryRun: boolean; readonly workspaceDir: string; readonly phaseId?: string }
    ) {
      const repo = scopedRepoFor(issue);
      const useCase = buildGetNextActionUseCase(cliContext, repo, issue);
      return await useCase.execute({
        configPath: cliContext.options.configPath,
        issue,
        dryRun: options.dryRun,
        workspaceDir: options.workspaceDir || cliContext.lifecycleWorkspaceDir
      });
    }
  };
}
