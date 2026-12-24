/**
 * codeloop - RecordTokenUsageUseCase (issue #604)
 *
 * Records measured per-stage provider token usage from a dispatch host into the
 * task checkpoint, refreshes `Summary.md`, computes context-isolation savings,
 * and enforces `circuitBreakers.tokenBudgetThreshold` with `actionOnTrip`.
 *
 * Validation is complete before the first mutation: an invalid payload or a
 * missing checkpoint writes nothing.
 */

import {
  CB_ACTION_ABORT,
  CB_ACTION_PAUSE_FOR_HUMAN,
  CB_ACTION_WARN,
  CircuitBreakerTrippedError,
  GATE_CIRCUIT_BREAKER,
  StageTokenUsage,
  StageTokenUsageSerialized,
  StateMachine,
  TokenSavingsSummary,
  ValidationError,
  calculateTokenSavings
} from '../domain';
import type { ConfigRepository, PlanGeneratorPort, StateRepository } from '../ports';
import { assessTokenBudget } from './token-budget-breaker';

export interface RecordTokenUsageParams {
  readonly usage: unknown;
  readonly issue?: number | string | null;
  readonly dryRun?: boolean;
  readonly configPath?: string | null;
  readonly workspaceDir?: string;
}

export interface RecordTokenUsageResult {
  readonly success: boolean;
  readonly dryRun: boolean;
  readonly recorded: boolean;
  readonly persisted: boolean;
  readonly issue: number | null;
  /**
   * Entries recorded by THIS call (empty on a refusal; on `--dry-run` this is
   * empty and `wouldRecord` carries the validated preview).
   */
  readonly recordedEntries: readonly StageTokenUsageSerialized[];
  /** Entries this call WOULD record (`--dry-run` preview; empty otherwise). */
  readonly wouldRecord: readonly StageTokenUsageSerialized[];
  readonly tokenLedger: readonly StageTokenUsageSerialized[];
  readonly tokenSavings: TokenSavingsSummary;
  readonly cumulativeTokens: number;
  readonly projectedCumulative?: number;
  /** On `--dry-run`: savings the projected ledger WOULD produce. */
  readonly wouldSavings?: TokenSavingsSummary;
  readonly threshold: number;
  readonly tripped: boolean;
  readonly actionOnTrip: string;
  readonly pausedAtGate: string | null;
  readonly warning: string | null;
  readonly wouldPause?: boolean;
  readonly message: string;
}

export class RecordTokenUsageUseCase {
  private readonly stateRepo: StateRepository;
  private readonly configRepo: ConfigRepository;
  private readonly planGenerator?: PlanGeneratorPort;

  constructor(
    stateRepo: StateRepository,
    configRepo: ConfigRepository,
    planGenerator?: PlanGeneratorPort
  ) {
    this.stateRepo = stateRepo;
    this.configRepo = configRepo;
    this.planGenerator = planGenerator;
  }

  public async execute(params: RecordTokenUsageParams): Promise<RecordTokenUsageResult> {
    const workspaceDir = params.workspaceDir || process.cwd();
    const config = await this.configRepo.loadConfig({
      customPath: params.configPath,
      cwd: workspaceDir
    });

    const snapshot = await this.stateRepo.load();
    const threshold =
      typeof config.circuitBreakers?.tokenBudgetThreshold === 'number'
        ? config.circuitBreakers.tokenBudgetThreshold
        : assessTokenBudget(0, config.circuitBreakers).threshold;
    const actionOnTrip =
      config.circuitBreakers?.actionOnTrip ?? CB_ACTION_PAUSE_FOR_HUMAN;

    if (snapshot === null) {
      return {
        success: false,
        dryRun: params.dryRun === true,
        recorded: false,
        persisted: false,
        issue: typeof params.issue === 'number' ? params.issue : null,
        recordedEntries: [],
        wouldRecord: [],
        tokenLedger: [],
        tokenSavings: calculateTokenSavings([]),
        cumulativeTokens: 0,
        threshold,
        tripped: false,
        actionOnTrip,
        pausedAtGate: null,
        warning: null,
        message: `No pipeline checkpoint exists at ${this.stateRepo.getStateFilePath()} — 'usage' records usage on a running pipeline; it does not start one. Nothing was recorded.`
      };
    }

    const sm = StateMachine.fromSnapshot(snapshot);
    if (params.issue !== undefined && params.issue !== null && params.issue !== '') {
      // Keep the checkpoint's own issue authoritative for scoped repositories;
      // only stamp when the snapshot has none.
      if (sm.issue === null) {
        sm.setIssue(params.issue);
      }
    }

    // Normalize and validate EVERY entry before any mutation.
    const entries = this.normalizeEntries(params.usage, sm);
    const existingEntries = sm.tokenLedger;
    const wouldLedgerEntries = [...existingEntries, ...entries];
    const wouldSavings = calculateTokenSavings(wouldLedgerEntries);
    const projectedCumulative = wouldLedgerEntries.reduce(
      (sum, entry) => sum + entry.inputTokens + entry.outputTokens,
      0
    );
    const assessment = assessTokenBudget(projectedCumulative, config.circuitBreakers);

    if (params.dryRun === true) {
      return {
        success: true,
        dryRun: true,
        recorded: false,
        persisted: false,
        issue: sm.issue,
        recordedEntries: [],
        wouldRecord: entries.map((entry) => entry.toJSON()),
        tokenLedger: sm.tokenLedger.map((entry) => entry.toJSON()),
        tokenSavings: sm.tokenSavings,
        cumulativeTokens: sm.cumulativeTokens,
        projectedCumulative,
        wouldSavings,
        threshold: assessment.threshold,
        tripped: assessment.exceeded,
        actionOnTrip: assessment.actionOnTrip,
        pausedAtGate: sm.pausedAtGate,
        warning: null,
        wouldPause:
          assessment.exceeded && assessment.actionOnTrip === CB_ACTION_PAUSE_FOR_HUMAN,
        message: `[dry-run] Would record ${entries.length} token usage record(s); projected cumulative ${projectedCumulative} tokens (threshold ${assessment.threshold}). Nothing was written.`
      };
    }

    for (const entry of entries) {
      sm.recordTokenUsage(entry);
    }
    const cumulative = sm.cumulativeTokens;
    const tripped = assessment.exceeded;
    let paused = false;
    if (tripped && assessment.actionOnTrip === CB_ACTION_PAUSE_FOR_HUMAN) {
      sm.pauseAtGate(GATE_CIRCUIT_BREAKER);
      paused = true;
    }

    await this.stateRepo.save(sm.toSnapshot());

    // Summary refresh is best-effort: a summary failure must never lose the
    // checkpoint write that already succeeded.
    this.updateSummaryBestEffort(sm, workspaceDir);

    if (tripped && assessment.actionOnTrip === CB_ACTION_ABORT) {
      throw new CircuitBreakerTrippedError(
        'tokenBudgetThreshold',
        assessment.threshold,
        cumulative,
        CB_ACTION_ABORT,
        assessment.message
      );
    }

    const warning =
      tripped && assessment.actionOnTrip === CB_ACTION_WARN ? assessment.message : null;
    const message = `Recorded ${entries.length} token usage record(s); cumulative ${cumulative} tokens (threshold ${assessment.threshold}).`;

    return {
      success: true,
      dryRun: false,
      recorded: true,
      persisted: true,
      issue: sm.issue,
      recordedEntries: entries.map((entry) => entry.toJSON()),
      wouldRecord: [],
      tokenLedger: sm.tokenLedger.map((entry) => entry.toJSON()),
      tokenSavings: sm.tokenSavings,
      cumulativeTokens: cumulative,
      threshold: assessment.threshold,
      tripped,
      actionOnTrip: assessment.actionOnTrip,
      pausedAtGate: paused ? GATE_CIRCUIT_BREAKER : null,
      warning,
      message
    };
  }

  private normalizeEntries(
    usage: unknown,
    sm: StateMachine
  ): StageTokenUsage[] {
    const records = Array.isArray(usage)
      ? usage
      : usage && typeof usage === 'object'
        ? [usage]
        : null;
    if (!records || records.length === 0) {
      throw new ValidationError(
        'usage',
        usage,
        'Token usage payload must be one usage record or a non-empty array of records.'
      );
    }

    return records.map((raw, index) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new ValidationError('usage', raw, `Usage entry ${index} must be an object.`);
      }
      const record = raw as Record<string, unknown>;
      const rawStage = record.stage;
      let stage: string;
      if (rawStage === undefined || rawStage === null || rawStage === '') {
        stage = sm.currentStage;
      } else if (typeof rawStage === 'string') {
        stage = rawStage;
      } else {
        throw new ValidationError('stage', rawStage, 'Usage entry stage must be a string.');
      }

      const rawModel = record.model;
      let tier: string;
      if (record.tier === undefined || record.tier === null || record.tier === '') {
        if (typeof rawModel !== 'string' || rawModel.trim().length === 0) {
          throw new ValidationError('model', rawModel, 'Usage entry model must be a non-empty string.');
        }
        tier = this.configRepo.mapModelToTier(rawModel.trim());
      } else if (typeof record.tier === 'string') {
        tier = record.tier;
      } else {
        throw new ValidationError('tier', record.tier, 'Usage entry tier must be a string.');
      }

      const cachedTokens =
        record.cachedTokens === undefined || record.cachedTokens === null
          ? 0
          : record.cachedTokens;
      const estimatedCostUsd =
        record.estimatedCostUsd === undefined || record.estimatedCostUsd === null
          ? undefined
          : record.estimatedCostUsd;

      return new StageTokenUsage({
        stage,
        provider: record.provider as string,
        model: rawModel as string,
        tier,
        inputTokens: record.inputTokens as number,
        outputTokens: record.outputTokens as number,
        cachedTokens: cachedTokens as number,
        estimatedCostUsd: estimatedCostUsd as number | undefined
      });
    });
  }

  private updateSummaryBestEffort(sm: StateMachine, workspaceDir: string): void {
    if (!this.planGenerator) {
      return;
    }
    try {
      const resolveOptions = {
        projectRoot: workspaceDir,
        issue: sm.issue,
        planPath: sm.planPath,
        planDir: sm.planDir
      };
      let summaryPath: string | null = null;
      if (typeof this.planGenerator.resolveSummaryPath === 'function') {
        summaryPath = this.planGenerator.resolveSummaryPath(resolveOptions);
      } else {
        summaryPath = this.planGenerator.resolvePlanFile(resolveOptions)?.summaryPath ?? null;
      }
      if (!summaryPath) {
        return;
      }
      this.planGenerator.updateSummaryLog(summaryPath, {
        tokenLedger: sm.tokenLedger.map((entry) => entry.toJSON()),
        tokenSavings: sm.tokenSavings
      });
    } catch {
      // Best effort: the checkpoint write already succeeded.
    }
  }
}
