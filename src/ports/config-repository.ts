/**
 * codeloop - ConfigRepository Port Interface
 *
 * Inversion of control contract for multi-source hierarchical configuration loading.
 */

import {
  IngestConfig,
  IngestSourceConfig,
  ModelTierName,
  ResolvedRunnerRoute,
  RunnerRoutingConfig,
  RunnerType,
  SubagentRoleName
} from '../domain';

export type { IngestConfig, IngestSourceConfig, RunnerType };

export interface ModelRoutingConfig {
  readonly planner: string;
  readonly implementer: string;
  readonly gate: string;
  readonly reviewer: string;
  readonly [role: string]: string;
}

export interface ActConfig {
  readonly enabled?: boolean;
  readonly workflow?: string;
  readonly job?: string;
}

export interface PipelineOptionsConfig {
  readonly commitAfter: boolean;
  readonly gateTimeoutSeconds: number;
  readonly autoApproveInYolo: boolean;
  readonly enableMcpInPlanner: boolean;
  readonly gateCommands?: readonly string[] | readonly unknown[];
  readonly containerGates?: boolean;
  readonly act?: ActConfig;
  readonly [option: string]: unknown;
}


export interface IssueMigrationConfig {
  readonly mode?: 'per_task' | 'milestone_only' | string;
  readonly trackerRepo?: string;
  readonly hookCommand?: string;
}

export interface CircuitBreakersConfig {
  readonly maxTurnsPerSubagent?: number;
  readonly maxGateRetries?: number;
  readonly maxConcurrentSubagents?: number;
  readonly maxWallClockDurationSeconds?: number;
  readonly tokenBudgetThreshold?: number;
  readonly leaseTtlSeconds?: number;
  readonly maxLeaseAbandons?: number;
  readonly actionOnTrip?: 'pause_for_human' | 'abort' | 'warn' | string;
}

export interface VersioningConfig {
  readonly strategy?: 'package_json' | 'git_tag_only' | 'none' | string;
  readonly file?: string;
  readonly autoCreate?: boolean;
  readonly initialVersion?: string;
}

export interface OpenCodeConfig {
  readonly model?: string;
  readonly [key: string]: unknown;
}

export interface GitConfig {
  readonly remote?: string;
  readonly baseBranch?: string;
  // Branch prefixes (`phase/`, `feature/`, `task/`, `fix/`) are domain
  // constants, not configuration (#333 AC5): see `src/domain/defaults.ts`.
  readonly forge?: 'github' | 'gitlab' | 'gitea' | 'generic' | string;
}

export interface VerificationCommandConfig {
  readonly id: string;
  readonly label: string;
  readonly command: string;
  readonly timeoutSeconds?: number;
}

export interface SmokeSuiteConfig {
  readonly setup?: string;
  readonly teardown?: string;
  readonly timeoutSeconds?: number;
  readonly steps: readonly VerificationCommandConfig[];
}

export interface VerificationSubprojectConfig {
  readonly path: string;
  readonly ecosystems: readonly string[];
}

export interface VerificationMarkersConfig {
  readonly dockerCompose: boolean;
  readonly migrationTool: string | null;
  readonly e2eTool: string | null;
}

export interface VerificationConfig {
  /** May be a composite label such as 'node+dotnet' (#334). */
  readonly ecosystem?: string;
  readonly monorepo?: boolean;
  readonly markers?: VerificationMarkersConfig;
  readonly subprojects?: readonly VerificationSubprojectConfig[];
  readonly fastCheck?: readonly (string | VerificationCommandConfig)[];
  readonly smoke?: SmokeSuiteConfig;
  readonly gates?: readonly (string | VerificationCommandConfig)[];
}

export interface WorkspacePackageConfig {
  readonly name: string;
  readonly path: string;
  readonly collectorBranch?: string;
  readonly verification?: VerificationConfig;
}

export interface WorkspaceConfig {
  readonly defaultPackage: string;
  readonly packages: readonly WorkspacePackageConfig[];
}

export interface TriageConfig {
  readonly requireApproval?: 'always' | 'operator-notes-only' | 'never' | string;
}

export interface CiConfig {
  readonly requiredOnly?: boolean;
  readonly intervalSeconds?: number;
  readonly graceSeconds?: number;
  readonly timeoutSeconds?: number;
}

export interface EtherSandboxConfig {
  readonly enabled?: boolean;
  readonly required?: boolean;
  readonly etherBinary?: string;
  readonly minVersion?: string;
  readonly gateHook?: boolean;
  readonly teardown?: boolean;
  readonly cloudSignals?: boolean;
}

export interface SandboxConfig {
  readonly ether?: EtherSandboxConfig;
}

/** Optional visual-parity quality gate configuration (issue #613). */
export interface VisualParityConfig {
  readonly enabled?: boolean;
  readonly threshold?: number;
  readonly baselineDir?: string;
  readonly captureCommand?: string;
  readonly captureTimeoutSeconds?: number;
}

/** Raw `phase.execution` surface (issue #612). */
export interface PhaseExecutionConfig {
  readonly mode?: string;
  readonly maxConcurrentIssues?: number;
  readonly maxConcurrentSubagents?: number;
  readonly tokenBudget?: number | null;
  readonly onBudgetExhausted?: string;
  readonly leaseTtlSeconds?: number;
  readonly heartbeatSeconds?: number;
  readonly eventsFile?: string;
  readonly checkpointRoot?: string;
  readonly waves?: readonly (readonly number[])[];
  readonly serialGroups?: readonly (readonly number[])[];
}

export interface PhaseConfig {
  readonly execution?: PhaseExecutionConfig;
}

export interface CodeLoopConfig {
  readonly runner?: RunnerType;
  readonly opencode?: OpenCodeConfig;
  readonly models: ModelRoutingConfig;
  readonly options: PipelineOptionsConfig;
  readonly circuitBreakers?: CircuitBreakersConfig;
  readonly migration?: IssueMigrationConfig;
  readonly versioning?: VersioningConfig;
  readonly git?: GitConfig;
  readonly verification?: VerificationConfig;
  readonly triage?: TriageConfig;
  readonly ci?: CiConfig;
  readonly routing?: RunnerRoutingConfig;
  readonly sandbox?: SandboxConfig;
  readonly visualParity?: VisualParityConfig;
  readonly ingest?: IngestConfig;
  readonly workspace?: WorkspaceConfig;
  /** Normalized `phase.execution` configuration (issue #612). */
  readonly phase?: PhaseConfig;
}

export interface ConfigLoadOptions {
  readonly customPath?: string | null;
  readonly cwd?: string;
  readonly model?: string;
}

export interface ConfigRepository {
  /**
   * Loads hierarchical configuration.
   */
  loadConfig(options?: ConfigLoadOptions): CodeLoopConfig;

  /**
   * Resolves model tier and API model for a specific role.
   */
  resolveModel(
    role: SubagentRoleName | string,
    config: CodeLoopConfig
  ): {
    configured: string;
    tier: ModelTierName;
    apiModel: string;
  };

  /**
   * Maps an arbitrary model name or tier string to canonical ModelTierName.
   */
  mapModelToTier(inputModel: string): ModelTierName;

  /**
   * Resolves the configured runner chain for a role, if routing is configured.
   */
  resolveRunnerRoute?(role: string, config: CodeLoopConfig): ResolvedRunnerRoute | null;

  /**
   * Returns the active workspace package for a package-scoped config repository,
   * or null when the repository is not workspace-scoped.
   */
  getActiveWorkspacePackage?(): WorkspacePackageConfig | null;
}
