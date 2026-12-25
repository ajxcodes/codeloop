/**
 * codeloop - MCP JSON-RPC 2.0 protocol handler (issue #607)
 *
 * Pure request/response mapping: initialize, ping, tools/list and tools/call.
 * Tool calls build a child CLI invocation, run it through the injected runner,
 * and return the child's stdout verbatim in `content[0].text` so JSON
 * consumers parse exactly the CLI JSON document.
 */

import * as path from 'node:path';
import {
  CLI_VERSION,
  MCP_PROTOCOL_VERSION,
  MCP_SERVER_NAME,
  MCP_TOOL_DEFINITIONS
} from '../../domain';
import {
  buildToolInvocation,
  listMcpTools,
  validateToolArguments
} from './tool-catalog';
import type { InvokeCliOptions, InvokeCliResult } from './runner';

export type McpJsonRpcId = string | number | null;

export interface McpJsonRpcError {
  readonly code: number;
  readonly message: string;
}

export interface McpJsonRpcResponse {
  readonly jsonrpc: '2.0';
  readonly id: McpJsonRpcId;
  readonly result?: unknown;
  readonly error?: McpJsonRpcError;
}

export interface McpProtocolDependencies {
  readonly invoke: (options: InvokeCliOptions) => Promise<InvokeCliResult>;
  readonly defaultWorkspace?: string;
  readonly defaultConfigPath?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
}

function errorResponse(
  id: McpJsonRpcId,
  code: number,
  message: string
): McpJsonRpcResponse {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function response(
  id: McpJsonRpcId,
  result: unknown
): McpJsonRpcResponse {
  return { jsonrpc: '2.0', id, result };
}

/**
 * Handles one parsed JSON-RPC 2.0 message.
 *
 * Returns `null` for notifications (messages without an `id`), which never
 * receive a response. Requests with an invalid envelope, unknown method,
 * unknown tool, or invalid tool arguments receive the matching JSON-RPC error.
 */
export async function handleMcpMessage(
  message: unknown,
  deps: McpProtocolDependencies
): Promise<McpJsonRpcResponse | null> {
  if (typeof message !== 'object' || message === null || Array.isArray(message)) {
    return errorResponse(null, -32600, 'Invalid Request');
  }

  const envelope = message as Record<string, unknown>;
  const hasId =
    Object.prototype.hasOwnProperty.call(envelope, 'id') && envelope.id !== undefined;
  const rawId = envelope.id;
  const validId =
    rawId === null || typeof rawId === 'string' || typeof rawId === 'number';
  const id: McpJsonRpcId = hasId && validId ? (rawId as McpJsonRpcId) : null;

  if (
    envelope.jsonrpc !== '2.0' ||
    typeof envelope.method !== 'string' ||
    (hasId && !validId)
  ) {
    return errorResponse(id, -32600, 'Invalid Request');
  }

  // Every notification (including `notifications/initialized`) is silent.
  if (!hasId) {
    return null;
  }

  const method = envelope.method;
  if (method === 'notifications/initialized') {
    return null;
  }

  switch (method) {
    case 'initialize':
      return response(id, {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: MCP_SERVER_NAME, version: CLI_VERSION }
      });

    case 'ping':
      return response(id, {});

    case 'tools/list':
      return response(id, { tools: listMcpTools() });

    case 'tools/call': {
      const params = envelope.params;
      if (typeof params !== 'object' || params === null || Array.isArray(params)) {
        return errorResponse(id, -32602, 'Invalid params: tools/call requires an object.');
      }
      const call = params as Record<string, unknown>;
      if (typeof call.name !== 'string' || call.name.length === 0) {
        return errorResponse(id, -32602, 'Invalid params: tools/call requires a tool name.');
      }
      const tool = MCP_TOOL_DEFINITIONS.find((candidate) => candidate.name === call.name);
      if (!tool) {
        return errorResponse(id, -32602, `Unknown tool '${call.name}'.`);
      }

      const validation = validateToolArguments(tool, call.arguments);
      if (!validation.ok) {
        return errorResponse(id, -32602, validation.error);
      }

      const invocation = buildToolInvocation(tool, validation.args, {
        workspace: deps.defaultWorkspace,
        config: deps.defaultConfigPath
      });
      const env = deps.env ?? process.env;
      const baseCwd = deps.cwd ?? process.cwd();
      const requestedWorkspace = validation.args.workspace;
      const cwd =
        typeof requestedWorkspace === 'string'
          ? path.resolve(baseCwd, requestedWorkspace)
          : deps.defaultWorkspace
            ? path.resolve(baseCwd, deps.defaultWorkspace)
            : baseCwd;

      let cliResult: InvokeCliResult;
      try {
        cliResult = await deps.invoke({
          argv: invocation.argv,
          cwd,
          env,
          stdinText: invocation.stdinText
        });
      } catch (err: unknown) {
        cliResult = {
          code: 1,
          stdout: '',
          stderr: err instanceof Error ? err.message : String(err)
        };
      }

      const content: Array<{ type: 'text'; text: string }> = [
        { type: 'text', text: cliResult.stdout }
      ];
      if (cliResult.stderr.trim().length > 0) {
        content.push({ type: 'text', text: cliResult.stderr });
      }
      return response(id, {
        content,
        isError: cliResult.code !== 0
      });
    }

    default:
      return errorResponse(id, -32601, `Method not found: ${method}`);
  }
}
