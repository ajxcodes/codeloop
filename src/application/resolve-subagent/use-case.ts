import { SystemPromptOptions, ResolveSubagentOptions, SubagentDescriptor, PlanningTaskPromptParams, ImplementationTaskPromptParams, GateTaskPromptParams, ReviewerTaskPromptParams, TriageTaskPromptParams, IngestTaskPromptParams } from './types';
import { DISCOVERY_SUBAGENT_DEF, IMPLEMENTER_SUBAGENT_DEF, GATE_SUBAGENT_DEF, REVIEWER_SUBAGENT_DEF, TRIAGE_SUBAGENT_DEF, PLANNER_SUBAGENT_DEF } from './definitions';
import { ConfigRepository, GitHubGateway, PromptRepository, CritiquePort, BuildDetectorPort } from '../../ports';
import { ManageCritiqueUseCase } from '../manage-critique';
import { SubagentRole, ROLE_PLANNER, ROLE_DISCOVERY, ROLE_INGESTER, ToolWhitelist, translateToolNames, formatWriteCapabilitySummary, ROLE_IMPLEMENTER, ROLE_GATE, ROLE_REVIEWER, ROLE_TRIAGE, TRIAGE_TOOLS, parseIngestRole, resolveEffectiveMcpInPlanner, resolveRunnerRoute as resolveConfiguredRunnerRoute } from '../../domain';
import { vocabularyFor } from './deps';
import { buildPlannerSystemPrompt } from './system-prompts';
import { buildDiscoverySystemPrompt } from './system-prompts';
import { buildImplementerSystemPrompt } from './system-prompts';
import { buildGateSystemPrompt } from './system-prompts';
import { buildReviewerSystemPrompt } from './system-prompts';
import { buildTriageSystemPrompt } from './system-prompts';
import { buildIngestSystemPrompt } from './system-prompts';
import { buildDiscoveryTaskPrompt } from './prompts/discovery';
import { buildPlanningTaskPrompt } from './prompts/planner';
import { buildImplementationTaskPrompt } from './prompts/implementer';
import { buildGateTaskPrompt } from './prompts/gate';
import { buildReviewerTaskPrompt } from './prompts/reviewer';
import { buildTriageTaskPrompt } from './prompts/triage';
import { buildIngestOperatorPrompt } from './prompts/ingest';

export class ResolveSubagentUseCase {
  readonly configRepo: ConfigRepository;
  readonly githubGateway?: GitHubGateway;
  readonly promptRepo?: PromptRepository;
  readonly critiquePort?: CritiquePort;
  readonly manageCritiqueUseCase?: ManageCritiqueUseCase;
  readonly buildDetector?: BuildDetectorPort;

  constructor(
    configRepo: ConfigRepository,
    githubGateway?: GitHubGateway,
    promptRepo?: PromptRepository,
    critiquePortOrManageCritique?: CritiquePort | ManageCritiqueUseCase,
    buildDetector?: BuildDetectorPort
  ) {
    this.configRepo = configRepo;
    this.githubGateway = githubGateway;
    this.promptRepo = promptRepo;
    this.buildDetector = buildDetector;
    if (
      critiquePortOrManageCritique instanceof ManageCritiqueUseCase ||
      (critiquePortOrManageCritique &&
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        typeof (critiquePortOrManageCritique as any).getStatus === 'function' &&
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        typeof (critiquePortOrManageCritique as any).resolveCritiquePath === 'function')
    ) {
      this.manageCritiqueUseCase = critiquePortOrManageCritique as ManageCritiqueUseCase;
    } else if (critiquePortOrManageCritique) {
      this.critiquePort = critiquePortOrManageCritique as CritiquePort;
    }
  }

  public getPlannerSystemPrompt(options: SystemPromptOptions = {}): string {
    return buildPlannerSystemPrompt(this, options);
  }

  public getDiscoverySystemPrompt(options: SystemPromptOptions = {}): string {
    return buildDiscoverySystemPrompt(this, options);
  }

  public getImplementerSystemPrompt(options: SystemPromptOptions = {}): string {
    return buildImplementerSystemPrompt(this, options);
  }

  public getGateSystemPrompt(options: SystemPromptOptions = {}): string {
    return buildGateSystemPrompt(this, options);
  }

  public getReviewerSystemPrompt(options: SystemPromptOptions = {}): string {
    return buildReviewerSystemPrompt(this, options);
  }

  public getTriageSystemPrompt(options: SystemPromptOptions = {}): string {
    return buildTriageSystemPrompt(this, options);
  }

  public getIngestSystemPrompt(options: SystemPromptOptions = {}): string {
    return buildIngestSystemPrompt(this, options);
  }

  public execute(options: ResolveSubagentOptions = {}): SubagentDescriptor {
    const ingestRole = parseIngestRole(options.role || '');
    if (ingestRole) {
      const config = options.customConfig || this.configRepo.loadConfig({ cwd: options.workspaceDir });
      const resolved = this.configRepo.resolveModel(ROLE_INGESTER, config);
      const vocabulary = vocabularyFor(config);
      const route =
        typeof this.configRepo.resolveRunnerRoute === 'function'
          ? this.configRepo.resolveRunnerRoute(ROLE_INGESTER, config)
          : resolveConfiguredRunnerRoute(ROLE_INGESTER, {
              routing: config.routing,
              runner: config.runner,
              opencode: config.opencode,
              models: config.models,
              roleModel: resolved.apiModel
            });
      const routeField = route ? { runnerRoute: route } : {};
      const whitelist = ToolWhitelist.readOnly();
      const roleName = options.role || `ingest:${ingestRole.type}:${ingestRole.name}`;
      return {
        name: roleName,
        role: ingestRole.type === 'mcp' ? 'Ingest Operator (MCP)' : 'Ingest Operator (CLI)',
        description:
          ingestRole.type === 'mcp'
            ? `Read-only MCP ingest operator scoped to source '${ingestRole.name}'`
            : `Read-only CLI ingest distiller scoped to source '${ingestRole.name}'`,
        model: resolved.tier,
        apiModel: resolved.apiModel,
        tools: translateToolNames(whitelist.toArray(), vocabulary),
        writeCapabilitySummary: formatWriteCapabilitySummary(vocabulary),
        capabilities: {
          enable_write_tools: false,
          enable_subagent_tools: false,
          enable_mcp_tools: ingestRole.type === 'mcp'
        },
        system_prompt: this.getIngestSystemPrompt({
          promptPath: options.promptPath,
          workspaceDir: options.workspaceDir,
          vocabulary
        }),
        ...routeField
      };
    }

    const roleVo = SubagentRole.from(options.role || ROLE_PLANNER);
    const config = options.customConfig || this.configRepo.loadConfig({ cwd: options.workspaceDir });
    const resolved = this.configRepo.resolveModel(roleVo.value, config);
    // Resolved ONCE per descriptor (issue #290, invariant I4): the whitelist and
    // the system prompt below both derive from this single vocabulary.
    const vocabulary = vocabularyFor(config);
    const route =
      typeof this.configRepo.resolveRunnerRoute === 'function'
        ? this.configRepo.resolveRunnerRoute(roleVo.value, config)
        : resolveConfiguredRunnerRoute(roleVo.value, {
            routing: config.routing,
            runner: config.runner,
            opencode: config.opencode,
            models: config.models,
            roleModel: resolved.apiModel
          });
    const routeField = route ? { runnerRoute: route } : {};

    if (roleVo.value === ROLE_DISCOVERY) {
      const whitelist = ToolWhitelist.planner();
      return {
        name: roleVo.value,
        role: DISCOVERY_SUBAGENT_DEF.role,
        description: DISCOVERY_SUBAGENT_DEF.description,
        model: resolved.tier,
        apiModel: resolved.apiModel,
        tools: translateToolNames(whitelist.toArray(), vocabulary),
        writeCapabilitySummary: formatWriteCapabilitySummary(vocabulary),
        capabilities: {
          enable_write_tools: true,
          enable_subagent_tools: false,
          enable_mcp_tools: resolveEffectiveMcpInPlanner(config)
        },
        system_prompt: this.getDiscoverySystemPrompt({
          promptPath: options.promptPath,
          workspaceDir: options.workspaceDir,
          vocabulary
        }),
        ...routeField
      };
    }

    if (roleVo.value === ROLE_IMPLEMENTER) {
      const whitelist = ToolWhitelist.implementation();
      return {
        name: roleVo.value,
        role: IMPLEMENTER_SUBAGENT_DEF.role,
        description: IMPLEMENTER_SUBAGENT_DEF.description,
        model: resolved.tier,
        apiModel: resolved.apiModel,
        tools: translateToolNames(whitelist.toArray(), vocabulary),
        writeCapabilitySummary: formatWriteCapabilitySummary(vocabulary),
        capabilities: {
          enable_write_tools: true,
          enable_subagent_tools: false,
          enable_mcp_tools: false
        },
        system_prompt: this.getImplementerSystemPrompt({
          promptPath: options.promptPath,
          workspaceDir: options.workspaceDir,
          vocabulary
        }),
        ...routeField
      };
    }

    if (roleVo.value === ROLE_GATE) {
      const whitelist = ToolWhitelist.gate();
      return {
        name: roleVo.value,
        role: GATE_SUBAGENT_DEF.role,
        description: GATE_SUBAGENT_DEF.description,
        model: resolved.tier,
        apiModel: resolved.apiModel,
        tools: translateToolNames(whitelist.toArray(), vocabulary),
        writeCapabilitySummary: formatWriteCapabilitySummary(vocabulary),
        capabilities: {
          enable_write_tools: false,
          enable_subagent_tools: false,
          enable_mcp_tools: false
        },
        system_prompt: this.getGateSystemPrompt({
          promptPath: options.promptPath,
          workspaceDir: options.workspaceDir,
          vocabulary
        }),
        ...routeField
      };
    }

    if (roleVo.value === ROLE_REVIEWER) {
      const whitelist = ToolWhitelist.reviewer();
      return {
        name: roleVo.value,
        role: REVIEWER_SUBAGENT_DEF.role,
        description: REVIEWER_SUBAGENT_DEF.description,
        model: resolved.tier,
        apiModel: resolved.apiModel,
        tools: translateToolNames(whitelist.toArray(), vocabulary),
        writeCapabilitySummary: formatWriteCapabilitySummary(vocabulary),
        capabilities: {
          enable_write_tools: false,
          enable_subagent_tools: false,
          enable_mcp_tools: false
        },
        system_prompt: this.getReviewerSystemPrompt({
          promptPath: options.promptPath,
          workspaceDir: options.workspaceDir,
          vocabulary
        }),
        ...routeField
      };
    }

    if (roleVo.value === ROLE_TRIAGE) {
      return {
        name: roleVo.value,
        role: TRIAGE_SUBAGENT_DEF.role,
        description: TRIAGE_SUBAGENT_DEF.description,
        model: resolved.tier,
        apiModel: resolved.apiModel,
        tools: translateToolNames(TRIAGE_TOOLS, vocabulary),
        writeCapabilitySummary: formatWriteCapabilitySummary(vocabulary),
        capabilities: {
          enable_write_tools: false,
          enable_subagent_tools: false,
          enable_mcp_tools: false
        },
        system_prompt: this.getTriageSystemPrompt({
          promptPath: options.promptPath,
          workspaceDir: options.workspaceDir,
          vocabulary
        }),
        ...routeField
      };
    }

    const enableMcp = resolveEffectiveMcpInPlanner(config);

    const whitelist = ToolWhitelist.planner();

    return {
      name: roleVo.value,
      role: PLANNER_SUBAGENT_DEF.role,
      description: PLANNER_SUBAGENT_DEF.description,
      model: resolved.tier,
      apiModel: resolved.apiModel,
      tools: translateToolNames(whitelist.toArray(), vocabulary),
      writeCapabilitySummary: formatWriteCapabilitySummary(vocabulary),
      capabilities: {
        enable_write_tools: true,
        enable_subagent_tools: false,
        enable_mcp_tools: enableMcp
      },
      system_prompt: this.getPlannerSystemPrompt({
        promptPath: options.promptPath,
        workspaceDir: options.workspaceDir,
        vocabulary
      }),
      ...routeField
    };
  }

  public buildDiscoveryTaskPrompt(params: PlanningTaskPromptParams = {}): string {
    return buildDiscoveryTaskPrompt(this, params);
  }

  public buildPlanningTaskPrompt(params: PlanningTaskPromptParams = {}): string {
    return buildPlanningTaskPrompt(this, params);
  }

  public buildImplementationTaskPrompt(params: ImplementationTaskPromptParams): string {
    return buildImplementationTaskPrompt(this, params);
  }

  public buildGateTaskPrompt(params: GateTaskPromptParams = {}): string {
    return buildGateTaskPrompt(this, params);
  }

  public buildReviewerTaskPrompt(params: ReviewerTaskPromptParams = {}): string {
    return buildReviewerTaskPrompt(this, params);
  }

  public buildTriageTaskPrompt(params: TriageTaskPromptParams = {}): string {
    return buildTriageTaskPrompt(this, params);
  }

  public buildIngestTaskPrompt(params: IngestTaskPromptParams): string {
    return buildIngestOperatorPrompt(this, params);
  }
}
