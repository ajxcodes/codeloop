/**
 * codeloop - PhaseDefinitionRepository Port (issue #593)
 */

export interface LoadedPhaseDefinitionFile {
  readonly path: string;
  readonly raw: unknown;
  readonly phaseIdHint: string | null;
}

export interface PhaseDefinitionRepository {
  load(input: {
    readonly argument: string;
    readonly workspaceDir: string;
  }): Promise<LoadedPhaseDefinitionFile> | LoadedPhaseDefinitionFile;
}
