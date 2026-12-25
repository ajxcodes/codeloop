/**
 * codeloop - PhaseInitUseCase (issue #593)
 */

import { PhaseCheckpoint, PhaseOrchestrationError, PHASE_STOP_CODES } from '../../domain';
import type {
  PhaseBaseDependencies,
  PhaseGitDependencies,
  PhaseGitHubDependencies,
  PhaseInitResult
} from './types';
import { loadDefinitionOrThrow, redactCheckpoint } from './phase-shared';
import { resolveAndValidatePhase } from './phase-validation';

export type PhaseInitDependencies = PhaseBaseDependencies &
  PhaseGitDependencies &
  PhaseGitHubDependencies;

export class InitPhaseUseCase {
  private readonly definitionRepository;
  private readonly checkpointRepository;
  private readonly gitGateway;
  private readonly githubGateway;
  private readonly now: () => Date;

  constructor(deps: PhaseInitDependencies) {
    this.definitionRepository = deps.definitionRepository;
    this.checkpointRepository = deps.checkpointRepository;
    this.gitGateway = deps.gitGateway;
    this.githubGateway = deps.githubGateway;
    this.now = deps.now ?? (() => new Date());
  }

  public async execute(params: {
    readonly argument: string;
    readonly workspaceDir?: string;
    readonly dryRun?: boolean;
  }): Promise<PhaseInitResult> {
    const dryRun = params.dryRun === true;
    const workspaceDir = params.workspaceDir || process.cwd();
    const { definition, definitionPath } = await loadDefinitionOrThrow(
      this.definitionRepository,
      params.argument,
      workspaceDir
    );

    const existing = await Promise.resolve(this.checkpointRepository.load(definition.id));
    const context = await resolveAndValidatePhase({
      definition,
      definitionPath,
      gitGateway: this.gitGateway,
      githubGateway: this.githubGateway,
      workspaceDir
    });

    if (existing) {
      if (existing.definitionPath !== definitionPath) {
        throw new PhaseOrchestrationError(
          PHASE_STOP_CODES.INVALID_STATE,
          `Phase '${definition.id}' is already initialized from '${existing.definitionPath}', which conflicts with '${definitionPath}'.`,
          { phaseId: definition.id }
        );
      }
      return {
        dryRun,
        definition,
        definitionPath,
        context,
        checkpoint: existing,
        checkpointPath: this.checkpointRepository.getCheckpointPath(definition.id),
        created: false,
        wouldWrite: [],
        ...(context.currentBranch ? {} : {})
      };
    }

    const gitAction = await this.gitGateway.ensureCollectorBranch({
      collectorBranch: definition.collectorBranch,
      baseBranch: definition.baseBranch,
      workspaceDir: context.workspaceRoot,
      dryRun
    });
    const checkpoint = PhaseCheckpoint.initial(definition, definitionPath, this.now());
    const checkpointPath = this.checkpointRepository.getCheckpointPath(definition.id);
    const wouldWrite: string[] = [];
    if (dryRun) {
      wouldWrite.push(`write phase checkpoint ${checkpointPath}`);
    } else {
      await Promise.resolve(this.checkpointRepository.save(redactCheckpoint(definition, checkpoint)));
    }
    return {
      dryRun,
      definition,
      definitionPath,
      context,
      checkpoint,
      checkpointPath,
      created: true,
      gitAction: gitAction.action,
      wouldWrite
    };
  }
}
