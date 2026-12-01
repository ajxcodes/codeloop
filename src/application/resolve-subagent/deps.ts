import { ConfigRepository, GitHubGateway, PromptRepository, CritiquePort, BuildDetectorPort, CodeLoopConfig } from '../../ports';
import { ManageCritiqueUseCase } from '../manage-critique';
import type { HostToolVocabulary } from '../../domain';
import { resolveHostToolVocabulary } from '../../domain';

/**
 * The dependency surface every extracted prompt builder reads.
 *
 * `ResolveSubagentUseCase` satisfies it structurally (its fields are public
 * readonly), so the class passes `this` and no field is duplicated here.
 */
export interface PromptBuilderDeps {
  readonly configRepo: ConfigRepository;
  readonly githubGateway?: GitHubGateway;
  readonly promptRepo?: PromptRepository;
  readonly critiquePort?: CritiquePort;
  readonly manageCritiqueUseCase?: ManageCritiqueUseCase;
  readonly buildDetector?: BuildDetectorPort;
}

/**
 * Resolves the selected host ONCE per render (issue #290, invariant I4).
 *
 * A builder that is handed no config resolves `null`, which is the identity:
 * the host-neutral #241 prose and the Antigravity asset stay the default.
 */
export function vocabularyFor(config?: CodeLoopConfig): HostToolVocabulary | null {
  return resolveHostToolVocabulary(config?.runner);
}
