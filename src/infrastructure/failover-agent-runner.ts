/**
 * codeloop - FailoverAgentRunner Infrastructure Adapter (Decorator)
 *
 * Wraps a primary AgentRunnerPort and, on `QuotaExhaustedError` only, re-invokes
 * a configured fallback runner exactly once. Pure quota-awareness: any other
 * failure propagates untouched so genuine errors are never masked (issue #218 AC4).
 *
 * Constructible with zero arguments (architecture fitness test) — such an instance
 * is inert and resolves immediately.
 */

import {
  CB_ACTION_FAILOVER,
  CB_BREAKER_TOKEN_BUDGET,
  FAILOVER_TRIGGER_QUOTA,
  FAILOVER_TRIGGER_TOKEN_BUDGET,
  QuotaExhaustedError,
  isTokenBudgetExceeded
} from '../domain';
import { AgentRunUsageReport, AgentRunnerPort, RunnerSubagentPayload } from '../ports';

/** Emitted immediately before each fallback/handoff decision. */
export interface FailoverEvent {
  /** Breaker that classified the failure. */
  readonly breaker: string;
  /** Action taken by the decorator. */
  readonly action: string;
  readonly from: string;
  readonly to: string;
  readonly retryAfterSeconds: number | null;
  readonly provider: string | null;
  /** 1-based attempt that failed on the primary. */
  readonly attempt: number;
  /** Multi-hop chains include the trigger; legacy single-fallback events omit it. */
  readonly trigger?: typeof FAILOVER_TRIGGER_QUOTA | typeof FAILOVER_TRIGGER_TOKEN_BUDGET;
  /** Model of the failing hop, when known (multi-hop events only). */
  readonly model?: string | null;
}

export interface FailoverChainHop {
  readonly name: string;
  readonly runner: AgentRunnerPort;
  readonly model?: string | null;
}

export interface FailoverAgentRunnerOptions {
  /** Primary runner. Omitted ⇒ inert adapter (no-arg construction). */
  readonly primary?: AgentRunnerPort;
  /** Fallback runner. Omitted ⇒ quota errors propagate unchanged. */
  readonly fallback?: AgentRunnerPort;
  /** Ordered hops AFTER the primary; presence enables the multi-hop chain path. */
  readonly fallbacks?: readonly FailoverChainHop[];
  readonly primaryName?: string;
  readonly fallbackName?: string;
  readonly primaryModel?: string | null;
  readonly budget?: {
    readonly threshold: number;
    readonly cumulativeTokens: () => number;
  };
  readonly onFailover?: (event: FailoverEvent) => void;
}

export class FailoverAgentRunner implements AgentRunnerPort {
  private readonly primary?: AgentRunnerPort;
  private readonly fallback?: AgentRunnerPort;
  private readonly fallbacks?: readonly FailoverChainHop[];
  private readonly primaryName: string;
  private readonly fallbackName: string;
  private readonly primaryModel?: string | null;
  private readonly budget?: {
    readonly threshold: number;
    readonly cumulativeTokens: () => number;
  };
  private readonly onFailover?: (event: FailoverEvent) => void;

  constructor(options: FailoverAgentRunnerOptions = {}) {
    this.primary = options.primary;
    this.fallback = options.fallback;
    this.fallbacks = options.fallbacks;
    this.primaryName = options.primaryName ?? 'primary';
    this.fallbackName = options.fallbackName ?? 'fallback';
    this.primaryModel = options.primaryModel;
    this.budget = options.budget;
    this.onFailover = options.onFailover;
  }

  public async invokeSubagent(
    payload: RunnerSubagentPayload
  ): Promise<AgentRunUsageReport | void | undefined> {
    // No-arg construction (architecture fitness test) yields an inert adapter.
    if (!this.primary) {
      return;
    }

    if (this.fallbacks === undefined && this.fallback !== undefined) {
      return this.invokeLegacy(payload);
    }
    return this.invokeChain(payload);
  }

  private async invokeLegacy(
    payload: RunnerSubagentPayload
  ): Promise<AgentRunUsageReport | void | undefined> {
    const primary = this.primary;
    const fallback = this.fallback;
    if (!primary || !fallback) {
      return;
    }

    try {
      const usage = await primary.invokeSubagent(payload);
      return usage;
    } catch (err: unknown) {
      // Non-quota failures are genuine: fail fast, never mask them.
      if (!(err instanceof QuotaExhaustedError)) {
        throw err;
      }

      const event: FailoverEvent = {
        breaker: err.breaker,
        action: CB_ACTION_FAILOVER,
        from: this.primaryName,
        to: this.fallbackName,
        retryAfterSeconds: err.retryAfterSeconds,
        provider: err.provider,
        attempt: err.attempt
      };
      this.onFailover?.(event);

      try {
        // Exactly ONE failover attempt. Never recurse, never loop.
        const usage = await fallback.invokeSubagent(payload);
        return usage;
      } catch (fallbackErr: unknown) {
        // The quota diagnostic must survive the failed failover: re-wrap using the
        // fallback's signal (newer provider/reset metadata) while annotating both
        // attempts. A non-quota fallback error is reported as the failover detail
        // so the original, more actionable, quota signal stays the headline.
        const fallbackQuota = fallbackErr instanceof QuotaExhaustedError ? fallbackErr : null;
        throw new QuotaExhaustedError({
          signal: fallbackQuota ? fallbackQuota.signal : err.signal,
          subject: fallbackQuota ? fallbackQuota.subject : err.subject,
          runner: fallbackQuota ? fallbackQuota.runner : err.runner,
          model: fallbackQuota ? fallbackQuota.model : err.model,
          stage: fallbackQuota ? fallbackQuota.stage : err.stage,
          attempt: err.attempt + 1,
          fallbackRunner: this.fallbackName,
          failoverAttempted: true,
          failoverError: fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr),
          now: fallbackQuota ? fallbackQuota.detectedAt : err.detectedAt
        });
      }
    }
  }

  private async invokeChain(
    payload: RunnerSubagentPayload
  ): Promise<AgentRunUsageReport | void | undefined> {
    const primary = this.primary;
    if (!primary) {
      return;
    }
    const hops: readonly FailoverChainHop[] = [
      { name: this.primaryName, runner: primary, model: this.primaryModel ?? null },
      ...(this.fallbacks ?? [])
    ];
    let lastQuotaError: QuotaExhaustedError | null = null;
    let budgetHandoffApplied = false;

    for (let i = 0; i < hops.length; i += 1) {
      const hop = hops[i];

      if (
        !budgetHandoffApplied &&
        i < hops.length - 1 &&
        this.budget &&
        isTokenBudgetExceeded(this.budget.cumulativeTokens(), this.budget.threshold)
      ) {
        budgetHandoffApplied = true;
        this.onFailover?.({
          breaker: CB_BREAKER_TOKEN_BUDGET,
          action: CB_ACTION_FAILOVER,
          from: hop.name,
          to: hops[i + 1].name,
          retryAfterSeconds: null,
          provider: null,
          attempt: i + 1,
          trigger: FAILOVER_TRIGGER_TOKEN_BUDGET,
          model: null
        });
        continue;
      }

      try {
        // Every hop receives the SAME payload reference (never clone or mutate).
        return await hop.runner.invokeSubagent(payload);
      } catch (err: unknown) {
        if (!(err instanceof QuotaExhaustedError)) {
          if (i > 0 && lastQuotaError !== null) {
            const previousQuota = lastQuotaError;
            throw new QuotaExhaustedError({
              signal: previousQuota.signal,
              subject: previousQuota.subject,
              runner: previousQuota.runner,
              model: previousQuota.model,
              stage: previousQuota.stage,
              attempt: i + 1,
              fallbackRunner: hop.name,
              failoverAttempted: true,
              failoverError: err instanceof Error ? err.message : String(err),
              now: previousQuota.detectedAt
            });
          }
          throw err;
        }

        lastQuotaError = err;
        if (i < hops.length - 1) {
          this.onFailover?.({
            breaker: err.breaker,
            action: CB_ACTION_FAILOVER,
            from: hop.name,
            to: hops[i + 1].name,
            retryAfterSeconds: err.retryAfterSeconds,
            provider: err.provider,
            attempt: i + 1,
            trigger: FAILOVER_TRIGGER_QUOTA,
            model: hop.model ?? err.model ?? null
          });
          continue;
        }

        if (hops.length === 1) {
          throw err;
        }
        throw new QuotaExhaustedError({
          signal: err.signal,
          subject: err.subject,
          runner: err.runner,
          model: err.model,
          stage: err.stage,
          attempt: i + 1,
          fallbackRunner: hop.name,
          failoverAttempted: true,
          failoverError: err.message,
          now: err.detectedAt
        });
      }
    }
  }
}
