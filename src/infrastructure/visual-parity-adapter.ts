/**
 * codeloop - FileVisualParityAdapter (issue #613)
 *
 * Captures screenshots through the shared CommandExecutorPort into a unique
 * temp directory, decodes the PNG in memory, and guarantees temp cleanup.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { shellQuote, type RgbaImage } from '../domain';
import type {
  CommandExecutorPort
} from '../ports';
import type {
  VisualParityCaptureRequest,
  VisualParityCaptureResult,
  VisualParityPort
} from '../ports';
import { ProcessCommandExecutor } from './process-command-executor';
import { decodePng } from './png-decoder';

export class FileVisualParityAdapter implements VisualParityPort {
  private readonly commandExecutor: CommandExecutorPort;

  constructor(commandExecutor?: CommandExecutorPort) {
    this.commandExecutor = commandExecutor ?? new ProcessCommandExecutor();
  }

  public async captureAtWidth(
    request: VisualParityCaptureRequest
  ): Promise<VisualParityCaptureResult> {
    const startedAt = Date.now();
    let tempDir: string | null = null;
    try {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-visual-parity-'));
      const outputPath = path.join(tempDir, 'capture.png');
      const command = request.command.replace(/\{output\}/g, () => shellQuote(outputPath));
      const execResult = await this.commandExecutor.execute(command, {
        cwd: request.cwd,
        timeoutMs: request.timeoutMs,
        ...(request.env !== undefined ? { env: request.env } : {})
      });
      const durationMs =
        typeof execResult.durationMs === 'number'
          ? execResult.durationMs
          : Date.now() - startedAt;

      if (execResult.timedOut) {
        return {
          ok: false,
          image: null,
          error: `capture timed out after ${request.timeoutMs}ms`,
          durationMs
        };
      }
      if (execResult.exitCode !== 0) {
        const detail = (execResult.stderr || execResult.combinedOutput || '')
          .trim()
          .slice(0, 200);
        return {
          ok: false,
          image: null,
          error: `capture exited with code ${execResult.exitCode}${detail ? `: ${detail}` : ''}`,
          durationMs
        };
      }
      if (!fs.existsSync(outputPath)) {
        return {
          ok: false,
          image: null,
          error: `capture produced no screenshot at ${outputPath}`,
          durationMs
        };
      }
      const image = decodePng(fs.readFileSync(outputPath));
      if (image === null) {
        return {
          ok: false,
          image: null,
          error: 'capture produced an undecodable PNG',
          durationMs
        };
      }
      return { ok: true, image, error: null, durationMs };
    } catch (err: unknown) {
      return {
        ok: false,
        image: null,
        error: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - startedAt
      };
    } finally {
      if (tempDir !== null) {
        try {
          fs.rmSync(tempDir, { recursive: true, force: true });
        } catch {
          // Best effort cleanup; never mask the capture result.
        }
      }
    }
  }

  public readImage(filePath: string): RgbaImage | null {
    try {
      return decodePng(fs.readFileSync(filePath));
    } catch {
      return null;
    }
  }
}
