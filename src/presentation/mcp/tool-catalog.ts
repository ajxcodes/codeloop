/**
 * codeloop - MCP tool catalog (issue #607)
 *
 * Derives the exposed MCP tool list and invocation argv from the pure domain
 * definitions. `MCP_UNEXPOSED_CLI_FLAGS` is an explicit classification of every
 * known CLI long flag that no MCP tool schema exposes, so adding or renaming a
 * CLI flag without updating the MCP surface fails the schema contract test.
 */

import {
  MCP_PROTOCOL_VERSION,
  MCP_SERVER_NAME,
  MCP_TOOL_DEFINITIONS,
  buildMcpInputSchema
} from '../../domain';
import type { McpToolDefinition } from '../../domain';
import { KNOWN_LONG_FLAGS, KNOWN_SHORT_FLAGS } from '../cli-flags';

/**
 * Every known CLI long flag deliberately NOT exposed by an MCP tool schema.
 *
 * These cover mutating stage-transition commands, other-command families
 * (migration, worktree, critique, opencode, phase, release/commit), and
 * transport-level flags (`--json` is appended internally, `--help`/`--version`
 * are not tool inputs). Keep in sync with `KNOWN_LONG_FLAGS`: the contract
 * test asserts that schema flags + this list + short flags partition it.
 */
export const MCP_UNEXPOSED_CLI_FLAGS: readonly string[] = Object.freeze([
  '--add-label',
  '--action',
  '--all',
  '--commit-after',
  '--create-plan-dir',
  '--create-pr',
  '--dest',
  '--digest-file',
  '--answers-file',
  '--answers-stdin',
  '--skip-interview',
  '--feedback',
  '--force',
  '--help',
  '--ingest-source',
  '--ingest-status',
  '--issues',
  '--json',
  '--keep-source',
  '--keep-worktree',
  '--keep-worktrees',
  '--map-label',
  '--message',
  '--message-file',
  '--milestone',
  '--mode',
  '--model',
  '--no-comments',
  '--no-ingest',
  '--no-quarantine',
  '--no-signal-abort',
  '--no-sync',
  '--no-worktree',
  '--notes',
  '--out',
  '--plan-dir',
  '--plan-path',
  '--plans-dir',
  '--prune-stale',
  '--quarantine',
  '--refresh',
  '--retry-after',
  '--rewrite-ref',
  '--signal-abort',
  '--source',
  '--staged',
  '--step',
  '--subagents',
  '--title',
  '--type',
  '--usage-file',
  '--verdict-stdin',
  '--version',
  '--workspace-dir',
  '--worktree',
  '--yes',
  '--yolo',
  '--clean-room',
  '--clean-room-allow',
  '--clean-room-forbid'
]);

/** Every known short flag is unexposed: MCP tools have no short-flag surface. */
export const MCP_UNEXPOSED_SHORT_FLAGS: readonly string[] = Object.freeze([
  '-h',
  '-v',
  '-y',
  '-s',
  '-f',
  '-m',
  '-i',
  '-d'
]);

export interface McpToolDescriptor {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

export interface McpSchemaSnapshot {
  readonly serverName: string;
  readonly protocolVersion: string;
  readonly tools: readonly (McpToolDescriptor & {
    readonly cliArgs: readonly string[];
    readonly readOnly: boolean;
  })[];
  readonly knownLongFlags: readonly string[];
  readonly knownShortFlags: readonly string[];
  readonly unexposedCliFlags: readonly string[];
  readonly unexposedShortFlags: readonly string[];
}

/** The `tools/list` result entries, generated from the domain contract. */
export function listMcpTools(): readonly McpToolDescriptor[] {
  return MCP_TOOL_DEFINITIONS.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: buildMcpInputSchema(tool)
  }));
}

export type McpArgumentValue = string | number | boolean | readonly string[];

export interface ValidatedMcpArguments {
  readonly ok: true;
  readonly args: Readonly<Record<string, McpArgumentValue>>;
}

export interface InvalidMcpArguments {
  readonly ok: false;
  readonly error: string;
}

export type McpArgumentValidation = ValidatedMcpArguments | InvalidMcpArguments;

/**
 * Validates caller-supplied tool arguments against the tool's generated schema.
 *
 * Fail-closed: non-objects (including arrays/null), unknown properties, and
 * values of the wrong JSON type are rejected before any child process spawns.
 */
export function validateToolArguments(
  tool: McpToolDefinition,
  rawArgs: unknown
): McpArgumentValidation {
  if (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs)) {
    return { ok: false, error: `Arguments for tool '${tool.name}' must be a JSON object.` };
  }

  const optionByProperty = new Map(tool.options.map((option) => [option.property, option]));
  const args: Record<string, McpArgumentValue> = {};

  for (const key of Object.keys(rawArgs as Record<string, unknown>)) {
    const option = optionByProperty.get(key);
    if (!option) {
      return {
        ok: false,
        error: `Unknown argument '${key}' for tool '${tool.name}'.`
      };
    }
    const value = (rawArgs as Record<string, unknown>)[key];
    switch (option.kind) {
      case 'boolean':
        if (typeof value !== 'boolean') {
          return {
            ok: false,
            error: `Argument '${key}' for tool '${tool.name}' must be a boolean.`
          };
        }
        break;
      case 'integer':
        if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
          return {
            ok: false,
            error: `Argument '${key}' for tool '${tool.name}' must be an integer.`
          };
        }
        break;
      case 'string':
        if (typeof value !== 'string') {
          return {
            ok: false,
            error: `Argument '${key}' for tool '${tool.name}' must be a string.`
          };
        }
        break;
      case 'string[]':
        if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
          return {
            ok: false,
            error: `Argument '${key}' for tool '${tool.name}' must be an array of strings.`
          };
        }
        break;
    }
    args[key] = value as McpArgumentValue;
  }

  return { ok: true, args };
}

export interface McpInvocationDefaults {
  readonly workspace?: string;
  readonly config?: string;
}

export interface McpToolInvocation {
  readonly argv: readonly string[];
  readonly stdinText: string | undefined;
}

/**
 * Builds the child CLI invocation without shell interpolation.
 *
 * Every invocation carries `--json`, and inline payload options
 * (`--report-stdin`, `--deviation-stdin`) travel on the child's stdin rather
 * than argv. Boolean false omits the flag; arrays repeat the flag per item.
 */
export function buildToolInvocation(
  tool: McpToolDefinition,
  args: Readonly<Record<string, McpArgumentValue>>,
  defaults: McpInvocationDefaults = {}
): McpToolInvocation {
  const argv: string[] = [...tool.cliArgs, '--json'];
  let stdinText: string | undefined;

  for (const option of tool.options) {
    if (!Object.prototype.hasOwnProperty.call(args, option.property)) {
      continue;
    }
    const value = args[option.property];
    if (value === undefined) {
      continue;
    }
    if (option.kind === 'boolean') {
      if (value === true) {
        argv.push(option.flag);
      }
      continue;
    }

    if (option.placement === 'stdin') {
      argv.push(option.flag);
      if (typeof value === 'string') {
        stdinText = value;
      }
      continue;
    }

    if (option.kind === 'string[]') {
      if (Array.isArray(value)) {
        for (const item of value) {
          argv.push(option.flag, String(item));
        }
      }
      continue;
    }

    argv.push(option.flag, String(value));
  }

  if (!Object.prototype.hasOwnProperty.call(args, 'workspace') && defaults.workspace) {
    argv.push('--workspace', defaults.workspace);
  }
  if (!Object.prototype.hasOwnProperty.call(args, 'config') && defaults.config) {
    argv.push('--config', defaults.config);
  }

  return { argv, stdinText };
}

/** Deterministic catalog snapshot pinned by tests/fixtures/mcp-tool-schemas.json. */
export function buildMcpSchemaSnapshot(): McpSchemaSnapshot {
  const descriptors = listMcpTools();
  return {
    serverName: MCP_SERVER_NAME,
    protocolVersion: MCP_PROTOCOL_VERSION,
    tools: MCP_TOOL_DEFINITIONS.map((tool, index) => ({
      ...descriptors[index],
      cliArgs: [...tool.cliArgs],
      readOnly: tool.readOnly
    })),
    knownLongFlags: [...KNOWN_LONG_FLAGS],
    knownShortFlags: [...KNOWN_SHORT_FLAGS],
    unexposedCliFlags: [...MCP_UNEXPOSED_CLI_FLAGS],
    unexposedShortFlags: [...MCP_UNEXPOSED_SHORT_FLAGS]
  };
}
