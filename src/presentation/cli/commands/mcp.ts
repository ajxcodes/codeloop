import * as path from 'node:path';
import { EXIT_CODE_SUCCESS } from '../../../domain';
import { runMcpServer } from '../../mcp';
import type { CliCommandContext } from '../context';

/**
 * `codeloop mcp` handler (issue #607).
 *
 * Runs the stdio MCP server until stdin reaches EOF and its queued calls drain,
 * then returns success. The CLI's capability gate has already refused
 * `--json`/`--dry-run` for this command; the server's own frames are JSON-RPC.
 */
export async function runMcpCommand(cliContext: CliCommandContext): Promise<number> {
  const { options, lifecycleWorkspaceDir } = cliContext;
  await runMcpServer({
    input: process.stdin,
    output: process.stdout,
    defaultWorkspace: lifecycleWorkspaceDir,
    defaultConfigPath: options.configPath ? path.resolve(options.configPath) : undefined,
    env: process.env,
    cwd: process.cwd()
  });
  return EXIT_CODE_SUCCESS;
}
