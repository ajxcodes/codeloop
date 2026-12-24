/**
 * codeloop - RunnerFactory Infrastructure Factory
 *
 * Resolves the appropriate AgentRunnerPort implementation based on
 * explicit configuration, environment variables, or runtime environment discovery.
 */

import * as child_process from 'child_process';
import {
  AppendLedgerEventInput,
  DEFAULT_OPENCODE_MODEL,
  FAILOVER_TRIGGER_QUOTA,
  LEDGER_ACTOR_RUNNER_FAILOVER,
  LEDGER_EVENT_FAILOVER,
  LEDGER_STAGE_UNKNOWN,
  RUNNER_ANTIGRAVITY,
  RUNNER_AUTO,
  RUNNER_OPENCODE,
  RunnerHop,
  resolveEffectiveRoutingRole,
  resolveRunnerRoute
} from '../domain';
import { AgentRunnerPort, CodeLoopConfig, CommandExecutorPort } from '../ports';
import { AntigravityAgentRunner } from './antigravity-agent-runner';
import { FailoverAgentRunner, FailoverEvent } from './failover-agent-runner';
import { FileConfigRepository } from './file-config-repository';
import { OpenCodeAgentRunner } from './opencode-agent-runner';
import { ProcessCommandExecutor } from './process-command-executor';

export interface RunnerEventSink {
  appendEvent?(input: AppendLedgerEventInput): unknown;
}

export interface RunnerFactoryOptions {
  readonly config?: CodeLoopConfig;
  readonly commandExecutor?: CommandExecutorPort;
  readonly env?: NodeJS.ProcessEnv;
  /**
   * Optional fallback runner (issue #218 AC4). When supplied, the OpenCode runner is
   * wrapped in a {@link FailoverAgentRunner} that retries quota exhaustion once on
   * this runner. Omitted ⇒ the resolved runner is returned unwrapped.
   */
  readonly failoverRunner?: AgentRunnerPort;
  /** Role whose configured routing chain should be built (issue #605). */
  readonly role?: string;
  /** Audit sink receiving FAILOVER events for config-driven chains. */
  readonly eventSink?: RunnerEventSink;
  /** Envelope stage recorded on emitted ledger events. */
  readonly stage?: string;
  /** Dynamic cumulative token probe used for budget-driven failover. */
  readonly cumulativeTokens?: () => number;
  /** Resolves a role's API model for localFirst paid hops (defaults to FileConfigRepository). */
  readonly resolveRoleModel?: (role: string, config: CodeLoopConfig) => string;
}

export class RunnerFactory {
  public static createRunner(options: RunnerFactoryOptions = {}): AgentRunnerPort {
    const env = options.env || process.env;
    const config = options.config;
    const commandExecutor = options.commandExecutor || new ProcessCommandExecutor();

    if (options.role && config?.routing) {
      const effectiveRole = resolveEffectiveRoutingRole(options.role);
      const route = resolveRunnerRoute(options.role, {
        routing: config.routing,
        runner: config.runner,
        opencode: config.opencode,
        models: config.models,
        roleModel: this.resolveRoleModel(effectiveRole, config, options)
      });
      if (route && route.hops.length > 0) {
        return this.buildConfiguredRunner(route.hops, options, commandExecutor, config);
      }
    }

    // 1. Check explicit override from environment
    let selectedRunner = env.CODELOOP_RUNNER;

    // 2. Fall back to config runner
    if (!selectedRunner && config?.runner) {
      selectedRunner = config.runner;
    }

    // 3. Normalize runner choice
    if (selectedRunner) {
      selectedRunner = selectedRunner.toLowerCase().trim();
    }

    // If explicit opencode
    if (selectedRunner === RUNNER_OPENCODE) {
      const model = env.OPENCODE_MODEL || config?.opencode?.model || DEFAULT_OPENCODE_MODEL;
      return this.withFailover(
        new OpenCodeAgentRunner({
          commandExecutor,
          defaultModel: model
        }),
        options
      );
    }

    // If explicit antigravity
    if (selectedRunner === RUNNER_ANTIGRAVITY) {
      return new AntigravityAgentRunner();
    }

    // 4. Auto detection
    if (selectedRunner === RUNNER_AUTO || !selectedRunner) {
      if (this.detectsOpenCodeEnvironment(env)) {
        const model = env.OPENCODE_MODEL || config?.opencode?.model || DEFAULT_OPENCODE_MODEL;
        return this.withFailover(
          new OpenCodeAgentRunner({
            commandExecutor,
            defaultModel: model
          }),
          options
        );
      }
      // Default safely to Antigravity
      return new AntigravityAgentRunner();
    }

    // Fallback default
    return new AntigravityAgentRunner();
  }

  private static resolveRoleModel(
    role: string,
    config: CodeLoopConfig,
    options: RunnerFactoryOptions
  ): string {
    if (options.resolveRoleModel) {
      return options.resolveRoleModel(role, config);
    }
    return new FileConfigRepository().resolveModel(role, config).apiModel;
  }

  private static buildHopRunner(
    hop: RunnerHop,
    commandExecutor: CommandExecutorPort
  ): AgentRunnerPort {
    if (hop.runner === RUNNER_OPENCODE) {
      return new OpenCodeAgentRunner({ commandExecutor, defaultModel: hop.model });
    }
    return new AntigravityAgentRunner();
  }

  private static buildConfiguredRunner(
    hops: readonly RunnerHop[],
    options: RunnerFactoryOptions,
    commandExecutor: CommandExecutorPort,
    config: CodeLoopConfig
  ): AgentRunnerPort {
    const names = hops.map((hop) => `${hop.runner}:${hop.model}`);
    const adapters = hops.map((hop) => this.buildHopRunner(hop, commandExecutor));

    if (adapters.length === 1) {
      return adapters[0];
    }

    const emitFailover = (event: FailoverEvent): void => {
      const sink = options.eventSink;
      if (!sink || typeof sink.appendEvent !== 'function') {
        return;
      }
      try {
        const result = sink.appendEvent({
          type: LEDGER_EVENT_FAILOVER,
          actor: LEDGER_ACTOR_RUNNER_FAILOVER,
          stage: options.stage ?? LEDGER_STAGE_UNKNOWN,
          payload: {
            from: event.from,
            to: event.to,
            attempt: event.attempt,
            trigger: event.trigger ?? FAILOVER_TRIGGER_QUOTA,
            breaker: event.breaker,
            action: event.action,
            retryAfterSeconds: event.retryAfterSeconds,
            provider: event.provider,
            ...(event.model !== undefined ? { model: event.model } : {})
          }
        });
        if (result && typeof (result as Promise<unknown>).catch === 'function') {
          (result as Promise<unknown>).catch(() => {});
        }
      } catch {
        // Best-effort audit: a sink failure never masks a runner result.
      }
    };

    const threshold = config.circuitBreakers?.tokenBudgetThreshold;
    const budget =
      options.cumulativeTokens && typeof threshold === 'number'
        ? { threshold, cumulativeTokens: options.cumulativeTokens }
        : undefined;

    return new FailoverAgentRunner({
      primary: adapters[0],
      fallbacks: adapters.slice(1).map((adapter, index) => ({
        name: names[index + 1],
        runner: adapter,
        model: hops[index + 1].model
      })),
      primaryName: names[0],
      primaryModel: hops[0].model,
      onFailover: emitFailover,
      budget
    });
  }

  /**
   * Wraps a runner in the quota-aware decorator ONLY when a fallback is configured.
   * Unconditional wrapping would break the documented `instanceof` contract of
   * {@link RunnerFactory.createRunner}.
   */
  private static withFailover(
    runner: AgentRunnerPort,
    options: RunnerFactoryOptions
  ): AgentRunnerPort {
    if (!options.failoverRunner) {
      return runner;
    }
    return new FailoverAgentRunner({
      primary: runner,
      fallback: options.failoverRunner,
      primaryName: RUNNER_OPENCODE,
      fallbackName: 'failover'
    });
  }

  private static detectsOpenCodeEnvironment(env: NodeJS.ProcessEnv): boolean {
    // 1. OpenCode environment variables
    if (env.OPENCODE || env.OPENCODE_SESSION || env.OPENCODE_PROJECT) {
      return true;
    }

    // 2. Check if opencode binary exists in PATH
    try {
      const checkCmd = process.platform === 'win32' ? 'where opencode' : 'which opencode';
      child_process.execSync(checkCmd, { stdio: 'ignore', timeout: 1000, env });
      return true;
    } catch {
      return false;
    }
  }
}
