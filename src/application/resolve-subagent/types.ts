import { CodeLoopConfig, GitHubIssueData, BuildDetectorPort } from '../../ports';
import type { HostToolVocabulary, RecordedPlanDeviation, ResolvedRunnerRoute, CleanRoomPolicy } from '../../domain';
import { SmokeProtocol, DiagnosticSnippet, GateCommandSource, GateCommandComposition } from '../../domain';
import type { PlanIntegrityVerdict } from '../resolve-gate-verification';

export interface SubagentCapabilities {
  readonly enable_write_tools: boolean;
  readonly enable_subagent_tools: boolean;
  readonly enable_mcp_tools: boolean;
}

export interface SubagentDescriptor {
  readonly name: string;
  readonly role: string;
  readonly description: string;
  readonly model: string;
  readonly apiModel: string;
  readonly tools: readonly string[];
  /**
   * The write-tool vocabulary summary, derived from the SAME `vocabulary` as
   * `tools` (issue #554, AC6). Carrying both on one descriptor makes the
   * `Write Tools` and `Whitelisted` banner lines structurally incapable of
   * naming different hosts.
   */
  readonly writeCapabilitySummary: string;
  readonly capabilities: SubagentCapabilities;
  readonly system_prompt: string;
  /** Resolved config-driven runner chain, present only when routing is configured. */
  readonly runnerRoute?: ResolvedRunnerRoute;
}

export interface ResolveSubagentOptions {
  readonly role?: string;
  readonly customConfig?: CodeLoopConfig;
  readonly promptPath?: string;
  readonly workspaceDir?: string;
}

/**
 * The shared options object for the six system-prompt readers (issue #290).
 *
 * `vocabulary` is the host resolved from the SAME config the whitelist came
 * from; when it is absent the Antigravity asset is returned byte-identically.
 */
export interface SystemPromptOptions {
  readonly promptPath?: string;
  readonly workspaceDir?: string;
  readonly vocabulary?: HostToolVocabulary | null;
}

export interface PlanningTaskPromptParams {
  readonly issueNumber?: number | string | null;
  readonly repo?: string | null;
  readonly issueData?: GitHubIssueData | null;
  readonly userInstructions?: string | null;
  readonly workspaceDir?: string;
  readonly config?: CodeLoopConfig;
  readonly userFeedback?: string | null;
  readonly previousPlanContent?: string | null;
  readonly iterationCount?: number | null;
  readonly planDir?: string | null;
  readonly planPath?: string | null;
  readonly containerRuntime?: 'podman' | 'docker' | null;
  readonly buildDetector?: BuildDetectorPort;
  /** Completed per-source ingest digests (issue #609); absent renders nothing. */
  readonly ingestDigests?: readonly {
    readonly source: string;
    readonly type: string;
    readonly path: string;
    readonly content: string;
  }[] | null;
  /** Persisted INTERVIEW spec reference (issue #610). */
  readonly specPath?: string | null;
  readonly specHash?: string | null;
  readonly specCriteria?: readonly string[] | null;
  /** Per-task clean-room input restriction policy (issue #614). */
  readonly cleanRoom?: CleanRoomPolicy | null;
}

/** Parameters for an isolated per-source ingest operator (issue #609). */
export interface IngestTaskPromptParams {
  readonly sourceName: string;
  readonly sourceType: 'mcp' | 'cli';
  readonly instruction: string;
  readonly server?: string;
  readonly resources?: readonly string[];
  readonly output?: string;
  readonly issueNumber?: number | string | null;
  readonly repo?: string | null;
  readonly title?: string | null;
  readonly digestPathPreview?: string;
}

export interface ImplementationTaskPromptParams {
  readonly planContent?: string | null;
  readonly planPath?: string | null;
  /**
   * The plan's smoke protocol, FROZEN at dispatch (issue #388, was #386).
   *
   * When absent, `buildImplementationTaskPrompt` parses `planContent`; when the
   * plan is not supplied either, the section renders the explicit prohibition.
   * Backward compatible: every existing call site compiles unchanged.
   */
  readonly smokeProtocol?: SmokeProtocol;
  readonly issueNumber?: number | string | null;
  readonly issueTitle?: string | null;
  readonly issueBody?: string | null;
  readonly repo?: string | null;
  readonly userInstructions?: string | null;
  readonly workspaceDir?: string;
  readonly config?: CodeLoopConfig;
  readonly failureDiagnostics?: string | DiagnosticSnippet | null;
  readonly selfCorrectionPayload?: string | null;
  readonly critiqueFailureSnippet?: string | null;
  readonly prReviewComments?: readonly string[] | string | null;
  /** Per-task clean-room input restriction policy (issue #614). */
  readonly cleanRoom?: CleanRoomPolicy | null;
}

export interface GateTaskPromptParams {
  readonly commands?: readonly string[];
  readonly issueNumber?: number | string | null;
  readonly userInstructions?: string | null;
  readonly workspaceDir?: string;
  readonly config?: CodeLoopConfig;
  readonly planContent?: string | null;
  readonly planPath?: string | null;
  /** The cwd every gate command must run from (issue #298). */
  readonly cwd?: string;
  /** The resolver's provenance for the command list (issue #298). */
  readonly commandSource?: GateCommandSource;
  readonly commandSourceDetail?: string;
  readonly appendedCommands?: readonly string[];
  readonly requiredLint?: boolean;
  /** The composed workflow-lint step, when the change touches workflows (#369). */
  readonly composition?: GateCommandComposition;
  /** The smoke checks FROZEN at dispatch (issue #298). */
  readonly smokeProtocol?: SmokeProtocol;
  readonly planIntegrity?: PlanIntegrityVerdict;
  /** Optional additive Ether sandbox hook guidance (issue #608). */
  readonly sandboxHookGuidance?: string | null;
  /** Per-task clean-room input restriction policy (issue #614). */
  readonly cleanRoom?: CleanRoomPolicy | null;
}

export interface ReviewerTaskPromptParams {
  readonly issueNumber?: number | string | null;
  readonly issueTitle?: string | null;
  readonly issueBody?: string | null;
  readonly repo?: string | null;
  readonly baseBranch?: string | null;
  readonly acceptanceCriteria?: readonly string[];
  readonly standardsContent?: string | null;
  readonly workingDiff?: string | null;
  readonly critiqueReport?: string | null;
  /**
   * Untracked implementation-evidence paths measured by the SAME probe the
   * IMPLEMENT boundary uses (issue #356). `git diff <base>` cannot see them, so
   * the reviewer is handed them explicitly. `undefined`/`null`/`[]` render
   * NOTHING: a tracked-only change keeps the pre-#356 prompt byte-for-byte.
   */
  readonly untrackedFiles?: readonly string[] | null;
  /**
   * Where the reviewer writes its Tier 1 evidence (issue #397). When absent the
   * prompt is byte-identical to the pre-#397 wording — no path, no push.
   */
  readonly critiqueReportPath?: string | null;
  /**
   * An authoritative critique binary path (issue #314).
   *
   * `run-review` resolves it asynchronously and passes it here; when present it
   * wins over the port. `undefined` means "resolve through the critique port,
   * else render the discovery instruction".
   */
  readonly critiquePath?: string | null;
  /**
   * The worktree the review certifies (issue #445). The Tier 1 command runs
   * here with `--commit <base>`; absent falls back to `workspaceDir`, then
   * `process.cwd()`.
   */
  readonly reviewCwd?: string;
  readonly userInstructions?: string | null;
  readonly workspaceDir?: string;
  readonly config?: CodeLoopConfig;
  /**
   * Deviations filed by the implementer (issue #432). Rendered so the verdict
   * is made with them in view; absent/empty keeps the pre-#432 prompt.
   */
  readonly planDeviations?: readonly RecordedPlanDeviation[] | null;
  /** The plan's `- **Out of Scope:**` declarations (issue #432, AC6). */
  readonly outOfScope?: readonly string[] | null;
  /** Spec criteria projected from spec.md (issue #610). */
  readonly specCriteria?: readonly { readonly label: string; readonly text: string }[] | null;
  /** Resolved spec.md path (issue #610). */
  readonly specPath?: string | null;
  /** Recorded spec.md sha256 (issue #610). */
  readonly specHash?: string | null;
  /** Per-task clean-room input restriction policy (issue #614). */
  readonly cleanRoom?: CleanRoomPolicy | null;
}

export interface TriageTaskPromptParams {
  readonly issueNumber?: number | string | null;
  readonly workspaceDir?: string;
  readonly config?: CodeLoopConfig;
  readonly triagePayload?: string | null;
  readonly mode?: string;
  readonly requireApproval?: string;
  readonly hasOperatorNoteEvidence?: boolean;
}
