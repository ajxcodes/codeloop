/**
 * codeloop - CLI public surface (issue #547 split).
 *
 * Explicit re-exports only: `src/presentation/index.ts` fans out with
 * `export *`, so a wildcard here could introduce an ambiguous name (TS2308).
 * The runtime key set is exactly the 18 values `tests/presentation/cli-command-context.test.ts`
 * pins; the three type-only names are erased.
 */
export { runCli } from './entry';
export { main } from './entry';
export { printHelp, parseArguments, RESUME_COMMAND, COMMIT_GATE_COMMAND, APPROVAL_GATE_COMMAND } from './parsing';
export { computePromptsAllowed, lifecycleHaltExitCode, persistedHaltExitCode, installStreamErrorGuards } from './runtime-guards';
export { synthesiseHumanGatePause, readPersistedGatePause } from './gate-pause';
export { formatVerdictInputMissing, formatStageBadge, dismissCountLines, printTriageRefusal, printTriageDismissOutcome } from './formatting';
export type { CliOptions, ParsedCliArgs, PersistedGatePause } from './types';
