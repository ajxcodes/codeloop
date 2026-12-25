/**
 * codeloop - MCP server contract (issue #607)
 *
 * Pure, I/O-free tool definitions for `codeloop mcp`. The input schemas are
 * generated from these definitions, and every option points at an existing
 * CLI long flag, so the MCP surface cannot drift from the CLI flag vocabulary
 * without the contract test failing.
 *
 * The server itself never mutates state: each tool spawns the worktree's own
 * CLI with inherited environment, so the CLI's `AGY_SUBAGENT` guard and stale
 * build guard still apply to every invocation.
 */

import {
  COMMAND_BRANCH_INFO,
  COMMAND_DEVIATION,
  COMMAND_GATE_REPORT,
  COMMAND_NEXT,
  COMMAND_REVIEW,
  COMMAND_STATUS,
  COMMAND_TRIAGE,
  FLAG_ACK,
  FLAG_CONFIG,
  FLAG_CRITIQUE_REPORT,
  FLAG_DEVIATION_FILE,
  FLAG_DEVIATION_STDIN,
  FLAG_DRY_RUN,
  FLAG_ISSUE,
  FLAG_REASON,
  FLAG_REFUTE,
  FLAG_REPORT_FILE,
  FLAG_REPORT_STDIN,
  FLAG_REVIEW_OUTPUT,
  FLAG_SIMPLE,
  FLAG_VERDICT_FILE
} from './cli-contract';

export const MCP_SERVER_NAME = 'codeloop' as const;

export const MCP_PROTOCOL_VERSION = '2024-11-05' as const;

export type McpOptionKind = 'boolean' | 'string' | 'integer' | 'string[]';

export interface McpOptionDefinition {
  /** JSON-Schema property name exposed by the MCP tool. */
  readonly property: string;
  /** CLI long flag (must be in KNOWN_LONG_FLAGS). */
  readonly flag: string;
  readonly kind: McpOptionKind;
  readonly description: string;
  /** `stdin` forwards a flag that reads its payload from child stdin. */
  readonly placement?: 'argv' | 'stdin';
}

export interface McpToolDefinition {
  readonly name: string;
  readonly description: string;
  /** CLI argv prefix, e.g. ['next'], ['gate-report'], ['triage']. */
  readonly cliArgs: readonly string[];
  readonly options: readonly McpOptionDefinition[];
  readonly readOnly: boolean;
}

const WORKSPACE_OPTION: McpOptionDefinition = {
  property: 'workspace',
  flag: '--workspace',
  kind: 'string',
  description: 'Workspace directory to bind the CLI invocation to.'
};

const CONFIG_OPTION: McpOptionDefinition = {
  property: 'config',
  flag: FLAG_CONFIG,
  kind: 'string',
  description: 'Path to a custom .agyloop.json configuration file.'
};

const ISSUE_OPTION: McpOptionDefinition = {
  property: 'issue',
  flag: FLAG_ISSUE,
  kind: 'integer',
  description: 'Positive GitHub issue number associated with the task.'
};

const DRY_RUN_OPTION: McpOptionDefinition = {
  property: 'dryRun',
  flag: FLAG_DRY_RUN,
  kind: 'boolean',
  description: 'Simulate the command and report suppressed writes without changing state.'
};

function defineOption(option: McpOptionDefinition): McpOptionDefinition {
  return Object.freeze(option);
}

/** The seven tools exposed on stdio. `transition` is deliberately absent. */
export const MCP_TOOL_DEFINITIONS: readonly McpToolDefinition[] = Object.freeze([
  Object.freeze({
    name: 'next',
    description:
      'Inspect state and return the next CodeLoop directive (same JSON as `codeloop next --json`).',
    cliArgs: Object.freeze([COMMAND_NEXT]),
    readOnly: false,
    options: Object.freeze([
      ISSUE_OPTION,
      WORKSPACE_OPTION,
      CONFIG_OPTION,
      DRY_RUN_OPTION,
      defineOption({
        property: 'simple',
        flag: FLAG_SIMPLE,
        kind: 'boolean',
        description: 'Use the plain-language 4-step view (Study, Build, Check, Ready).'
      }),
      defineOption({
        property: 'restart',
        flag: '--restart',
        kind: 'boolean',
        description: 'Reset a COMPLETED checkpoint and re-open it at DISCOVERY or TRIAGE.'
      }),
      defineOption({
        property: 'skipDiscovery',
        flag: '--skip-discovery',
        kind: 'boolean',
        description: 'Explicitly bypass the DISCOVERY RCA park.'
      })
    ])
  }),
  Object.freeze({
    name: 'status',
    description: 'Read pipeline status, active tasks, and checkpoint history (`codeloop status --json`).',
    cliArgs: Object.freeze([COMMAND_STATUS]),
    readOnly: true,
    options: Object.freeze([
      ISSUE_OPTION,
      WORKSPACE_OPTION,
      CONFIG_OPTION,
      defineOption({
        property: 'simple',
        flag: FLAG_SIMPLE,
        kind: 'boolean',
        description: 'Use the plain-language 4-step view (Study, Build, Check, Ready).'
      })
    ])
  }),
  Object.freeze({
    name: 'branch-info',
    description:
      'Read base collector branch, active task branch, and PR target (`codeloop branch-info --json`).',
    cliArgs: Object.freeze([COMMAND_BRANCH_INFO]),
    readOnly: true,
    options: Object.freeze([ISSUE_OPTION, WORKSPACE_OPTION, CONFIG_OPTION])
  }),
  Object.freeze({
    name: 'triage-list',
    description:
      'Read-only PR comment triage listing using bare `codeloop triage` list mode (never `triage list`).',
    cliArgs: Object.freeze([COMMAND_TRIAGE]),
    readOnly: true,
    options: Object.freeze([ISSUE_OPTION, WORKSPACE_OPTION, CONFIG_OPTION])
  }),
  Object.freeze({
    name: 'gate-report',
    description:
      'File a dispatched Quality Gate subagent GATE_REPORT_JSON evidence block (`codeloop gate-report --json`).',
    cliArgs: Object.freeze([COMMAND_GATE_REPORT]),
    readOnly: false,
    options: Object.freeze([
      ISSUE_OPTION,
      WORKSPACE_OPTION,
      CONFIG_OPTION,
      DRY_RUN_OPTION,
      defineOption({
        property: 'report',
        flag: FLAG_REPORT_STDIN,
        kind: 'string',
        description: 'GATE_REPORT_JSON block passed inline via child stdin (--report-stdin).',
        placement: 'stdin'
      }),
      defineOption({
        property: 'reportFile',
        flag: FLAG_REPORT_FILE,
        kind: 'string',
        description: 'Path to a file containing the GATE_REPORT_JSON block (or "-" for stdin).'
      })
    ])
  }),
  Object.freeze({
    name: 'review',
    description:
      'Record an AI Reviewer verdict and run the review gate (`codeloop review --json`).',
    cliArgs: Object.freeze([COMMAND_REVIEW]),
    readOnly: false,
    options: Object.freeze([
      ISSUE_OPTION,
      WORKSPACE_OPTION,
      CONFIG_OPTION,
      DRY_RUN_OPTION,
      defineOption({
        property: 'reviewOutput',
        flag: FLAG_REVIEW_OUTPUT,
        kind: 'string',
        description: 'Reviewer verdict block supplied inline (--review-output).'
      }),
      defineOption({
        property: 'verdictFile',
        flag: FLAG_VERDICT_FILE,
        kind: 'string',
        description: 'Path to a file containing the reviewer verdict block (or "-" for stdin).'
      }),
      defineOption({
        property: 'critiqueReport',
        flag: FLAG_CRITIQUE_REPORT,
        kind: 'string',
        description: 'Path to a critique CLI JSON report to cross-check the verdict against.'
      }),
      defineOption({
        property: 'baseBranch',
        flag: '--base-branch',
        kind: 'string',
        description: 'Explicit base branch for the review diff.'
      }),
      defineOption({
        property: 'refute',
        flag: FLAG_REFUTE,
        kind: 'string[]',
        description: 'Repeatable FindingRefutation specs (<path>:<line>[#<severity>]=<reason>).'
      })
    ])
  }),
  Object.freeze({
    name: 'deviation',
    description:
      'File, list, or acknowledge plan deviations (`codeloop deviation --json`).',
    cliArgs: Object.freeze([COMMAND_DEVIATION]),
    readOnly: false,
    options: Object.freeze([
      ISSUE_OPTION,
      WORKSPACE_OPTION,
      CONFIG_OPTION,
      DRY_RUN_OPTION,
      defineOption({
        property: 'deviation',
        flag: FLAG_DEVIATION_STDIN,
        kind: 'string',
        description: 'PLAN_DEVIATION block passed inline via child stdin (--deviation-stdin).',
        placement: 'stdin'
      }),
      defineOption({
        property: 'deviationFile',
        flag: FLAG_DEVIATION_FILE,
        kind: 'string',
        description: 'Path to a file containing a PLAN_DEVIATION block (or "-" for stdin).'
      }),
      defineOption({
        property: 'ack',
        flag: FLAG_ACK,
        kind: 'string',
        description: 'Recorded deviation id to acknowledge.'
      }),
      defineOption({
        property: 'reason',
        flag: FLAG_REASON,
        kind: 'string',
        description: 'Mandatory reason when acknowledging a deviation.'
      })
    ])
  })
]);

/** Builds the JSON-Schema input document for one tool definition. */
export function buildMcpInputSchema(tool: McpToolDefinition): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  for (const option of tool.options) {
    let schema: Record<string, unknown>;
    switch (option.kind) {
      case 'boolean':
        schema = { type: 'boolean' };
        break;
      case 'string':
        schema = { type: 'string' };
        break;
      case 'integer':
        schema = { type: 'integer' };
        break;
      case 'string[]':
        schema = { type: 'array', items: { type: 'string' } };
        break;
    }
    properties[option.property] = {
      ...schema,
      description: option.description,
      'x-cli-flag': option.flag
    };
  }
  return {
    type: 'object',
    additionalProperties: false,
    properties
  };
}
