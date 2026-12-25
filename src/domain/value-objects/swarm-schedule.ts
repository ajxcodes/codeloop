/**
 * codeloop - Swarm scheduling value objects (issue #612)
 *
 * Pure, deterministic dependency-aware scheduling for concurrent issue
 * dispatch: capacity, dependency barriers, ordered waves, serial groups and
 * queue-order merge serialization.
 */

import type { SwarmExecutionMode } from './swarm-constants';

export const SWARM_DEPENDENCY_PATTERN =
  /^\s*(?:[-*]\s*)?(?:depends\s+on|blocked\s+by|requires)\s*:?\s*(.+)$/i;

/** Extracts sorted unique dependency issue numbers from an issue body. */
export function extractIssueDependencies(body: string, selfIssue: number): number[] {
  if (typeof body !== 'string' || body.length === 0) return [];
  const found = new Set<number>();
  for (const line of body.split(/\r?\n/)) {
    const match = SWARM_DEPENDENCY_PATTERN.exec(line);
    if (!match) continue;
    const rest = match[1] ?? '';
    const numberPattern = /#?(\d+)\b/g;
    let token: RegExpExecArray | null;
    while ((token = numberPattern.exec(rest)) !== null) {
      const number = Number(token[1]);
      if (Number.isInteger(number) && number > 0 && number !== selfIssue) {
        found.add(number);
      }
    }
  }
  return [...found].sort((a, b) => a - b);
}

export interface SwarmScheduleIssue {
  readonly number: number;
  readonly state?: string;
  readonly dependsOn: readonly number[];
}

export type SwarmBlockedReason =
  | 'dependency'
  | 'wave'
  | 'serial_group'
  | 'capacity'
  | 'failed';

export interface SwarmBlockedIssue {
  readonly issue: number;
  readonly reasons: readonly SwarmBlockedReason[];
  readonly reason: SwarmBlockedReason | null;
}

export interface SwarmScheduleInput {
  readonly issues: readonly SwarmScheduleIssue[];
  readonly completed: readonly number[];
  readonly active: readonly number[];
  readonly mode: SwarmExecutionMode;
  readonly maxConcurrentIssues: number;
  readonly maxConcurrentSubagents: number;
  readonly waves: readonly (readonly number[])[];
  readonly serialGroups: readonly (readonly number[])[];
  readonly failed?: readonly number[];
  readonly merged?: readonly number[];
  readonly synced?: readonly number[];
}

export interface SwarmScheduleDecision {
  readonly queueOrder: readonly number[];
  readonly ready: readonly number[];
  readonly blocked: readonly SwarmBlockedIssue[];
  readonly active: readonly number[];
  readonly completed: readonly number[];
  readonly serializedMergeCandidate: number | null;
  readonly mergeReady: boolean;
  readonly effectiveCapacity: number;
}

function stateOf(issue: SwarmScheduleIssue): string {
  return typeof issue.state === 'string' ? issue.state.trim().toUpperCase() : '';
}

export function computeSwarmSchedule(input: SwarmScheduleInput): SwarmScheduleDecision {
  const issues: readonly SwarmScheduleIssue[] = Array.isArray(input.issues) ? input.issues : [];
  const waves: readonly (readonly number[])[] = Array.isArray(input.waves) ? input.waves : [];
  const serialGroups: readonly (readonly number[])[] = Array.isArray(input.serialGroups)
    ? input.serialGroups
    : [];
  const queueOrder = issues.map((issue) => issue.number);
  const activeSet = new Set(input.active);
  const failedSet = new Set(input.failed ?? []);

  // Merged/synced/closed barriers — the issues whose merge/sync lifecycle is done.
  const mergeDoneSet = new Set<number>([...(input.merged ?? []), ...(input.synced ?? [])]);
  for (const issue of issues) {
    if (['CLOSED', 'MERGED', 'SYNCED'].includes(stateOf(issue))) {
      mergeDoneSet.add(issue.number);
    }
  }
  const completedSet = new Set<number>([...(input.completed ?? []), ...mergeDoneSet]);

  const maxNew = input.mode === 'serial' ? 1 : input.maxConcurrentIssues;
  const remainingSubagents = Math.max(0, input.maxConcurrentSubagents - input.active.length);
  const effectiveCapacity = Math.max(0, Math.min(maxNew, remainingSubagents));

  let selectedWave: readonly number[] | null = null;
  if (waves.length > 0) {
    for (const wave of waves) {
      if (wave.some((number) => !completedSet.has(number))) {
        selectedWave = wave;
        break;
      }
    }
  }

  const ready: number[] = [];
  const selectedReady = new Set<number>();
  const blocked: SwarmBlockedIssue[] = [];

  for (const issue of issues) {
    if (completedSet.has(issue.number) || activeSet.has(issue.number)) {
      continue;
    }
    if (failedSet.has(issue.number)) {
      blocked.push(
        Object.freeze({
          issue: issue.number,
          reasons: Object.freeze(['failed'] as const),
          reason: 'failed' as const
        })
      );
      continue;
    }

    const reasons: SwarmBlockedReason[] = [];
    if (issue.dependsOn.some((dependency) => !completedSet.has(dependency))) {
      reasons.push('dependency');
    }
    if (waves.length > 0) {
      if (selectedWave === null || !selectedWave.includes(issue.number)) {
        reasons.push('wave');
      }
    }
    const groupConflict = serialGroups.some((group) => {
      if (!group.includes(issue.number)) return false;
      return group.some(
        (member) =>
          member !== issue.number && (activeSet.has(member) || selectedReady.has(member))
      );
    });
    if (groupConflict) {
      reasons.push('serial_group');
    }
    if (ready.length >= effectiveCapacity) {
      reasons.push('capacity');
    }

    if (reasons.length === 0) {
      ready.push(issue.number);
      selectedReady.add(issue.number);
    } else {
      blocked.push(
        Object.freeze({
          issue: issue.number,
          reasons: Object.freeze([...reasons]),
          reason: reasons[0]
        })
      );
    }
  }

  let serializedMergeCandidate: number | null = null;
  for (const number of queueOrder) {
    if (mergeDoneSet.has(number)) continue;
    if (completedSet.has(number)) {
      serializedMergeCandidate = number;
    }
    break;
  }

  return Object.freeze({
    queueOrder: Object.freeze([...queueOrder]),
    ready: Object.freeze(ready),
    blocked: Object.freeze(blocked),
    active: Object.freeze(queueOrder.filter((number) => activeSet.has(number))),
    completed: Object.freeze(queueOrder.filter((number) => completedSet.has(number))),
    serializedMergeCandidate,
    mergeReady: serializedMergeCandidate !== null,
    effectiveCapacity
  });
}

function slugifySwarm(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function hashKey(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function safeToken(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
}

/** Deterministic, filesystem-safe run key bounded to 80 characters. */
export function swarmRunKey(
  milestone: { readonly number?: number | null; readonly title?: string } | string | number,
  phaseId?: string | null
): string {
  const phaseToken =
    typeof phaseId === 'string' && phaseId.trim().length > 0
      ? safeToken(phaseId.trim()).slice(0, 32)
      : null;

  let number: number | null = null;
  let title = '';
  if (typeof milestone === 'number') {
    number = Number.isInteger(milestone) && milestone > 0 ? milestone : null;
    title = String(milestone);
  } else if (typeof milestone === 'string') {
    const trimmed = milestone.trim();
    if (/^\d+$/.test(trimmed) && Number(trimmed) > 0) {
      number = Number(trimmed);
    }
    title = trimmed;
  } else if (milestone && typeof milestone === 'object') {
    if (typeof milestone.number === 'number' && Number.isInteger(milestone.number) && milestone.number > 0) {
      number = milestone.number;
    }
    title = typeof milestone.title === 'string' ? milestone.title : '';
  }

  const prefix = phaseToken ? `p${phaseToken}` : number !== null ? `m${number}` : `m${hashKey(title)}`;
  const slugSource = phaseToken ? title : title;
  const maxSlug = Math.max(1, 80 - prefix.length - 1);
  const slug = slugifySwarm(slugSource).slice(0, maxSlug).replace(/-+$/g, '') || 'run';
  return `${prefix}-${slug}`;
}

export const SWARM_RUN_KEY_MAX_LENGTH = 80 as const;
