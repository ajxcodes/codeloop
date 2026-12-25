# CodeLoop MCP Server (`codeloop mcp`)

`codeloop mcp` is a stdio [Model Context Protocol](https://modelcontextprotocol.io) server that exposes the CodeLoop control surface as JSON-schema'd tools. Any MCP client or agent — including CodeDeck (see [`ajxcodes/projects#19`](https://github.com/ajxcodes/projects/issues/19)) — can drive CodeLoop without the skill file.

The server is the contract for the CodeDeck `AgentAdapter`; see [CodeDeck `AgentAdapter` Contract](#codedeck-agentadapter-contract-ajxcodesprojects19) below.

## Launch

```bash
codeloop mcp [--workspace <dir>] [--config <path>]
```

- `--workspace <dir>` binds both the server's default working directory and the child CLI invocations to `<dir>` (defaults to the current directory).
- `--config <path>` supplies the default configuration file for child CLI invocations.
- `codeloop mcp` itself refuses `--json` and `--dry-run`: stdout is a JSON-RPC stream, not a single `--json` command document, and each tool forwards its own `dryRun` flag to the child CLI.

### Stdio transport and framing

- Transport is stdio only for the first contract (a local socket transport for CodeDeck is deferred).
- Messages are newline-delimited JSON-RPC 2.0 objects, one per line.
- **stdout is reserved for protocol frames.** No logs, banners, or human prose are written to stdout.
- Blank lines are ignored.
- On stdin EOF the server drains every queued request and exits `0`.
- Diagnostics, if any, belong on stderr, never stdout.

## Lifecycle

The server handles the standard MCP JSON-RPC lifecycle:

| Request / notification | Behavior |
|---|---|
| `initialize` | Returns `protocolVersion: "2024-11-05"`, `capabilities: { tools: {} }`, and `serverInfo: { name: "codeloop", version: <CLI version> }` |
| `notifications/initialized` | Notification; produces no response |
| `ping` | Returns `{}` |
| `tools/list` | Returns the seven tool descriptors and their generated JSON-Schema `inputSchema` |
| `tools/call` | Validates `params.name` and `params.arguments`, spawns the child CLI, and returns a `CallToolResult` |
| any notification (no `id`) | Produces no response |

Example session (newline-delimited frames):

```json
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"codedeck","version":"1"}}}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"tools/list"}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"next","arguments":{"issue":607}}}
```

## Tools

Every tool spawns the worktree's own CLI as a child process with an argv array (never a shell) and always appends `--json`. `content[0].text` is therefore the child's stdout verbatim — the same JSON document `codeloop <command> --json` prints. No tool accepts arbitrary argv or a positional action.

| MCP tool | CLI equivalent | Read-only | Exposed options (JSON property -> CLI flag) |
|---|---|---|---|
| `next` | `codeloop next --json` | No (records context fields; `dryRun` simulates) | `issue` -> `--issue`, `workspace` -> `--workspace`, `config` -> `--config`, `dryRun` -> `--dry-run`, `simple` -> `--simple`, `restart` -> `--restart`, `skipDiscovery` -> `--skip-discovery` |
| `status` | `codeloop status --json` | Yes | `issue` -> `--issue`, `workspace` -> `--workspace`, `config` -> `--config`, `simple` -> `--simple` |
| `branch-info` | `codeloop branch-info --json` | Yes | `issue` -> `--issue`, `workspace` -> `--workspace`, `config` -> `--config` |
| `triage-list` | bare `codeloop triage --json` (read-only list mode) | Yes | `issue` -> `--issue`, `workspace` -> `--workspace`, `config` -> `--config` |
| `gate-report` | `codeloop gate-report --json` | No | `issue`, `workspace`, `config`, `dryRun`, `report` -> `--report-stdin` (inline payload over child stdin), `reportFile` -> `--report-file` |
| `review` | `codeloop review --json` | No | `issue`, `workspace`, `config`, `dryRun`, `reviewOutput` -> `--review-output`, `verdictFile` -> `--verdict-file`, `critiqueReport` -> `--critique-report` (path only), `baseBranch` -> `--base-branch`, `refute` -> `--refute` (repeatable string array) |
| `deviation` | `codeloop deviation --json` | No | `issue`, `workspace`, `config`, `dryRun`, `deviation` -> `--deviation-stdin` (inline payload over child stdin), `deviationFile` -> `--deviation-file`, `ack` -> `--ack`, `reason` -> `--reason` |

Important mappings:

- `triage-list` invokes **bare** `codeloop triage --json` (read-only list mode). `codeloop triage list` is deliberately rejected by the CLI and is never emitted (issue #534); `triage-list` accepts no action argument.
- `report` and `deviation` carry inline payload text through the child's stdin (`--report-stdin` / `--deviation-stdin`), never through argv.
- `reviewOutput` supplies the verdict block inline through `--review-output`; `refute` repeats `--refute <spec>` once per array item. `critiqueReport` is a path (or `-`), not an inline payload.
- When `workspace` (or `config`) is omitted from tool arguments, the server appends the launch default (`--workspace` from `codeloop mcp --workspace`; `--config` from `codeloop mcp --config`).

## Schema generation and golden fixture

Tool input schemas are **generated from the CLI definitions**, not hand-maintained:

- `src/domain/mcp-contract.ts` defines the seven tools and their options. Every option names an existing `KNOWN_LONG_FLAGS` entry and `src/domain/mcp-contract.ts` exports `buildMcpInputSchema`.
- Each generated schema is `{ type: "object", additionalProperties: false, properties: { ... } }`. Every property carries its JSON type, description, and a non-standard `"x-cli-flag"` extension naming the CLI long flag it maps to. No property is required.
- `src/presentation/mcp/tool-catalog.ts` exports `listMcpTools()`, `validateToolArguments`, `buildToolInvocation`, and `MCP_UNEXPOSED_CLI_FLAGS` (every known long flag not exposed by any tool schema; all short flags are separately unexposed).
- `tests/presentation/mcp-tool-schema-contract.test.ts` pins that schema flags plus unexposed flags classify every `KNOWN_CLI_FLAGS` entry exactly (disjoint, no omissions), that every generated sample argv parses with zero `unknownFlags`, and that the committed golden fixture `tests/fixtures/mcp-tool-schemas.json` matches the generated catalog.
- Adding, removing, or renaming a CLI flag without updating the MCP contract/classification/fixture fails the contract test.

## Result and error semantics

Successful `tools/call` result shape:

```json
{
  "content": [
    { "type": "text", "text": "<verbatim child CLI stdout>" },
    { "type": "text", "text": "<child CLI stderr, only when non-empty>" }
  ],
  "isError": false
}
```

- `content[0].text` is always the verbatim child CLI stdout. Consumers parse it as JSON for successful JSON-emitting commands.
- A non-empty child stderr adds a second text item; it never replaces stdout.
- A non-zero child exit code sets `isError: true`. This includes CLI refusals (guardrails, stale build, invalid input) and command failures; the refusal text is preserved in the content items.
- Unknown properties, non-object arguments, and wrong JSON types are rejected **before** spawning the CLI, with JSON-RPC error `-32602` (no state mutation).

JSON-RPC errors:

| Code | Meaning |
|---|---|
| `-32700` | Parse error (malformed JSON line); response `id` is `null` |
| `-32600` | Invalid Request (malformed JSON-RPC 2.0 envelope) |
| `-32601` | Method not found (unknown method with an `id`) |
| `-32602` | Invalid params (unknown tool, missing/invalid arguments, unknown property, wrong type) |
| `-32603` | Internal error |

## Guardrails

- Child processes inherit the server's environment unchanged. `AGY_SUBAGENT=1` therefore propagates to every child CLI invocation.
- In a dispatched subagent session (`AGY_SUBAGENT=1`), filing tools `gate-report`, `review`, and `deviation` refuse with the CLI's `Subagents are not permitted` refusal; the MCP result has `isError: true`, carries that refusal text, and leaves the checkpoint tree unchanged.
- Read-only tools (`next`, `status`, `branch-info`, `triage-list`) remain available to a subagent under the same environment.
- There is **no** `transition` (or any stage-advancing) tool. Stage transitions remain orchestrator/root-only CLI operations; calling unknown tool `transition` returns JSON-RPC error `-32602`.
- `codeloop mcp` is not itself a state-mutating command: it never mutates state and delegates every invocation to the child CLI, where the per-command `AGY_SUBAGENT` guard (including `gate-report`, `review`, `deviation`) is enforced. The child CLI stdout/JSON is the source of truth — the MCP layer does not reimplement or reinterpret any command.

## CodeDeck `AgentAdapter` Contract (ajxcodes/projects#19)

This document is the contract CodeDeck's `AgentAdapter` consumes (`ajxcodes/projects#19`). The adapter must:

1. **Launch per workspace**: spawn `codeloop mcp --workspace <workspace-dir>` for the workspace it is driving. Keep the process alive for the session and preserve its environment (`AGY_SUBAGENT` must reach the server so dispatched-subagent refusals are enforced).
2. **Handshake**: send `initialize`, then `notifications/initialized`, then `tools/list` before issuing calls.
3. **Map adapter operations to tools**:

   | `AgentAdapter` operation | MCP tool |
   |---|---|
   | Next directive | `next` |
   | Pipeline status | `status` |
   | Branch / PR target info | `branch-info` |
   | PR comment triage listing | `triage-list` |
   | File gate evidence | `gate-report` |
   | File review verdict | `review` |
   | File or acknowledge plan deviation | `deviation` |

4. **Parse results**: read `result.content[0].text` as JSON for successful commands. Treat stderr as a secondary text item, never as the primary payload.
5. **Treat refusals as refusals**: when `result.isError` is `true`, surface the refusal message to the caller as a tool refusal — not as a transport/protocol failure. Reserve JSON-RPC `error` for protocol/validation failures such as unknown tool or invalid arguments.
6. **Never route stage transitions through MCP**: `transition` is orchestrator-only and is not exposed.
7. **Transport scope**: stdio is the contract today. A local socket transport for CodeDeck is deferred and is not part of this contract.
