/* eslint-disable @typescript-eslint/no-unused-vars */


export const TIER_INHERIT = 'inherit' as const;

export const TIER_FLASH_LITE = 'flash_lite' as const;

export const TIER_FLASH = 'flash' as const;

export const TIER_PRO = 'pro' as const;


export const MODEL_TIERS = Object.freeze([
  TIER_INHERIT,
  TIER_FLASH_LITE,
  TIER_FLASH,
  TIER_PRO
] as const);


export type ModelTierName = typeof MODEL_TIERS[number];


export const MODEL_GEMINI_2_5_PRO = 'gemini-2.5-pro' as const;

export const MODEL_GEMINI_3_5_PRO = 'gemini-3.5-pro' as const;

export const MODEL_GEMINI_3_5_FLASH = 'gemini-3.5-flash' as const;

export const MODEL_GEMINI_2_5_FLASH = 'gemini-2.5-flash' as const;

export const MODEL_GEMINI_3_5_FLASH_LITE = 'gemini-3.5-flash-lite' as const;

export const MODEL_GEMINI_2_5_FLASH_LITE = 'gemini-2.5-flash-lite' as const;

export const DEFAULT_OPENCODE_MODEL = 'ollama/ornith:9b-128k' as const;


export const STATIC_MODELS = Object.freeze({
  [TIER_PRO]: Object.freeze({
    default: MODEL_GEMINI_2_5_PRO,
    candidates: Object.freeze([MODEL_GEMINI_2_5_PRO, MODEL_GEMINI_3_5_PRO])
  }),
  [TIER_FLASH]: Object.freeze({
    default: MODEL_GEMINI_3_5_FLASH,
    candidates: Object.freeze([MODEL_GEMINI_3_5_FLASH, MODEL_GEMINI_2_5_FLASH])
  }),
  [TIER_FLASH_LITE]: Object.freeze({
    default: MODEL_GEMINI_3_5_FLASH_LITE,
    candidates: Object.freeze([MODEL_GEMINI_3_5_FLASH_LITE, MODEL_GEMINI_2_5_FLASH_LITE])
  }),
  [TIER_INHERIT]: Object.freeze({
    default: TIER_INHERIT,
    candidates: Object.freeze([TIER_INHERIT])
  })
});

export const MODEL_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 86,400,000 ms (24 hours)


/**
 * Static telemetry pricing estimates in USD per million tokens (issue #604).
 *
 * These are ESTIMATES for observability and savings telemetry, never billing
 * truth: a host-supplied `estimatedCostUsd` overrides them when present.
 */
export const TIER_TOKEN_PRICING_USD_PER_MILLION = Object.freeze({
  pro: Object.freeze({ input: 1.25, output: 5.0, cached: 0.125 }),
  flash: Object.freeze({ input: 0.15, output: 0.60, cached: 0.015 }),
  flash_lite: Object.freeze({ input: 0.075, output: 0.30, cached: 0.0075 }),
  inherit: Object.freeze({ input: 0.15, output: 0.60, cached: 0.015 })
} as const);


/** Rounds a USD estimate to 6 decimal places. */
function roundUsd6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}


/**
 * Estimates a token usage cost in USD from the static tier pricing table.
 *
 * Cached input tokens are billed at the tier's cached rate and are NOT added
 * to the unbilled input total (so cached input is never double-counted).
 */
export function estimateTokenCostUsd(
  tier: ModelTierName,
  inputTokens: number,
  outputTokens: number,
  cachedTokens: number = 0
): number {
  const pricing = TIER_TOKEN_PRICING_USD_PER_MILLION[tier];
  if (!pricing) {
    return 0;
  }
  const unbilledInput = Math.max(0, inputTokens - cachedTokens);
  const cost =
    (unbilledInput * pricing.input + cachedTokens * pricing.cached + outputTokens * pricing.output) /
    1_000_000;
  return roundUsd6(cost);
}
