/**
 * codeloop - Fleet token budget aggregation (issue #612)
 *
 * Pure helper: aggregates per-issue #604 task token ledgers into the shared
 * fleet spend and compares it to the resolved fleet budget. Never writes a
 * task ledger.
 */

import { TaskTokenLedger, isTokenBudgetExceeded } from '../../domain';

export interface FleetIssueUsage {
  readonly issue: number;
  readonly tokens: number;
}

export interface FleetBudgetAggregate {
  readonly total: number;
  readonly perIssue: Readonly<Record<string, number>>;
  readonly threshold: number;
  readonly exceeded: boolean;
  readonly message: string;
}

/** Σ (inputTokens + outputTokens) measured in one task snapshot's ledger. */
export function cumulativeTokensFromTaskSnapshot(snapshot: unknown): number {
  if (!snapshot || typeof snapshot !== 'object') return 0;
  const record = snapshot as { readonly tokenLedger?: unknown };
  return TaskTokenLedger.fromJSON(record.tokenLedger).cumulativeTokens;
}

export function aggregateFleetBudget(
  issueUsage: readonly FleetIssueUsage[],
  threshold: number
): FleetBudgetAggregate {
  const perIssue: Record<string, number> = {};
  let total = 0;
  for (const entry of issueUsage) {
    const tokens =
      typeof entry.tokens === 'number' && Number.isFinite(entry.tokens) && entry.tokens > 0
        ? entry.tokens
        : 0;
    const key = String(entry.issue);
    perIssue[key] = (perIssue[key] ?? 0) + tokens;
    total += tokens;
  }
  const exceeded = isTokenBudgetExceeded(total, threshold);
  const message = exceeded
    ? `Fleet token budget exceeded: ${total} > ${threshold}.`
    : `Fleet token budget within limit: ${total} <= ${threshold}.`;
  return Object.freeze({
    total,
    perIssue: Object.freeze(perIssue),
    threshold,
    exceeded,
    message
  });
}
