/**
 * codeloop - ResolveSubagentUseCase public surface (issue #547 split).
 *
 * Explicit re-exports only: `src/application/index.ts` and `src/index.ts` fan
 * out with `export *`, so a wildcard inside this directory could introduce an
 * ambiguous name (TS2308).
 */
export { ResolveSubagentUseCase } from './use-case';
export {
  PLANNER_SUBAGENT_DEF,
  DISCOVERY_SUBAGENT_DEF,
  IMPLEMENTER_SUBAGENT_DEF,
  GATE_SUBAGENT_DEF,
  REVIEWER_SUBAGENT_DEF,
  TRIAGE_SUBAGENT_DEF,
  DIFF_EXCLUDED_PATHSPECS,
  DIFF_EXCLUDED_PATTERNS,
  DIFF_EXCLUDE_ARGS,
  MAX_INLINE_DIFF_LINES,
  ANTI_INCEPTION_GUARDRAIL
} from './definitions';
export type {
  SubagentCapabilities,
  SubagentDescriptor,
  ResolveSubagentOptions,
  SystemPromptOptions,
  PlanningTaskPromptParams,
  ImplementationTaskPromptParams,
  GateTaskPromptParams,
  ReviewerTaskPromptParams,
  TriageTaskPromptParams,
  IngestTaskPromptParams
} from './types';
