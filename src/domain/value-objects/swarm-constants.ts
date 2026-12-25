/**
 * codeloop - Swarm orchestration constants (issue #612)
 *
 * Single source for swarm execution modes, budget actions, stop codes, actor
 * vocabulary, event types and default paths. Pure domain: no I/O.
 */

export const SWARM_SCHEMA_VERSION = 1 as const;

export const SWARM_EXECUTION_MODES = Object.freeze(['serial', 'swarm', 'hybrid'] as const);
export type SwarmExecutionMode = (typeof SWARM_EXECUTION_MODES)[number];

export const SWARM_BUDGET_ACTIONS = Object.freeze([
  'stop_new_dispatches',
  'pause_for_human',
  'abort'
] as const);
export type SwarmBudgetAction = (typeof SWARM_BUDGET_ACTIONS)[number];

export const DEFAULT_SWARM_MODE: SwarmExecutionMode = 'serial';
export const DEFAULT_SWARM_MAX_CONCURRENT_ISSUES = 1 as const;
export const DEFAULT_SWARM_HEARTBEAT_SECONDS = 30 as const;
export const DEFAULT_SWARM_EVENTS_FILE = '.codeloop/swarm.events.jsonl' as const;
export const DEFAULT_SWARM_CHECKPOINT_ROOT = '.codeloop/swarm' as const;
export const DEFAULT_SWARM_ON_BUDGET_EXHAUSTED: SwarmBudgetAction = 'stop_new_dispatches';

/**
 * Repo-relative POSIX path guard for `eventsFile` / `checkpointRoot`: rejects
 * absolute paths, drive prefixes, backslashes and `..` traversal segments.
 */
export const SWARM_REGEX_SAFE_RELATIVE_PATH =
  /^(?!\/)(?![A-Za-z]:)(?!\\)(?!.*\\)(?!.*\/\.\.(?:\/|$))(?!\.\.(?:\/|$))[^/]+(?:\/[^/]+)*$/;

/** A single numeric issue token inside a dependency line or group. */
export const SWARM_REGEX_ISSUE_GROUP = /^\s*#?(\d+)\s*$/;

export const SWARM_STOP_CODES = Object.freeze({
  MILESTONE_MISSING: 'milestone_missing',
  CAPABILITY_MISSING: 'capability_missing',
  CORRUPT_STATE: 'corrupt_state',
  INVALID_STATE: 'invalid_state',
  FLEET_BUDGET_EXCEEDED: 'FLEET_BUDGET_EXCEEDED',
  LEASE_ABANDONED: 'lease_abandoned'
});

export type SwarmStopCode = (typeof SWARM_STOP_CODES)[keyof typeof SWARM_STOP_CODES];

export const SWARM_ACTOR_CLI = 'cli:swarm' as const;
export const SWARM_ROLE_WORKER = 'swarm-worker' as const;

export const SWARM_EVENT_RUN_STARTED = 'SWARM_RUN_STARTED' as const;
export const SWARM_EVENT_ISSUE_DISPATCHED = 'SWARM_ISSUE_DISPATCHED' as const;
export const SWARM_EVENT_ISSUE_COMPLETED = 'SWARM_ISSUE_COMPLETED' as const;
export const SWARM_EVENT_ISSUE_FAILED = 'SWARM_ISSUE_FAILED' as const;
export const SWARM_EVENT_LEASE_ACQUIRED = 'SWARM_LEASE_ACQUIRED' as const;
export const SWARM_EVENT_LEASE_HEARTBEAT = 'SWARM_LEASE_HEARTBEAT' as const;
export const SWARM_EVENT_LEASE_RECLAIMED = 'SWARM_LEASE_RECLAIMED' as const;
export const SWARM_EVENT_LEASE_RELEASED = 'SWARM_LEASE_RELEASED' as const;
export const SWARM_EVENT_RUN_STOPPED = 'SWARM_RUN_STOPPED' as const;
export const SWARM_EVENT_FLEET_BUDGET_EXCEEDED = 'FLEET_BUDGET_EXCEEDED' as const;

export const SWARM_EVENT_TYPES = Object.freeze([
  SWARM_EVENT_RUN_STARTED,
  SWARM_EVENT_ISSUE_DISPATCHED,
  SWARM_EVENT_ISSUE_COMPLETED,
  SWARM_EVENT_ISSUE_FAILED,
  SWARM_EVENT_LEASE_ACQUIRED,
  SWARM_EVENT_LEASE_HEARTBEAT,
  SWARM_EVENT_LEASE_RECLAIMED,
  SWARM_EVENT_LEASE_RELEASED,
  SWARM_EVENT_RUN_STOPPED,
  SWARM_EVENT_FLEET_BUDGET_EXCEEDED
] as const);

export function isSafeSwarmRelativePath(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value.length === 0 || value !== value.trim()) return false;
  if (value === '.' || value.endsWith('/')) return false;
  return SWARM_REGEX_SAFE_RELATIVE_PATH.test(value);
}
