/**
 * codeloop - Clean Room Input Restriction Policy value objects (issue #614)
 *
 * Per-task policy for reimplementation work: names the inputs an agent may
 * use and the reference paths it must not read. Pure domain module: no I/O.
 */

import { ValidationError } from '../errors';

export const CLEAN_ROOM_POLICY_HEADING = '### Clean Room Input Policy (CLEAN_ROOM)' as const;

export const CLEAN_ROOM_VIOLATION_MARKER = 'CLEAN_ROOM_VIOLATION:' as const;

export const CLEAN_ROOM_POLICY_LIMITS =
  'This is a policy, not an OS sandbox: CodeLoop does not enforce filesystem permissions, intercept tool calls, or block reads.' as const;

export interface CleanRoomPolicyProps {
  readonly allowedInputs: readonly string[];
  readonly forbiddenPaths: readonly string[];
}

export interface CleanRoomPolicySerialized {
  readonly enabled: true;
  readonly allowedInputs: readonly string[];
  readonly forbiddenPaths: readonly string[];
}

function normalizeList(list: readonly string[] | null | undefined, field: string): readonly string[] {
  if (!Array.isArray(list)) {
    throw new ValidationError(field, list, 'Clean-room path list must be an array of non-empty paths.');
  }
  const normalized: string[] = [];
  for (const entry of list) {
    if (typeof entry !== 'string' || entry.trim().length === 0) {
      throw new ValidationError(
        field,
        entry,
        'Clean-room path list entries must be non-empty strings.'
      );
    }
    const trimmed = entry.trim();
    if (!normalized.includes(trimmed)) {
      normalized.push(trimmed);
    }
  }
  if (normalized.length === 0) {
    throw new ValidationError(field, list, 'Clean-room path list must not be empty.');
  }
  return Object.freeze(normalized);
}

export class CleanRoomPolicy {
  private readonly _allowedInputs: readonly string[];
  private readonly _forbiddenPaths: readonly string[];

  private constructor(allowedInputs: readonly string[], forbiddenPaths: readonly string[]) {
    this._allowedInputs = Object.freeze([...allowedInputs]);
    this._forbiddenPaths = Object.freeze([...forbiddenPaths]);
    Object.freeze(this);
  }

  public get allowedInputs(): readonly string[] {
    return this._allowedInputs;
  }

  public get forbiddenPaths(): readonly string[] {
    return this._forbiddenPaths;
  }

  public toJSON(): CleanRoomPolicySerialized {
    return Object.freeze({
      enabled: true as const,
      allowedInputs: Object.freeze([...this._allowedInputs]),
      forbiddenPaths: Object.freeze([...this._forbiddenPaths])
    });
  }

  public equals(other: CleanRoomPolicy | null): boolean {
    if (!(other instanceof CleanRoomPolicy)) {
      return false;
    }
    if (this._allowedInputs.length !== other._allowedInputs.length) return false;
    if (this._forbiddenPaths.length !== other._forbiddenPaths.length) return false;
    for (let index = 0; index < this._allowedInputs.length; index += 1) {
      if (this._allowedInputs[index] !== other._allowedInputs[index]) return false;
    }
    for (let index = 0; index < this._forbiddenPaths.length; index += 1) {
      if (this._forbiddenPaths[index] !== other._forbiddenPaths[index]) return false;
    }
    return true;
  }

  public static fromLists({
    allowedInputs,
    forbiddenPaths
  }: CleanRoomPolicyProps): CleanRoomPolicy {
    return new CleanRoomPolicy(
      normalizeList(allowedInputs, 'allowedInputs'),
      normalizeList(forbiddenPaths, 'forbiddenPaths')
    );
  }

  public static fromJSON(value: unknown): CleanRoomPolicy | null {
    if (value === null || value === undefined || typeof value !== 'object' || Array.isArray(value)) {
      return null;
    }
    const record = value as Record<string, unknown>;
    if (record.enabled !== true) {
      return null;
    }
    try {
      return CleanRoomPolicy.fromLists({
        allowedInputs: record.allowedInputs as readonly string[],
        forbiddenPaths: record.forbiddenPaths as readonly string[]
      });
    } catch {
      return null;
    }
  }
}

export interface CleanRoomViolation {
  readonly path: string;
  readonly evidence: string;
}

export function parseCleanRoomViolations(
  text: string | null | undefined
): readonly CleanRoomViolation[] {
  if (typeof text !== 'string' || text.length === 0) {
    return Object.freeze([]);
  }
  const violations: CleanRoomViolation[] = [];
  const seen = new Set<string>();
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) continue;
    const withoutBullet = trimmed.replace(/^[-*]\s+/, '').trim();
    if (!withoutBullet.startsWith(CLEAN_ROOM_VIOLATION_MARKER)) {
      continue;
    }
    const remainder = withoutBullet.slice(CLEAN_ROOM_VIOLATION_MARKER.length).trim();
    const pipeIndex = remainder.indexOf('|');
    let path: string;
    let evidence: string;
    if (pipeIndex === -1) {
      path = remainder.trim();
      evidence = '(evidence not recorded)';
    } else {
      path = remainder.slice(0, pipeIndex).trim();
      evidence = remainder.slice(pipeIndex + 1).trim();
    }
    if (path.length === 0) {
      path = '(unspecified forbidden path)';
      evidence = trimmed;
    }
    const key = `${path}\u0000${evidence}`;
    if (seen.has(key)) continue;
    seen.add(key);
    violations.push(Object.freeze({ path, evidence }));
  }
  return Object.freeze(violations);
}

export function formatCleanRoomPolicySection(
  policy: CleanRoomPolicy,
  options: { readonly reviewer?: boolean } = {}
): string {
  const lines: string[] = [
    CLEAN_ROOM_POLICY_HEADING,
    CLEAN_ROOM_POLICY_LIMITS,
    '- **Allowed inputs:**',
    ...policy.allowedInputs.map((entry) => `  - \`${entry}\``),
    '- **Forbidden paths:**',
    ...policy.forbiddenPaths.map((entry) => `  - \`${entry}\``),
    'Never read, open, grep, list, execute, or copy from a forbidden path; use only the allowed inputs and public behaviour as reference.'
  ];
  if (options.reviewer) {
    lines.push(
      `Report any forbidden-path access with one line per violation: \`${CLEAN_ROOM_VIOLATION_MARKER} <forbidden-path> | <evidence>\``,
      'Any reported violation forces `REVIEW_STATUS: CHANGES_REQUESTED` — the tool overrides an `APPROVED` verdict.'
    );
  }
  return lines.join('\n');
}
