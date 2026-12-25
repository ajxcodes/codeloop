/**
 * codeloop - Swarm execution configuration (issue #612)
 *
 * Pure fail-closed validation and resolution of `phase.execution`. Invalid
 * values throw a field-named `ValidationError` before any write.
 */

import { ValidationError } from '../errors';
import {
  DEFAULT_CB_LEASE_TTL_SECONDS,
  DEFAULT_CB_MAX_CONCURRENT_SUBAGENTS,
  DEFAULT_CB_TOKEN_BUDGET_THRESHOLD
} from '../defaults';
import { isPlainObject } from './markdown';
import {
  DEFAULT_SWARM_CHECKPOINT_ROOT,
  DEFAULT_SWARM_EVENTS_FILE,
  DEFAULT_SWARM_HEARTBEAT_SECONDS,
  DEFAULT_SWARM_MAX_CONCURRENT_ISSUES,
  DEFAULT_SWARM_MODE,
  DEFAULT_SWARM_ON_BUDGET_EXHAUSTED,
  SWARM_BUDGET_ACTIONS,
  SWARM_EXECUTION_MODES,
  isSafeSwarmRelativePath,
  type SwarmBudgetAction,
  type SwarmExecutionMode
} from './swarm-constants';

export type { SwarmBudgetAction, SwarmExecutionMode };

export interface SwarmExecutionConfig {
  readonly mode?: SwarmExecutionMode | string;
  readonly maxConcurrentIssues?: number;
  readonly maxConcurrentSubagents?: number;
  readonly tokenBudget?: number | null;
  readonly onBudgetExhausted?: SwarmBudgetAction | string;
  readonly leaseTtlSeconds?: number;
  readonly heartbeatSeconds?: number;
  readonly eventsFile?: string;
  readonly checkpointRoot?: string;
  readonly waves?: readonly (readonly number[])[];
  readonly serialGroups?: readonly (readonly number[])[];
}

export interface ResolvedSwarmExecutionConfig {
  readonly mode: SwarmExecutionMode;
  readonly maxConcurrentIssues: number;
  readonly maxConcurrentSubagents: number;
  readonly tokenBudget: number;
  readonly onBudgetExhausted: SwarmBudgetAction;
  readonly leaseTtlSeconds: number;
  readonly heartbeatSeconds: number;
  readonly eventsFile: string;
  readonly checkpointRoot: string;
  readonly waves: readonly (readonly number[])[];
  readonly serialGroups: readonly (readonly number[])[];
}

export interface SwarmCircuitBreakerConfig {
  readonly maxConcurrentSubagents?: number;
  readonly tokenBudgetThreshold?: number;
  readonly leaseTtlSeconds?: number;
  readonly maxLeaseAbandons?: number;
}

export interface SwarmConfigSource {
  readonly phase?: { readonly execution?: unknown } | null;
  readonly circuitBreakers?: SwarmCircuitBreakerConfig | null;
}

const EXECUTION_KEYS = Object.freeze([
  'mode',
  'maxConcurrentIssues',
  'maxConcurrentSubagents',
  'tokenBudget',
  'onBudgetExhausted',
  'leaseTtlSeconds',
  'heartbeatSeconds',
  'eventsFile',
  'checkpointRoot',
  'waves',
  'serialGroups'
]);

function fail(field: string, value: unknown, reason: string): never {
  throw new ValidationError(field, value, reason);
}

function positiveInteger(field: string, value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    fail(field, value, `${field} must be a positive integer.`);
  }
  return value;
}

function positiveFinite(field: string, value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    fail(field, value, `${field} must be a positive finite number.`);
  }
  return value;
}

function parseIssueGroups(field: string, value: unknown): readonly (readonly number[])[] {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value)) {
    fail(field, value, `${field} must be an array of non-empty issue groups.`);
  }
  const groups = value.map((entry, index) => {
    const path = `${field}[${index}]`;
    if (!Array.isArray(entry) || entry.length === 0) {
      fail(path, entry, `${path} must be a non-empty array of positive integers.`);
    }
    const seen = new Set<number>();
    const numbers = entry.map((item, itemIndex) => {
      const number = positiveInteger(`${path}[${itemIndex}]`, item);
      if (seen.has(number)) {
        fail(`${path}[${itemIndex}]`, item, `Duplicate issue #${number} in ${path}.`);
      }
      seen.add(number);
      return number;
    });
    return Object.freeze(numbers);
  });
  return Object.freeze(groups);
}

/** Validates and resolves a raw `phase.execution` object. */
export function validateSwarmExecutionConfig(
  raw: unknown,
  circuitBreakers?: SwarmCircuitBreakerConfig | null
): ResolvedSwarmExecutionConfig {
  let record: Record<string, unknown>;
  if (raw === undefined || raw === null) {
    record = {};
  } else if (isPlainObject(raw)) {
    record = raw;
  } else {
    fail('phase.execution', raw, 'phase.execution must be a plain object.');
  }

  for (const key of Object.keys(record)) {
    if (!EXECUTION_KEYS.includes(key)) {
      fail(`phase.execution.${key}`, record[key], `Unknown field '${key}' at phase.execution.`);
    }
  }

  const modeRaw = record.mode === undefined ? DEFAULT_SWARM_MODE : record.mode;
  if (typeof modeRaw !== 'string' || !(SWARM_EXECUTION_MODES as readonly string[]).includes(modeRaw)) {
    fail(
      'phase.execution.mode',
      record.mode,
      `mode must be one of: ${SWARM_EXECUTION_MODES.join(', ')}.`
    );
  }
  const mode = modeRaw as SwarmExecutionMode;

  const maxConcurrentIssues =
    record.maxConcurrentIssues === undefined
      ? DEFAULT_SWARM_MAX_CONCURRENT_ISSUES
      : positiveInteger('phase.execution.maxConcurrentIssues', record.maxConcurrentIssues);

  const cbCap =
    typeof circuitBreakers?.maxConcurrentSubagents === 'number' &&
    Number.isFinite(circuitBreakers.maxConcurrentSubagents) &&
    circuitBreakers.maxConcurrentSubagents > 0
      ? circuitBreakers.maxConcurrentSubagents
      : DEFAULT_CB_MAX_CONCURRENT_SUBAGENTS;
  const maxConcurrentSubagents =
    record.maxConcurrentSubagents === undefined
      ? cbCap
      : positiveInteger('phase.execution.maxConcurrentSubagents', record.maxConcurrentSubagents);
  if (maxConcurrentSubagents > cbCap) {
    fail(
      'phase.execution.maxConcurrentSubagents',
      record.maxConcurrentSubagents,
      `phase.execution.maxConcurrentSubagents (${maxConcurrentSubagents}) must not exceed circuitBreakers.maxConcurrentSubagents (${cbCap}).`
    );
  }

  const cbTokenBudget =
    typeof circuitBreakers?.tokenBudgetThreshold === 'number' &&
    Number.isFinite(circuitBreakers.tokenBudgetThreshold) &&
    circuitBreakers.tokenBudgetThreshold > 0
      ? circuitBreakers.tokenBudgetThreshold
      : DEFAULT_CB_TOKEN_BUDGET_THRESHOLD;
  let tokenBudget: number;
  if (record.tokenBudget === undefined || record.tokenBudget === null) {
    tokenBudget = cbTokenBudget;
  } else if (
    typeof record.tokenBudget !== 'number' ||
    !Number.isFinite(record.tokenBudget) ||
    record.tokenBudget < 0
  ) {
    fail(
      'phase.execution.tokenBudget',
      record.tokenBudget,
      'tokenBudget must be a non-negative finite number or null.'
    );
  } else {
    tokenBudget = record.tokenBudget;
  }

  const budgetActionRaw =
    record.onBudgetExhausted === undefined
      ? DEFAULT_SWARM_ON_BUDGET_EXHAUSTED
      : record.onBudgetExhausted;
  if (
    typeof budgetActionRaw !== 'string' ||
    !(SWARM_BUDGET_ACTIONS as readonly string[]).includes(budgetActionRaw)
  ) {
    fail(
      'phase.execution.onBudgetExhausted',
      record.onBudgetExhausted,
      `onBudgetExhausted must be one of: ${SWARM_BUDGET_ACTIONS.join(', ')}.`
    );
  }
  const onBudgetExhausted = budgetActionRaw as SwarmBudgetAction;

  const cbLeaseTtl =
    typeof circuitBreakers?.leaseTtlSeconds === 'number' &&
    Number.isFinite(circuitBreakers.leaseTtlSeconds) &&
    circuitBreakers.leaseTtlSeconds > 0
      ? circuitBreakers.leaseTtlSeconds
      : DEFAULT_CB_LEASE_TTL_SECONDS;
  const leaseTtlSeconds =
    record.leaseTtlSeconds === undefined
      ? cbLeaseTtl
      : positiveFinite('phase.execution.leaseTtlSeconds', record.leaseTtlSeconds);

  let heartbeatSeconds: number;
  if (record.heartbeatSeconds === undefined) {
    heartbeatSeconds =
      DEFAULT_SWARM_HEARTBEAT_SECONDS < leaseTtlSeconds
        ? DEFAULT_SWARM_HEARTBEAT_SECONDS
        : leaseTtlSeconds / 2;
  } else {
    heartbeatSeconds = positiveFinite(
      'phase.execution.heartbeatSeconds',
      record.heartbeatSeconds
    );
    if (heartbeatSeconds >= leaseTtlSeconds) {
      fail(
        'phase.execution.heartbeatSeconds',
        record.heartbeatSeconds,
        `heartbeatSeconds (${heartbeatSeconds}) must be less than leaseTtlSeconds (${leaseTtlSeconds}).`
      );
    }
  }

  const eventsFileRaw = record.eventsFile === undefined ? DEFAULT_SWARM_EVENTS_FILE : record.eventsFile;
  if (!isSafeSwarmRelativePath(eventsFileRaw)) {
    fail(
      'phase.execution.eventsFile',
      record.eventsFile,
      'eventsFile must be a repo-relative POSIX path without traversal or absolute segments.'
    );
  }
  const eventsFile = eventsFileRaw;

  const checkpointRootRaw =
    record.checkpointRoot === undefined ? DEFAULT_SWARM_CHECKPOINT_ROOT : record.checkpointRoot;
  if (!isSafeSwarmRelativePath(checkpointRootRaw)) {
    fail(
      'phase.execution.checkpointRoot',
      record.checkpointRoot,
      'checkpointRoot must be a repo-relative POSIX path without traversal or absolute segments.'
    );
  }
  const checkpointRoot = checkpointRootRaw;

  const waves = parseIssueGroups('phase.execution.waves', record.waves);
  const serialGroups = parseIssueGroups('phase.execution.serialGroups', record.serialGroups);

  return Object.freeze({
    mode,
    maxConcurrentIssues,
    maxConcurrentSubagents,
    tokenBudget,
    onBudgetExhausted,
    leaseTtlSeconds,
    heartbeatSeconds,
    eventsFile,
    checkpointRoot,
    waves,
    serialGroups
  });
}

/** Resolves a whole config-shaped source (`{ phase, circuitBreakers }`). */
export function resolveSwarmExecutionConfig(
  config?: SwarmConfigSource | null
): ResolvedSwarmExecutionConfig {
  const source = isPlainObject(config) ? (config as SwarmConfigSource & Record<string, unknown>) : {};
  let rawExecution: unknown = undefined;
  if (source.phase !== undefined) {
    if (!isPlainObject(source.phase)) {
      fail('phase', source.phase, 'phase must be a plain object.');
    }
    const phaseRecord = source.phase as Record<string, unknown>;
    for (const key of Object.keys(phaseRecord)) {
      if (key !== 'execution') {
        fail(`phase.${key}`, phaseRecord[key], `Unknown field '${key}' at phase.`);
      }
    }
    rawExecution = phaseRecord.execution;
  }
  return validateSwarmExecutionConfig(rawExecution, source.circuitBreakers ?? null);
}
