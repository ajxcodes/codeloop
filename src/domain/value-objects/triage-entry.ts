/**
 * codeloop - TriageEntry Value Object (issue #575)
 *
 * The recorded AWAIT_CI entry decision: whether the operator (or yolo) accepted
 * or declined entering TRIAGE, and the evidence keys that decision covered.
 * A declined decision suppresses only those keys; any new key re-opens the gate.
 *
 * Pure domain value object: no filesystem, child processes, or network I/O.
 */

import { ValidationError } from '../errors';

export type TriageEntryDecision = 'accepted' | 'declined';

export interface TriageEntrySerialized {
  readonly decision: TriageEntryDecision;
  readonly evidenceKeys: readonly string[];
  readonly recordedAt: string;
}

export interface TriageEntryProps {
  readonly decision: TriageEntryDecision;
  readonly evidenceKeys?: readonly string[];
  readonly recordedAt: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isDecision(value: unknown): value is TriageEntryDecision {
  return value === 'accepted' || value === 'declined';
}

function normaliseKeys(keys: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const key of keys) {
    if (typeof key !== 'string') {
      throw new ValidationError(
        'evidenceKeys',
        key,
        'Triage entry evidence keys must be non-empty strings.'
      );
    }
    const trimmed = key.trim();
    if (!trimmed) {
      throw new ValidationError(
        'evidenceKeys',
        key,
        'Triage entry evidence keys must be non-empty strings.'
      );
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      unique.push(trimmed);
    }
  }
  return Object.freeze(unique);
}

export class TriageEntry {
  public readonly decision: TriageEntryDecision;
  public readonly evidenceKeys: readonly string[];
  public readonly recordedAt: string;

  constructor(props: TriageEntryProps) {
    if (!props || typeof props !== 'object') {
      throw new ValidationError('props', props, 'TriageEntry props must be an object.');
    }
    if (!isDecision(props.decision)) {
      throw new ValidationError(
        'decision',
        props.decision,
        "Triage entry decision must be 'accepted' or 'declined'."
      );
    }
    const recordedAt =
      typeof props.recordedAt === 'string' ? props.recordedAt.trim() : '';
    if (!recordedAt || Number.isNaN(Date.parse(recordedAt))) {
      throw new ValidationError(
        'recordedAt',
        props.recordedAt,
        'Triage entry recordedAt must be a parseable ISO timestamp.'
      );
    }
    this.decision = props.decision;
    this.evidenceKeys = normaliseKeys(
      Array.isArray(props.evidenceKeys) ? props.evidenceKeys : []
    );
    this.recordedAt = recordedAt;
    Object.freeze(this);
  }

  public covers(key: string): boolean {
    if (typeof key !== 'string') {
      return false;
    }
    return this.evidenceKeys.includes(key.trim());
  }

  public coversAll(keys: readonly string[]): boolean {
    if (!Array.isArray(keys) || keys.length === 0) {
      return false;
    }
    return keys.every((key) => this.covers(key));
  }

  public toJSON(): TriageEntrySerialized {
    return {
      decision: this.decision,
      evidenceKeys: this.evidenceKeys,
      recordedAt: this.recordedAt
    };
  }

  /** Rebuilds an entry from a snapshot field. NEVER throws; malformed -> null. */
  public static fromJSON(json: unknown): TriageEntry | null {
    if (!isPlainObject(json)) {
      return null;
    }
    if (!isDecision(json.decision)) {
      return null;
    }
    if (!Array.isArray(json.evidenceKeys)) {
      return null;
    }
    if (typeof json.recordedAt !== 'string' || json.recordedAt.trim().length === 0) {
      return null;
    }
    try {
      return new TriageEntry({
        decision: json.decision,
        evidenceKeys: json.evidenceKeys as string[],
        recordedAt: json.recordedAt
      });
    } catch {
      return null;
    }
  }
}
