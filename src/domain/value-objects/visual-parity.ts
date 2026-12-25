/**
 * codeloop - Visual Parity value objects and pure pixel diff (issue #613)
 *
 * Strict Hexagonal Boundary: pure domain logic, zero I/O and zero external
 * dependencies. Image capture and PNG decoding live in infrastructure.
 */

import { ValidationError } from '../errors';
import { isPlainObject } from './markdown';
import { MSG_VISUAL_PARITY_FAILED, MSG_VISUAL_PARITY_SUMMARY } from '../messages';

export const VISUAL_PARITY_WIDTHS = [375, 768, 1280] as const;
export const DEFAULT_VISUAL_PARITY_THRESHOLD = 0.98 as const;
export const DEFAULT_VISUAL_PARITY_BASELINE_DIR = 'tests/visual/baseline' as const;
export const DEFAULT_VISUAL_PARITY_CAPTURE_COMMAND =
  'npx playwright screenshot --full-page --viewport-size={width},{height} {url} {output}' as const;
export const DEFAULT_VISUAL_PARITY_CAPTURE_TIMEOUT_SECONDS = 60 as const;
export const VISUAL_PARITY_VIEWPORT_HEIGHT = 900 as const;
export const VISUAL_PARITY_DIRECTIVE_PREFIX = 'visual-parity:' as const;

export interface RgbaImage {
  readonly width: number;
  readonly height: number;
  /** Row-major RGBA bytes, length `width * height * 4`. */
  readonly data: Uint8Array;
}

export interface VisualParitySpec {
  readonly url: string;
  readonly baselineDir: string | null;
  readonly widths: readonly number[];
  /** 1-based plan line carrying the directive. */
  readonly line: number;
}

export type VisualParityMismatchKind =
  | 'pixel-diff'
  | 'missing-baseline'
  | 'size-mismatch'
  | 'capture-failed';

export const VISUAL_PARITY_MISMATCH_KINDS: readonly VisualParityMismatchKind[] = [
  'pixel-diff',
  'missing-baseline',
  'size-mismatch',
  'capture-failed'
];

export interface VisualParityMismatch {
  readonly width: number;
  readonly x: number;
  readonly y: number;
  readonly regionWidth: number;
  readonly regionHeight: number;
  readonly difference: number;
  readonly kind: VisualParityMismatchKind;
}

export interface VisualParityEvidence {
  readonly widths: readonly number[];
  readonly score: number;
  readonly mismatches: readonly VisualParityMismatch[];
}

export interface VisualParityWidthSample {
  readonly width: number;
  readonly score: number;
  readonly mismatches: readonly VisualParityMismatch[];
}

export interface VisualParityConfigLike {
  readonly enabled?: boolean;
  readonly threshold?: number;
  readonly baselineDir?: string;
  readonly captureCommand?: string;
  readonly captureTimeoutSeconds?: number;
}

export interface VisualParitySettingsSource {
  readonly visualParity?: VisualParityConfigLike;
}

export interface VisualParityRuntimeSettings {
  readonly enabled: boolean;
  readonly threshold: number;
  readonly baselineDir: string;
  readonly captureCommand: string;
  readonly captureTimeoutSeconds: number;
}

export interface VisualParityRegion {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** Mismatched pixels divided by region pixels, in `0..1`. */
  readonly difference: number;
}

export interface VisualParityDiff {
  readonly score: number;
  readonly mismatchedPixels: number;
  readonly regions: readonly VisualParityRegion[];
}

export type ParseVisualParitySpecResult =
  | { readonly ok: true; readonly spec: VisualParitySpec }
  | { readonly ok: false; readonly reason: string };

const SAFE_RELATIVE_PATH_DISALLOWED_START = /^[\\/]/;
const DRIVE_PREFIX = /^[A-Za-z]:/;

/** True when `value` is a safe repo-relative path (no absolute path, no `..`). */
export function isSafeRelativeVisualParityPath(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed.length === 0) return false;
  if (SAFE_RELATIVE_PATH_DISALLOWED_START.test(trimmed)) return false;
  if (DRIVE_PREFIX.test(trimmed)) return false;
  const segments = trimmed.split(/[\\/]+/);
  if (segments.some((segment) => segment === '..')) return false;
  return true;
}

/**
 * Strict fail-closed parser for the JSON object after `visual-parity:`.
 * Never throws: every rejection is `{ ok: false, reason }`.
 */
export function parseVisualParitySpec(
  jsonText: string,
  line: number
): ParseVisualParitySpecResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err: unknown) {
    return {
      ok: false,
      reason: `invalid JSON (${err instanceof Error ? err.message : String(err)})`
    };
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, reason: 'visual-parity directive must be a JSON object' };
  }
  const record = parsed as Record<string, unknown>;
  const allowedKeys = new Set(['url', 'baselineDir', 'widths']);
  for (const key of Object.keys(record)) {
    if (!allowedKeys.has(key)) {
      return { ok: false, reason: `unknown field '${key}'` };
    }
  }

  const url = record.url;
  if (typeof url !== 'string' || url.trim().length === 0) {
    return { ok: false, reason: "field 'url' must be a non-empty string" };
  }

  let baselineDir: string | null = null;
  if (record.baselineDir !== undefined) {
    if (!isSafeRelativeVisualParityPath(record.baselineDir)) {
      return {
        ok: false,
        reason: "field 'baselineDir' must be a safe relative path with no traversal"
      };
    }
    baselineDir = record.baselineDir.trim();
  }

  let widths: readonly number[] = [...VISUAL_PARITY_WIDTHS];
  if (record.widths !== undefined) {
    const rawWidths = record.widths;
    if (!Array.isArray(rawWidths) || rawWidths.length !== 3) {
      return { ok: false, reason: "field 'widths' must be an array of exactly 3 integers" };
    }
    const parsedWidths: number[] = [];
    for (const entry of rawWidths) {
      if (typeof entry !== 'number' || !Number.isInteger(entry) || entry <= 0) {
        return {
          ok: false,
          reason: "field 'widths' must contain only positive integers"
        };
      }
      parsedWidths.push(entry);
    }
    if (new Set(parsedWidths).size !== parsedWidths.length) {
      return { ok: false, reason: "field 'widths' must not contain duplicates" };
    }
    widths = parsedWidths;
  }

  return {
    ok: true,
    spec: {
      url: url.trim(),
      baselineDir,
      widths,
      line
    }
  };
}

const UI_EXTENSIONS: ReadonlySet<string> = new Set([
  '.css',
  '.scss',
  '.sass',
  '.less',
  '.html',
  '.htm',
  '.svg',
  '.vue',
  '.svelte',
  '.jsx',
  '.tsx',
  '.astro'
]);

const UI_SEGMENTS: ReadonlySet<string> = new Set([
  'components',
  'pages',
  'app',
  'views',
  'templates',
  'styles',
  'public',
  'ui',
  'screens'
]);

/** Pure path classifier: does this changed path carry UI surface? */
export function isUiRelevantPath(filePath: string): boolean {
  if (typeof filePath !== 'string') return false;
  const normalized = filePath.trim().replace(/\\/g, '/').toLowerCase();
  if (normalized.length === 0) return false;

  const lastSegment = normalized.split('/').pop() ?? normalized;
  const dot = lastSegment.lastIndexOf('.');
  if (dot > 0 && UI_EXTENSIONS.has(lastSegment.slice(dot))) {
    return true;
  }

  return normalized.split('/').some((segment) => UI_SEGMENTS.has(segment));
}

/** True when any changed path is UI-relevant; false for empty lists. */
export function isUiRelevantChange(paths: readonly string[]): boolean {
  if (!Array.isArray(paths) || paths.length === 0) return false;
  return paths.some((entry) => isUiRelevantPath(entry));
}

function roundScore(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function pixelsDiffer(
  baseline: Uint8Array,
  candidate: Uint8Array,
  offset: number,
  tolerance: number
): boolean {
  return (
    Math.abs(baseline[offset] - candidate[offset]) > tolerance ||
    Math.abs(baseline[offset + 1] - candidate[offset + 1]) > tolerance ||
    Math.abs(baseline[offset + 2] - candidate[offset + 2]) > tolerance ||
    Math.abs(baseline[offset + 3] - candidate[offset + 3]) > tolerance
  );
}

/**
 * Pure pixel diff. Mismatched tiles are grouped into 4-connected regions and
 * each region is reported with its pixel bounding box and difference ratio.
 */
export function diffRgbaImages(
  baseline: RgbaImage,
  candidate: RgbaImage,
  options: { readonly tolerance?: number; readonly tileSize?: number } = {}
): VisualParityDiff {
  const tolerance = options.tolerance ?? 8;
  const tileSize = options.tileSize && options.tileSize > 0 ? options.tileSize : 16;

  if (baseline.width !== candidate.width || baseline.height !== candidate.height) {
    const width = Math.max(baseline.width, candidate.width);
    const height = Math.max(baseline.height, candidate.height);
    return {
      score: 0,
      mismatchedPixels: width * height,
      regions: [{ x: 0, y: 0, width, height, difference: 1 }]
    };
  }

  const width = baseline.width;
  const height = baseline.height;
  if (width <= 0 || height <= 0) {
    return { score: 1, mismatchedPixels: 0, regions: [] };
  }

  const tileCols = Math.ceil(width / tileSize);
  const tileRows = Math.ceil(height / tileSize);
  const mismatchedTiles = new Set<string>();
  let mismatchedPixels = 0;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = (y * width + x) * 4;
      if (pixelsDiffer(baseline.data, candidate.data, offset, tolerance)) {
        mismatchedPixels++;
        const tx = Math.floor(x / tileSize);
        const ty = Math.floor(y / tileSize);
        mismatchedTiles.add(`${tx}:${ty}`);
      }
    }
  }

  if (mismatchedPixels === 0) {
    return { score: 1, mismatchedPixels: 0, regions: [] };
  }

  const visited = new Set<string>();
  const regions: VisualParityRegion[] = [];
  const neighbors: readonly (readonly [number, number])[] = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1]
  ];

  for (const startKey of mismatchedTiles) {
    if (visited.has(startKey)) continue;
    const queue = [startKey];
    visited.add(startKey);
    let minX = width;
    let minY = height;
    let maxX = -1;
    let maxY = -1;
    let regionMismatches = 0;

    while (queue.length > 0) {
      const key = queue.shift() as string;
      const [txText, tyText] = key.split(':');
      const tx = Number(txText);
      const ty = Number(tyText);
      const startX = tx * tileSize;
      const startY = ty * tileSize;
      const endX = Math.min(width, startX + tileSize);
      const endY = Math.min(height, startY + tileSize);

      for (let y = startY; y < endY; y++) {
        for (let x = startX; x < endX; x++) {
          const offset = (y * width + x) * 4;
          if (pixelsDiffer(baseline.data, candidate.data, offset, tolerance)) {
            regionMismatches++;
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
        }
      }

      for (const [dx, dy] of neighbors) {
        const nx = tx + dx;
        const ny = ty + dy;
        if (nx < 0 || ny < 0 || nx >= tileCols || ny >= tileRows) continue;
        const neighborKey = `${nx}:${ny}`;
        if (!mismatchedTiles.has(neighborKey) || visited.has(neighborKey)) continue;
        visited.add(neighborKey);
        queue.push(neighborKey);
      }
    }

    const regionWidth = maxX - minX + 1;
    const regionHeight = maxY - minY + 1;
    regions.push({
      x: minX,
      y: minY,
      width: regionWidth,
      height: regionHeight,
      difference: roundScore(regionMismatches / (regionWidth * regionHeight))
    });
  }

  regions.sort((a, b) => (a.y - b.y) || (a.x - b.x));

  return {
    score: roundScore(1 - mismatchedPixels / (width * height)),
    mismatchedPixels,
    regions
  };
}

/**
 * Combines per-width samples with the WORST width score, flattening every
 * mismatch in width order.
 */
export function composeVisualParityEvidence(
  samples: readonly VisualParityWidthSample[]
): VisualParityEvidence {
  const widths = samples.map((sample) => sample.width);
  const score =
    samples.length === 0 ? 1 : Math.min(...samples.map((sample) => sample.score));
  const mismatches = samples.flatMap((sample) => [...sample.mismatches]);
  return { widths, score, mismatches };
}

/** Applies visual-parity config defaults without mutating the config. */
export function resolveVisualParitySettings(
  config?: VisualParitySettingsSource | null
): VisualParityRuntimeSettings {
  const raw = config?.visualParity ?? {};
  return {
    enabled: raw.enabled !== false,
    threshold:
      typeof raw.threshold === 'number' && Number.isFinite(raw.threshold)
        ? raw.threshold
        : DEFAULT_VISUAL_PARITY_THRESHOLD,
    baselineDir:
      typeof raw.baselineDir === 'string' && raw.baselineDir.trim().length > 0
        ? raw.baselineDir.trim()
        : DEFAULT_VISUAL_PARITY_BASELINE_DIR,
    captureCommand:
      typeof raw.captureCommand === 'string' && raw.captureCommand.trim().length > 0
        ? raw.captureCommand
        : DEFAULT_VISUAL_PARITY_CAPTURE_COMMAND,
    captureTimeoutSeconds:
      typeof raw.captureTimeoutSeconds === 'number' &&
      Number.isFinite(raw.captureTimeoutSeconds) &&
      raw.captureTimeoutSeconds > 0
        ? raw.captureTimeoutSeconds
        : DEFAULT_VISUAL_PARITY_CAPTURE_TIMEOUT_SECONDS
  };
}

export function formatVisualParitySummary(evidence: VisualParityEvidence): string {
  return MSG_VISUAL_PARITY_SUMMARY
    .replace('{score}', evidence.score.toFixed(4))
    .replace('{widths}', evidence.widths.join(', '))
    .replace('{mismatches}', String(evidence.mismatches.length));
}

export function formatVisualParityFailure(
  evidence: VisualParityEvidence,
  threshold: number
): string {
  const lines = [
    MSG_VISUAL_PARITY_FAILED
      .replace('{score}', evidence.score.toFixed(4))
      .replace('{threshold}', threshold.toFixed(4))
  ];
  for (const mismatch of evidence.mismatches) {
    lines.push(
      `- width=${mismatch.width} x=${mismatch.x} y=${mismatch.y} regionWidth=${mismatch.regionWidth} regionHeight=${mismatch.regionHeight} difference=${mismatch.difference} kind=${mismatch.kind}`
    );
  }
  return lines.join(' ');
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function validateMismatch(raw: unknown, index: number): VisualParityMismatch {
  const field = `visualParity.mismatches[${index}]`;
  if (!isPlainObject(raw)) {
    throw new ValidationError(field, raw, 'must be an object');
  }
  const record = raw as Record<string, unknown>;
  const allowedKeys = new Set([
    'width',
    'x',
    'y',
    'regionWidth',
    'regionHeight',
    'difference',
    'kind'
  ]);
  for (const key of Object.keys(record)) {
    if (!allowedKeys.has(key)) {
      throw new ValidationError(`${field}.${key}`, record[key], 'unknown field');
    }
  }
  const width = record.width;
  if (!isFiniteNumber(width) || width <= 0) {
    throw new ValidationError(`${field}.width`, width, 'must be a positive number');
  }
  for (const key of ['x', 'y'] as const) {
    const value = record[key];
    if (!isFiniteNumber(value) || value < 0) {
      throw new ValidationError(`${field}.${key}`, value, 'must be a number >= 0');
    }
  }
  for (const key of ['regionWidth', 'regionHeight'] as const) {
    const value = record[key];
    if (!isFiniteNumber(value) || value <= 0) {
      throw new ValidationError(`${field}.${key}`, value, 'must be a positive number');
    }
  }
  const difference = record.difference;
  if (!isFiniteNumber(difference) || difference < 0 || difference > 1) {
    throw new ValidationError(`${field}.difference`, difference, 'must be a number in 0..1');
  }
  const kind = record.kind;
  if (
    typeof kind !== 'string' ||
    !(VISUAL_PARITY_MISMATCH_KINDS as readonly string[]).includes(kind)
  ) {
    throw new ValidationError(
      `${field}.kind`,
      kind,
      `must be one of: ${VISUAL_PARITY_MISMATCH_KINDS.join(', ')}`
    );
  }
  return {
    width,
    x: record.x as number,
    y: record.y as number,
    regionWidth: record.regionWidth as number,
    regionHeight: record.regionHeight as number,
    difference,
    kind: kind as VisualParityMismatchKind
  };
}

/**
 * Strict validator for the optional `visualParity` report field.
 * Absent/null returns null; any malformed present value throws ValidationError.
 */
export function parseVisualParityEvidence(raw: unknown): VisualParityEvidence | null {
  if (raw === undefined || raw === null) return null;
  if (!isPlainObject(raw)) {
    throw new ValidationError('visualParity', raw, 'must be an object with widths, score, mismatches');
  }
  const record = raw as Record<string, unknown>;
  const allowedKeys = new Set(['widths', 'score', 'mismatches']);
  for (const key of Object.keys(record)) {
    if (!allowedKeys.has(key)) {
      throw new ValidationError(`visualParity.${key}`, record[key], 'unknown field');
    }
  }

  const rawWidths = record.widths;
  if (!Array.isArray(rawWidths) || rawWidths.length === 0) {
    throw new ValidationError(
      'visualParity.widths',
      rawWidths,
      'must be a non-empty array of positive integers'
    );
  }
  const widths = rawWidths.map((entry, index) => {
    if (!isFiniteNumber(entry) || !Number.isInteger(entry) || entry <= 0) {
      throw new ValidationError(
        `visualParity.widths[${index}]`,
        entry,
        'must be a positive integer'
      );
    }
    return entry;
  });

  const score = record.score;
  if (!isFiniteNumber(score) || score < 0 || score > 1) {
    throw new ValidationError('visualParity.score', score, 'must be a finite number in 0..1');
  }

  const rawMismatches = record.mismatches;
  if (!Array.isArray(rawMismatches)) {
    throw new ValidationError('visualParity.mismatches', rawMismatches, 'must be an array');
  }
  const mismatches = rawMismatches.map((entry, index) => validateMismatch(entry, index));

  return { widths, score, mismatches };
}
