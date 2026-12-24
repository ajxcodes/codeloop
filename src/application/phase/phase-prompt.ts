/**
 * codeloop - PhasePromptUseCase (issue #593)
 */

import { renderPhasePrompt } from '../../domain';
import type { PhaseBaseDependencies, PhasePromptResult } from './types';
import { loadDefinitionOrThrow } from './phase-shared';

export type PhasePromptDependencies = PhaseBaseDependencies;

export class PhasePromptUseCase {
  private readonly definitionRepository;

  constructor(deps: PhasePromptDependencies) {
    this.definitionRepository = deps.definitionRepository;
  }

  public async execute(params: {
    readonly argument: string;
    readonly workspaceDir?: string;
    readonly dryRun?: boolean;
    readonly outPath?: string | null;
  }): Promise<PhasePromptResult> {
    const dryRun = params.dryRun === true;
    const workspaceDir = params.workspaceDir || process.cwd();
    const { definition, definitionPath } = await loadDefinitionOrThrow(
      this.definitionRepository,
      params.argument,
      workspaceDir
    );
    const prompt = renderPhasePrompt(definition);
    const outPath = params.outPath ?? null;
    const wouldWrite: string[] = [];
    if (outPath && dryRun) {
      wouldWrite.push(`write prompt to ${outPath}`);
    }
    return {
      dryRun,
      definition,
      definitionPath,
      prompt,
      wouldWrite,
      outPath
    };
  }
}
