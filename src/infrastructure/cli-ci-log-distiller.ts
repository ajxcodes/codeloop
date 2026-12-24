/**
 * codeloop - CliCiLogDistiller Infrastructure Adapter (issue #578)
 *
 * Distils a bounded, already-redacted failed CI log with the `ingester` role
 * on the flash tier. The model is invoked through `CommandExecutorPort` with
 * an argv array so the prompt never reaches a shell parser. Never logs the
 * prompt or log contents.
 */

import { CommandExecutorPort, CiLogDistillationRequest, CiLogDistillationResult, CiLogDistillerPort } from '../ports';
import { truncate } from '../domain';
import { ProcessCommandExecutor } from './process-command-executor';

export const CI_DISTILL_TIMEOUT_MS = 60000 as const;

export interface CliCiLogDistillerOptions {
  readonly commandExecutor?: CommandExecutorPort;
  readonly binaryPath?: string;
  readonly timeoutMs?: number;
}

function buildDistillPrompt(request: CiLogDistillationRequest): string {
  return [
    `You are the codeloop '${request.role}' running on tier '${request.tier}'.`,
    `Distil the failed CI check log below into a compact digest of at most ${request.maxDigestBytes} bytes.`,
    'Return exactly these labelled lines:',
    'failure summary: <one line>',
    'suspect file/step: <file:line or CI step>',
    'likely cause: <one line>',
    'classification: flaky | infrastructural',
    '',
    `Check: ${request.check.name}`,
    `URL: ${request.check.url ?? 'none'}`,
    `Conclusion: ${request.check.conclusion}`,
    '',
    'Log:',
    request.log
  ].join('\n');
}

export class CliCiLogDistiller implements CiLogDistillerPort {
  private readonly commandExecutor: CommandExecutorPort;
  private readonly binaryPath: string;
  private readonly timeoutMs: number;

  constructor(options: CliCiLogDistillerOptions = {}) {
    this.commandExecutor = options.commandExecutor ?? new ProcessCommandExecutor();
    this.binaryPath = options.binaryPath ?? 'opencode';
    this.timeoutMs =
      typeof options.timeoutMs === 'number' && options.timeoutMs > 0
        ? options.timeoutMs
        : CI_DISTILL_TIMEOUT_MS;
  }

  public async distil(request: CiLogDistillationRequest): Promise<CiLogDistillationResult> {
    const prompt = buildDistillPrompt(request);
    let result;
    try {
      result = await this.commandExecutor.execute(this.binaryPath, {
        args: ['run', '--standalone', '--auto', '--model', request.model, prompt],
        cwd: request.cwd,
        timeoutMs: this.timeoutMs
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        error: truncate(message || 'CI log distillation execution failed', { max: 200 })
      };
    }

    if (result.timedOut) {
      return { ok: false, error: 'CI log distillation timed out' };
    }
    if (result.exitCode !== 0) {
      const detail =
        typeof result.stderr === 'string' && result.stderr.trim().length > 0
          ? `: ${truncate(result.stderr.trim(), { max: 200 })}`
          : '';
      return {
        ok: false,
        error: `CI log distillation exited with code ${result.exitCode}${detail}`
      };
    }
    const stdout = typeof result.stdout === 'string' ? result.stdout : '';
    if (stdout.trim().length === 0) {
      return { ok: false, error: 'CI log distillation returned an empty digest' };
    }
    const bounded = truncate(stdout, { max: request.maxDigestBytes, trim: true });
    const digest =
      bounded.length > request.maxDigestBytes
        ? bounded.slice(0, request.maxDigestBytes)
        : bounded;
    if (digest.trim().length === 0) {
      return { ok: false, error: 'CI log distillation returned an empty digest' };
    }
    return { ok: true, digest };
  }
}
