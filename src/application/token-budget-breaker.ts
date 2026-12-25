/**
 * codeloop - Token Budget Circuit Breaker Assessment (issue #604)
 *
 * Pure application helper: compares cumulative task token usage against the
 * configured `circuitBreakers.tokenBudgetThreshold` and describes the trip.
 * Strictly greater-than: an exact-boundary value does NOT trip.
 */

import {
  CB_ACTION_PAUSE_FOR_HUMAN,
  CB_BREAKER_TOKEN_BUDGET,
  DEFAULT_CB_TOKEN_BUDGET_THRESHOLD,
  isTokenBudgetExceeded
} from '../domain';
import type { CircuitBreakersConfig } from '../ports';

export { CB_BREAKER_TOKEN_BUDGET };

export interface TokenBudgetAssessment {
  readonly threshold: number;
  readonly cumulativeTokens: number;
  readonly exceeded: boolean;
  readonly actionOnTrip: string;
  readonly message: string;
}

export function assessTokenBudget(
  cumulative: number,
  circuitBreakers?: CircuitBreakersConfig
): TokenBudgetAssessment {
  const threshold =
    typeof circuitBreakers?.tokenBudgetThreshold === 'number'
      ? circuitBreakers.tokenBudgetThreshold
      : DEFAULT_CB_TOKEN_BUDGET_THRESHOLD;
  const actionOnTrip = circuitBreakers?.actionOnTrip ?? CB_ACTION_PAUSE_FOR_HUMAN;
  const exceeded = isTokenBudgetExceeded(cumulative, threshold);
  const message = `Circuit breaker '${CB_BREAKER_TOKEN_BUDGET}' tripped: exceeded limit ${threshold} (actual: ${cumulative}). Task token budget exceeded.`;
  return { threshold, cumulativeTokens: cumulative, exceeded, actionOnTrip, message };
}
