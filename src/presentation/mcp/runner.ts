/**
 * codeloop - MCP child CLI runner (issue #607)
 *
 * Spawns the worktree's own `bin/codeloop.js` as a child process with an argv
 * array (never a shell), inheriting the server's environment so `AGY_SUBAGENT`
 * and every other guardrail reach the real CLI unchanged.
 */

import { spawn } from 'node:child_process';
import * as path from 'node:path';

export interface InvokeCliOptions {
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly stdinText?: string;
}

export interface InvokeCliResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** From `dist/presentation/mcp/runner.js` to `<package root>/bin/codeloop.js`. */
export const LAUNCHER_PATH = path.resolve(__dirname, '../../../bin/codeloop.js');

export function invokeCli(options: InvokeCliOptions): Promise<InvokeCliResult> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: InvokeCliResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(process.execPath, [LAUNCHER_PATH, ...options.argv], {
        cwd: options.cwd,
        env: options.env ?? process.env,
        stdio: ['pipe', 'pipe', 'pipe']
      });
    } catch (err: unknown) {
      finish({
        code: 1,
        stdout: '',
        stderr: err instanceof Error ? err.message : String(err)
      });
      return;
    }

    let stdout = '';
    let stderr = '';

    if (child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk;
      });
    }
    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk;
      });
    }
    if (child.stdin) {
      // A refused child (e.g. the subagent guard) can exit before reading
      // stdin; swallow the broken-pipe error so the protocol loop survives.
      child.stdin.on('error', () => {});
      child.stdin.end(options.stdinText ?? '');
    }

    child.on('error', (err: Error) => {
      finish({ code: 1, stdout: '', stderr: err.message });
    });
    child.on('close', (code: number | null) => {
      finish({ code: code ?? 1, stdout, stderr });
    });
  });
}
