/**
 * codeloop - Summary Token Fields Helper (issue #604)
 *
 * Returns the `SummaryUpdateData` token fields for a state machine only when a
 * ledger exists, so stage-boundary summary refreshes keep rendering the token
 * section without clearing it on legacy/empty runs.
 */

import type { StageTokenUsageSerialized, StateMachine, TokenSavingsSummary } from '../domain';

export function summaryTokenFields(sm: StateMachine): {
  readonly tokenLedger?: readonly StageTokenUsageSerialized[];
  readonly tokenSavings?: TokenSavingsSummary;
} {
  if (sm.tokenLedger.length === 0) {
    return {};
  }
  return {
    tokenLedger: sm.tokenLedger.map((entry) => entry.toJSON()),
    tokenSavings: sm.tokenSavings
  };
}
