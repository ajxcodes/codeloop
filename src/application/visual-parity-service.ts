/**
 * codeloop - VisualParityService (Application Layer, issue #613)
 *
 * Optional visual-parity evaluation for the Quality Gate. Skips disabled
 * configuration and non-UI changes with zero port calls; otherwise captures
 * each configured width in the task worktree, compares against the committed
 * baseline PNG, and returns evidence with the worst-width score.
 */

import {
  VISUAL_PARITY_VIEWPORT_HEIGHT,
  composeVisualParityEvidence,
  diffRgbaImages,
  isUiRelevantChange,
  resolveVisualParitySettings,
  type RgbaImage,
  type VisualParityEvidence,
  type VisualParityMismatch,
  type VisualParitySpec,
  type VisualParityWidthSample
} from '../domain';
import type { CodeLoopConfig, VisualParityPort } from '../ports';

export interface VisualParityEvaluateParams {
  readonly spec: VisualParitySpec;
  readonly config?: CodeLoopConfig;
  readonly changedFiles: readonly string[];
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export type VisualParitySkippedReason = 'disabled' | 'non-ui-change';

export type VisualParityEvaluation =
  | {
      readonly status: 'skipped';
      readonly reason: VisualParitySkippedReason;
    }
  | {
      readonly status: 'evaluated';
      readonly evidence: VisualParityEvidence;
      readonly passed: boolean;
      readonly threshold: number;
      readonly durationMs: number;
    };

/** Renders one width's capture command, leaving `{output}` for the adapter. */
export function renderVisualParityCaptureCommand(
  template: string,
  width: number,
  height: number,
  url: string,
  env?: Readonly<Record<string, string | undefined>>
): string {
  return template
    .replace(/\{width\}/g, String(width))
    .replace(/\{height\}/g, String(height))
    .replace(/\{url\}/g, url)
    .replace(/\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => {
      const value = env?.[name];
      return value === undefined ? '' : value;
    });
}

export class VisualParityService {
  private readonly visualParityPort: VisualParityPort;

  constructor(visualParityPort: VisualParityPort) {
    this.visualParityPort = visualParityPort;
  }

  public async evaluate(
    params: VisualParityEvaluateParams
  ): Promise<VisualParityEvaluation> {
    const settings = resolveVisualParitySettings(params.config);
    if (!settings.enabled) {
      return { status: 'skipped', reason: 'disabled' };
    }
    if (!isUiRelevantChange(params.changedFiles)) {
      return { status: 'skipped', reason: 'non-ui-change' };
    }

    const baselineDir = params.spec.baselineDir ?? settings.baselineDir;
    const widths = params.spec.widths;
    const height = VISUAL_PARITY_VIEWPORT_HEIGHT;
    const configuredCaptureMs = settings.captureTimeoutSeconds * 1000;
    const captureTimeoutMs =
      params.timeoutMs > 0
        ? Math.min(params.timeoutMs, configuredCaptureMs)
        : configuredCaptureMs;

    const samples: VisualParityWidthSample[] = [];
    let durationMs = 0;

    for (const width of widths) {
      const command = renderVisualParityCaptureCommand(
        settings.captureCommand,
        width,
        height,
        params.spec.url,
        params.env
      );

      let captured: RgbaImage | null = null;
      try {
        const captureResult = await this.visualParityPort.captureAtWidth({
          command,
          width,
          height,
          url: params.spec.url,
          cwd: params.cwd,
          timeoutMs: captureTimeoutMs,
          ...(params.env !== undefined ? { env: params.env } : {})
        });
        durationMs += captureResult.durationMs;
        if (captureResult.ok && captureResult.image !== null) {
          captured = captureResult.image;
        }
      } catch {
        captured = null;
      }

      if (captured === null) {
        samples.push({
          width,
          score: 0,
          mismatches: [
            {
              width,
              x: 0,
              y: 0,
              regionWidth: width,
              regionHeight: height,
              difference: 1,
              kind: 'capture-failed'
            }
          ]
        });
        continue;
      }

      const baselinePath = `${baselineDir.replace(/[\\/]+$/, '')}/baseline-${width}.png`;
      let baseline: RgbaImage | null;
      try {
        baseline = await this.visualParityPort.readImage(baselinePath);
      } catch {
        baseline = null;
      }

      if (baseline === null) {
        samples.push({
          width,
          score: 0,
          mismatches: [
            {
              width,
              x: 0,
              y: 0,
              regionWidth: width,
              regionHeight: height,
              difference: 1,
              kind: 'missing-baseline'
            }
          ]
        });
        continue;
      }

      const diff = diffRgbaImages(baseline, captured);
      if (baseline.width !== captured.width || baseline.height !== captured.height) {
        const region = diff.regions[0] ?? {
          x: 0,
          y: 0,
          width: Math.max(baseline.width, captured.width),
          height: Math.max(baseline.height, captured.height),
          difference: 1
        };
        const mismatch: VisualParityMismatch = {
          width,
          x: region.x,
          y: region.y,
          regionWidth: region.width,
          regionHeight: region.height,
          difference: region.difference,
          kind: 'size-mismatch'
        };
        samples.push({ width, score: 0, mismatches: [mismatch] });
        continue;
      }

      samples.push({
        width,
        score: diff.score,
        mismatches: diff.regions.map((region) => ({
          width,
          x: region.x,
          y: region.y,
          regionWidth: region.width,
          regionHeight: region.height,
          difference: region.difference,
          kind: 'pixel-diff'
        }))
      });
    }

    const evidence = composeVisualParityEvidence(samples);
    const threshold = settings.threshold;
    return {
      status: 'evaluated',
      evidence,
      passed: evidence.score >= threshold,
      threshold,
      durationMs
    };
  }
}
