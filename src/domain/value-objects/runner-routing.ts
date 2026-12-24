/**
 * codeloop - Config-Driven Per-Role Runner Routing (Domain)
 *
 * Pure, I/O-free route contract and helpers: role validation, hop parsing,
 * cycle detection, and deterministic route resolution. Issue #605.
 */

import { ValidationError } from '../errors';
import { DEFAULT_OPENCODE_MODEL, TIER_INHERIT } from '../model-tiers';
import {
  ROLE_DISCOVERY,
  ROLE_GATE,
  ROLE_IMPLEMENTER,
  ROLE_INGESTER,
  ROLE_PLANNER,
  ROLE_REVIEWER,
  ROLE_TRIAGE
} from '../subagent-roles';
import {
  RUNNER_ANTIGRAVITY,
  RUNNER_AUTO,
  RUNNER_OPENCODE,
  RUNNER_TYPES,
  RunnerType
} from './runner-type';

export const ROUTABLE_ROLES = Object.freeze([
  ROLE_PLANNER,
  ROLE_IMPLEMENTER,
  ROLE_INGESTER,
  ROLE_GATE,
  ROLE_REVIEWER,
  ROLE_TRIAGE
] as const);

export type RoutableRole = (typeof ROUTABLE_ROLES)[number];

export function isRoutableRole(value: string): value is RoutableRole {
  return (ROUTABLE_ROLES as readonly string[]).includes(value);
}

export type ConcreteRunner = Exclude<RunnerType, typeof RUNNER_AUTO>;

export const CONCRETE_RUNNERS: readonly ConcreteRunner[] = Object.freeze(
  RUNNER_TYPES.filter((runner): runner is ConcreteRunner => runner !== RUNNER_AUTO)
);

function isConcreteRunner(value: string): value is ConcreteRunner {
  return (CONCRETE_RUNNERS as readonly string[]).includes(value);
}

export interface RunnerHop {
  readonly runner: ConcreteRunner;
  readonly model: string;
}

export type RunnerHopInput =
  | { readonly runner: string; readonly model: string }
  | string;

export interface RunnerRouteConfig {
  readonly runner: string;
  readonly model: string;
  readonly fallback?: readonly RunnerHopInput[];
}

export interface RunnerRoutingConfig {
  readonly localFirst?: boolean;
  readonly roles?: Readonly<Record<string, RunnerRouteConfig>>;
}

export interface ResolvedRunnerRoute {
  readonly role: string;
  readonly hops: readonly RunnerHop[];
  readonly source: 'explicit' | 'localFirst';
}

export interface RunnerRoutingSource {
  readonly routing?: RunnerRoutingConfig;
  readonly runner?: string;
  readonly opencode?: { readonly model?: string };
  readonly models?: Readonly<Record<string, string>>;
  readonly roleModel?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseRunnerName(rawRunner: string, field: string, input: unknown): ConcreteRunner {
  const normalized = rawRunner.trim().toLowerCase();
  if (!normalized) {
    throw new ValidationError(field, input, 'Runner must be a non-empty string.');
  }
  if (normalized === RUNNER_AUTO) {
    throw new ValidationError(
      field,
      input,
      `Runner '${RUNNER_AUTO}' is not a concrete runner. Use '${RUNNER_ANTIGRAVITY}' or '${RUNNER_OPENCODE}'.`
    );
  }
  if (!isConcreteRunner(normalized)) {
    throw new ValidationError(
      field,
      input,
      `Unknown runner '${normalized}'. Allowed concrete runners: ${CONCRETE_RUNNERS.join(', ')}.`
    );
  }
  return normalized;
}

export function parseRunnerHop(input: unknown, field: string): RunnerHop {
  if (isPlainObject(input)) {
    const record = input as Record<string, unknown>;
    if (typeof record.runner !== 'string' || record.runner.trim().length === 0) {
      throw new ValidationError(field, input, 'Runner must be a non-empty string.');
    }
    if (typeof record.model !== 'string' || record.model.trim().length === 0) {
      throw new ValidationError(field, input, 'Model must be a non-empty string.');
    }
    return {
      runner: parseRunnerName(record.runner, field, input),
      model: record.model.trim()
    };
  }

  if (typeof input === 'string') {
    const raw = input.trim();
    if (!raw) {
      throw new ValidationError(field, input, "Expected '<runner>:<model>'.");
    }
    const colon = raw.indexOf(':');
    if (colon === -1) {
      throw new ValidationError(field, input, "Expected '<runner>:<model>'.");
    }
    const runnerPart = raw.slice(0, colon).trim();
    const modelPart = raw.slice(colon + 1).trim();
    if (!runnerPart) {
      throw new ValidationError(field, input, "Runner must be non-empty in '<runner>:<model>'.");
    }
    if (!modelPart) {
      throw new ValidationError(field, input, 'Model must be non-empty after the first colon.');
    }
    return { runner: parseRunnerName(runnerPart, field, input), model: modelPart };
  }

  throw new ValidationError(
    field,
    input,
    "Expected a '<runner>:<model>' string or an object with runner and model."
  );
}

function assertNoRepeatedChain(hops: readonly RunnerHop[], field: string): void {
  const identities = hops.map((hop) => `${hop.runner}:${hop.model}`);
  const seen = new Set<string>();
  for (const identity of identities) {
    if (seen.has(identity)) {
      throw new ValidationError(
        field,
        identities.join(' -> '),
        `Cyclic or repeated runner chain: '${identity}' appears more than once.`
      );
    }
    seen.add(identity);
  }
}

function parseRouteChain(route: unknown, role: string): readonly RunnerHop[] {
  const baseField = `routing.roles.${role}`;
  if (!isPlainObject(route)) {
    throw new ValidationError(baseField, route, 'Must be an object with runner and model.');
  }
  const record = route as Record<string, unknown>;
  const hops: RunnerHop[] = [parseRunnerHop(record, baseField)];
  if (record.fallback !== undefined) {
    if (!Array.isArray(record.fallback)) {
      throw new ValidationError(
        `${baseField}.fallback`,
        record.fallback,
        'Must be an array of fallback hops.'
      );
    }
    record.fallback.forEach((entry, index) => {
      hops.push(parseRunnerHop(entry, `${baseField}.fallback[${index}]`));
    });
  }
  assertNoRepeatedChain(hops, `${baseField}.fallback`);
  return hops;
}

export function validateRunnerRouting(routing: unknown): void {
  if (routing === undefined || routing === null) {
    return;
  }
  if (!isPlainObject(routing)) {
    throw new ValidationError('routing', routing, 'Must be an object.');
  }
  const record = routing as Record<string, unknown>;
  if (record.localFirst !== undefined && typeof record.localFirst !== 'boolean') {
    throw new ValidationError('routing.localFirst', record.localFirst, 'Must be a boolean.');
  }
  if (record.roles !== undefined) {
    if (!isPlainObject(record.roles)) {
      throw new ValidationError('routing.roles', record.roles, 'Must be an object.');
    }
    for (const [role, route] of Object.entries(record.roles as Record<string, unknown>)) {
      if (!isRoutableRole(role)) {
        throw new ValidationError(
          `routing.roles.${role}`,
          role,
          `Unknown routing role. Allowed roles: ${ROUTABLE_ROLES.join(', ')}.`
        );
      }
      parseRouteChain(route, role);
    }
  }
}

/** Maps `discovery` to the role whose routing it inherits (`planner`). */
export function resolveEffectiveRoutingRole(role: string): RoutableRole {
  const effectiveRole = role === ROLE_DISCOVERY ? ROLE_PLANNER : role;
  if (!isRoutableRole(effectiveRole)) {
    throw new ValidationError('role', role, 'Unknown routing role.');
  }
  return effectiveRole;
}

export function resolveRunnerRoute(
  role: string,
  source: RunnerRoutingSource
): ResolvedRunnerRoute | null {
  const effectiveRole = resolveEffectiveRoutingRole(role);

  const routing = source.routing;
  const explicit = routing?.roles?.[effectiveRole];
  if (explicit !== undefined) {
    const hops = parseRouteChain(explicit, effectiveRole);
    return { role, hops, source: 'explicit' };
  }

  if (routing?.localFirst === true) {
    const local: RunnerHop = { runner: RUNNER_OPENCODE, model: DEFAULT_OPENCODE_MODEL };
    let paid: RunnerHop;
    const opencodeModel = source.opencode?.model?.trim();
    if (
      source.runner === RUNNER_OPENCODE &&
      opencodeModel &&
      opencodeModel !== DEFAULT_OPENCODE_MODEL
    ) {
      paid = { runner: RUNNER_OPENCODE, model: opencodeModel };
    } else {
      const model = source.roleModel || source.models?.[effectiveRole] || TIER_INHERIT;
      paid = { runner: RUNNER_ANTIGRAVITY, model };
    }
    const hops =
      paid.runner === local.runner && paid.model === local.model ? [local] : [local, paid];
    return { role, hops, source: 'localFirst' };
  }

  return null;
}
