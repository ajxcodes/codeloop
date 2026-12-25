/**
 * codeloop - VisualParityPort (issue #613)
 *
 * Capture and image-reading port for the optional visual-parity gate check.
 * The application layer orchestrates; infrastructure owns I/O and PNG decode.
 */

import type { RgbaImage } from '../domain';

export interface VisualParityCaptureRequest {
  /** Rendered capture command; `{output}` remains for the adapter. */
  readonly command: string;
  readonly width: number;
  readonly height: number;
  readonly url: string;
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface VisualParityCaptureResult {
  readonly ok: boolean;
  readonly image: RgbaImage | null;
  readonly error: string | null;
  readonly durationMs: number;
}

export interface VisualParityPort {
  captureAtWidth(request: VisualParityCaptureRequest): Promise<VisualParityCaptureResult>;
  readImage(filePath: string): Promise<RgbaImage | null> | RgbaImage | null;
}
