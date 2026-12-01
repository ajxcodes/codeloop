/**
 * codeloop - RunLifecycleUseCase public surface (issue #547 split).
 *
 * Explicit re-exports only: `src/application/index.ts` fans out with
 * `export *`, so a wildcard here could introduce an ambiguous name (TS2308).
 */
export { RunLifecycleUseCase } from './use-case';
export type {
  RunLifecycleParams,
  PersistedPauseAdvisory,
  RunLifecycleResult,
  RunLifecycleDependencies
} from './types';
