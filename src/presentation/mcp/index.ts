/**
 * codeloop - MCP presentation surface (issue #607)
 *
 * Explicit re-exports only: no `export *` in this barrel.
 */

export {
  MCP_UNEXPOSED_CLI_FLAGS,
  MCP_UNEXPOSED_SHORT_FLAGS,
  listMcpTools,
  validateToolArguments,
  buildToolInvocation,
  buildMcpSchemaSnapshot
} from './tool-catalog';
export type {
  McpToolDescriptor,
  McpSchemaSnapshot,
  McpArgumentValue,
  ValidatedMcpArguments,
  InvalidMcpArguments,
  McpArgumentValidation,
  McpInvocationDefaults,
  McpToolInvocation
} from './tool-catalog';

export { LAUNCHER_PATH, invokeCli } from './runner';
export type { InvokeCliOptions, InvokeCliResult } from './runner';

export { handleMcpMessage } from './protocol';
export type {
  McpJsonRpcId,
  McpJsonRpcError,
  McpJsonRpcResponse,
  McpProtocolDependencies
} from './protocol';

export { runMcpServer } from './server';
export type { RunMcpServerOptions } from './server';
