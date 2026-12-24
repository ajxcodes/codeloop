/**
 * codeloop - AgentRunnerPort Interface
 *
 * Inversion of control contract for platform-agnostic subagent dispatch
 * across Google Antigravity, OpenCode, and future agent runtimes.
 */

import type { ModelTierName } from '../domain';

/** Optional structured usage reported by an agent runner (issue #604). */
export interface AgentRunUsageReport {
  readonly provider: string;
  readonly model: string;
  readonly tier?: ModelTierName;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedTokens: number;
  readonly estimatedCostUsd?: number;
}

export interface RunnerSubagentPayload {
  readonly subagentName: string;
  readonly role?: string;
  readonly description?: string;
  readonly model?: string;
  readonly prompt: string;
  readonly tools?: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly [key: string]: unknown;
}

export interface AgentRunnerPort {
  /**
   * Dispatches a subagent invocation payload to the underlying agent platform.
   */
  invokeSubagent(payload: RunnerSubagentPayload): Promise<AgentRunUsageReport | void | undefined>;
}
