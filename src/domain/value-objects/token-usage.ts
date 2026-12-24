/**
 * codeloop - Token Usage Value Objects (issue #604)
 *
 * Pure, I/O-free telemetry value objects for per-stage provider token usage,
 * context-isolation savings and task-level token ledgers.
 *
 * Cost and savings figures are ESTIMATES derived from the static tier pricing
 * table (or a host-supplied estimate), never billing truth.
 */

import { StageName } from '../lifecycle-stages';
import { Stage } from './stage';
import { ModelTier } from './model-tier';
import { ModelTierName, TIER_TOKEN_PRICING_USD_PER_MILLION, estimateTokenCostUsd } from '../model-tiers';
import { ValidationError } from '../errors';

export interface StageTokenUsageSerialized {
  readonly stage: StageName;
  readonly provider: string;
  readonly model: string;
  readonly tier: ModelTierName;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedTokens: number;
  readonly estimatedCostUsd: number;
}

export interface TokenSavingsSummary {
  readonly stageCount: number;
  readonly observedTokens: number;
  readonly monolithicEstimatedTokens: number;
  readonly contextIsolationSavedTokens: number;
  readonly estimatedCostUsd: number;
  readonly contextIsolationSavedUsd: number;
  readonly routingSavedUsd: number;
  readonly estimatedSavedUsd: number;
}

export interface StageTokenUsageProps {
  readonly stage: StageName | string;
  readonly provider: string;
  readonly model: string;
  readonly tier: ModelTierName | string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedTokens?: number | null;
  readonly estimatedCostUsd?: number | null;
}

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function assertNonNegativeSafeInteger(field: string, value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new ValidationError(
      field,
      value,
      `${field} must be a non-negative safe integer token count.`
    );
  }
  return value;
}

function assertNonEmptyString(field: string, value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ValidationError(field, value, `${field} must be a non-empty string.`);
  }
  return value.trim();
}

export class StageTokenUsage {
  public readonly stage: StageName;
  public readonly provider: string;
  public readonly model: string;
  public readonly tier: ModelTierName;
  public readonly inputTokens: number;
  public readonly outputTokens: number;
  public readonly cachedTokens: number;
  public readonly estimatedCostUsd: number;
  public readonly totalTokens: number;

  constructor(props: StageTokenUsageProps) {
    const stage = new Stage(props.stage as string).value;
    const provider = assertNonEmptyString('provider', props.provider);
    const model = assertNonEmptyString('model', props.model);
    const tier = new ModelTier(props.tier as string).value;
    const inputTokens = assertNonNegativeSafeInteger('inputTokens', props.inputTokens);
    const outputTokens = assertNonNegativeSafeInteger('outputTokens', props.outputTokens);
    const cachedTokens =
      props.cachedTokens === undefined || props.cachedTokens === null
        ? 0
        : assertNonNegativeSafeInteger('cachedTokens', props.cachedTokens);

    let estimatedCostUsd: number;
    if (props.estimatedCostUsd === undefined || props.estimatedCostUsd === null) {
      estimatedCostUsd = estimateTokenCostUsd(tier, inputTokens, outputTokens, cachedTokens);
    } else {
      if (
        typeof props.estimatedCostUsd !== 'number' ||
        !Number.isFinite(props.estimatedCostUsd) ||
        props.estimatedCostUsd < 0
      ) {
        throw new ValidationError(
          'estimatedCostUsd',
          props.estimatedCostUsd,
          'estimatedCostUsd must be a finite non-negative number.'
        );
      }
      estimatedCostUsd = props.estimatedCostUsd;
    }

    this.stage = stage;
    this.provider = provider;
    this.model = model;
    this.tier = tier;
    this.inputTokens = inputTokens;
    this.outputTokens = outputTokens;
    this.cachedTokens = cachedTokens;
    this.estimatedCostUsd = estimatedCostUsd;
    this.totalTokens = inputTokens + outputTokens;
    Object.freeze(this);
  }

  public toJSON(): StageTokenUsageSerialized {
    return {
      stage: this.stage,
      provider: this.provider,
      model: this.model,
      tier: this.tier,
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      cachedTokens: this.cachedTokens,
      estimatedCostUsd: this.estimatedCostUsd
    };
  }

  /**
   * Lenient hydrator: malformed persisted records return `null` (never throw),
   * so one bad entry cannot brick a checkpoint.
   */
  public static fromJSON(value: unknown): StageTokenUsage | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return null;
    }
    const record = value as Record<string, unknown>;
    try {
      return new StageTokenUsage({
        stage: record.stage as string,
        provider: record.provider as string,
        model: record.model as string,
        tier: record.tier as string,
        inputTokens: record.inputTokens as number,
        outputTokens: record.outputTokens as number,
        cachedTokens:
          record.cachedTokens === undefined || record.cachedTokens === null
            ? 0
            : (record.cachedTokens as number),
        estimatedCostUsd:
          record.estimatedCostUsd === undefined || record.estimatedCostUsd === null
            ? undefined
            : (record.estimatedCostUsd as number)
      });
    } catch {
      return null;
    }
  }
}

/** Total measured tokens for a ledger: `Σ (inputTokens + outputTokens)`. */
export function cumulativeTokens(entries: readonly StageTokenUsage[]): number {
  let total = 0;
  for (const entry of entries) {
    total += entry.inputTokens + entry.outputTokens;
  }
  return total;
}

/** Strictly greater: an exact-boundary value never trips the breaker. */
export function isTokenBudgetExceeded(cumulative: number, threshold: number): boolean {
  return cumulative > threshold;
}

/**
 * Deterministic context-isolation savings model (ledger order = execution order).
 *
 * Each fresh-context stage handoff avoids re-sending every prior stage's tokens
 * that a monolithic session would have carried forward. Routing savings compare
 * each entry's actual estimated cost against a pro-tier baseline cost.
 */
export function calculateTokenSavings(entries: readonly StageTokenUsage[]): TokenSavingsSummary {
  let observedTokens = 0;
  let priorTokens = 0;
  let contextIsolationSavedTokens = 0;
  let contextIsolationSavedUsd = 0;
  let routingSavedUsd = 0;
  let estimatedCostUsd = 0;

  for (const entry of entries) {
    const entryTokens = entry.inputTokens + entry.outputTokens;
    observedTokens += entryTokens;
    contextIsolationSavedTokens += priorTokens;
    const pricing = TIER_TOKEN_PRICING_USD_PER_MILLION[entry.tier];
    if (pricing) {
      contextIsolationSavedUsd += priorTokens * (pricing.input / 1_000_000);
    }
    const proBaseline = estimateTokenCostUsd(
      'pro',
      entry.inputTokens,
      entry.outputTokens,
      entry.cachedTokens
    );
    routingSavedUsd += Math.max(0, proBaseline - entry.estimatedCostUsd);
    estimatedCostUsd += entry.estimatedCostUsd;
    priorTokens += entryTokens;
  }

  const roundedContextSavedUsd = round6(contextIsolationSavedUsd);
  const roundedRoutingSavedUsd = round6(routingSavedUsd);

  return {
    stageCount: entries.length,
    observedTokens,
    monolithicEstimatedTokens: observedTokens + contextIsolationSavedTokens,
    contextIsolationSavedTokens,
    estimatedCostUsd: round6(estimatedCostUsd),
    contextIsolationSavedUsd: roundedContextSavedUsd,
    routingSavedUsd: roundedRoutingSavedUsd,
    estimatedSavedUsd: round6(roundedContextSavedUsd + roundedRoutingSavedUsd)
  };
}

export class TaskTokenLedger {
  private readonly _entries: StageTokenUsage[];

  constructor(entries?: readonly (StageTokenUsage | StageTokenUsageSerialized | unknown)[] | null) {
    this._entries = [];
    if (!Array.isArray(entries)) {
      return;
    }
    for (const item of entries) {
      const parsed = item instanceof StageTokenUsage ? item : StageTokenUsage.fromJSON(item);
      if (parsed) {
        this._entries.push(parsed);
      }
    }
  }

  public get entries(): readonly StageTokenUsage[] {
    return Object.freeze([...this._entries]);
  }

  public get size(): number {
    return this._entries.length;
  }

  public get cumulativeTokens(): number {
    return cumulativeTokens(this._entries);
  }

  public get savings(): TokenSavingsSummary {
    return calculateTokenSavings(this._entries);
  }

  public add(entry: StageTokenUsage): StageTokenUsage {
    if (!(entry instanceof StageTokenUsage)) {
      throw new ValidationError('usage', entry, 'Token usage entries must be StageTokenUsage values.');
    }
    this._entries.push(entry);
    return entry;
  }

  public toJSON(): readonly StageTokenUsageSerialized[] {
    return Object.freeze(this._entries.map((entry) => entry.toJSON()));
  }

  public static fromJSON(value: unknown): TaskTokenLedger {
    return new TaskTokenLedger(Array.isArray(value) ? value : []);
  }
}

export interface OpenCodeUsageCounts {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedTokens: number;
}

function firstNumeric(...values: unknown[]): number | null {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      return value;
    }
  }
  return null;
}

function parseUsageObject(usage: unknown): OpenCodeUsageCounts | null {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) {
    return null;
  }
  const record = usage as Record<string, unknown>;
  const inputTokens = firstNumeric(
    record.input_tokens,
    record.inputTokens,
    record.prompt_tokens,
    record.promptTokens
  );
  const outputTokens = firstNumeric(
    record.output_tokens,
    record.outputTokens,
    record.completion_tokens,
    record.completionTokens
  );
  if (inputTokens === null || outputTokens === null) {
    return null;
  }
  const cachedRaw = firstNumeric(record.cached_tokens, record.cachedTokens);
  return {
    inputTokens,
    outputTokens,
    cachedTokens: cachedRaw === null ? 0 : cachedRaw
  };
}

function findUsageInJsonValue(value: unknown): OpenCodeUsageCounts | null {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findUsageInJsonValue(item);
      if (found) return found;
    }
    return null;
  }
  if (!value || typeof value !== 'object') {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(record, 'usage')) {
    const parsed = parseUsageObject(record.usage);
    if (parsed) return parsed;
  }
  // Tolerate a nested `prompt_tokens`/`completion_tokens` shape in the payload
  // itself when no `usage` block is present.
  if (
    record.prompt_tokens !== undefined ||
    record.completion_tokens !== undefined ||
    record.promptTokens !== undefined ||
    record.completionTokens !== undefined
  ) {
    const parsed = parseUsageObject(record);
    if (parsed) return parsed;
  }
  return null;
}

/**
 * Parses optional structured usage from OpenCode stdout (JSON object or NDJSON).
 *
 * Returns `null` when stdout is non-JSON or carries no numeric usage block:
 * absent usage is never coerced to zeros.
 */
export function parseOpenCodeUsageStdout(stdout: string): OpenCodeUsageCounts | null {
  if (typeof stdout !== 'string') return null;
  const trimmed = stdout.trim();
  if (trimmed.length === 0) return null;

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const found = findUsageInJsonValue(JSON.parse(trimmed));
      if (found) return found;
    } catch {
      // Fall through to line-by-line NDJSON parsing.
    }
  }

  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('{') && !line.startsWith('[')) continue;
    try {
      const found = findUsageInJsonValue(JSON.parse(line));
      if (found) return found;
    } catch {
      // Non-JSON line: skip.
    }
  }

  return null;
}
