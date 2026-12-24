/**
 * codeloop - MCP stdio server (issue #607)
 *
 * Newline-delimited JSON-RPC 2.0 over stdin/stdout. Stdout is reserved for
 * protocol frames; diagnostics go elsewhere. Incoming lines are queued and
 * handled serially so requests piped before EOF all drain before exit.
 */

import * as readline from 'node:readline';
import { handleMcpMessage } from './protocol';
import { invokeCli } from './runner';

export interface RunMcpServerOptions {
  readonly input?: NodeJS.ReadableStream;
  readonly output?: NodeJS.WritableStream;
  readonly diagnosticStream?: NodeJS.WritableStream;
  readonly defaultWorkspace?: string;
  readonly defaultConfigPath?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
}

export function runMcpServer(options: RunMcpServerOptions = {}): Promise<void> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const deps = {
    invoke: invokeCli,
    defaultWorkspace: options.defaultWorkspace,
    defaultConfigPath: options.defaultConfigPath,
    env: options.env ?? process.env,
    cwd: options.cwd ?? process.cwd()
  };

  const writer = readline.createInterface({
    input,
    crlfDelay: Infinity
  });

  let queue: Promise<void> = Promise.resolve();

  const writeResponse = (payload: unknown): void => {
    output.write(`${JSON.stringify(payload)}\n`);
  };

  const processLine = async (line: string): Promise<void> => {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      return;
    }

    let message: unknown;
    try {
      message = JSON.parse(trimmed);
    } catch {
      writeResponse({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' }
      });
      return;
    }

    let response: unknown;
    try {
      response = await handleMcpMessage(message, deps);
    } catch (err: unknown) {
      const messageText = err instanceof Error ? err.message : String(err);
      options.diagnosticStream?.write(`[mcp] internal error: ${messageText}\n`);
      response = {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32603, message: 'Internal error' }
      };
    }

    if (response !== null && response !== undefined) {
      writeResponse(response);
    }
  };

  return new Promise<void>((resolve) => {
    writer.on('line', (line: string) => {
      queue = queue
        .then(() => processLine(line))
        .catch(() => {
          // Keep draining: one failed write must not wedge the queue.
        });
    });
    writer.on('close', () => {
      queue.then(
        () => resolve(),
        () => resolve()
      );
    });
  });
}
