/**
 * codeloop - TriageEvidence Value Object (issue #573)
 *
 * The source-tagged evidence model the TRIAGE gate consumes. TRIAGE used to
 * understand one kind of input only — review comments on the task's open pull
 * request — so a failed CI check or an operator note had to pretend to be a PR
 * comment. Evidence now carries its source beside a source-qualified key:
 *
 * - `pr-comment` → `id:<n>` / `body:<hash>` (unchanged legacy keys);
 * - `ci-check` → `ci:<check-run-id>:<head-sha>`;
 * - `operator-note` → `note:<sha256(normalized text)>`.
 *
 * The serialized shape is FROZEN before ajxcodes/projects#124 absorbs the
 * records into the event ledger: a checkpoint's `triageEvidence` must be
 * replayable as events without re-deriving meaning.
 *
 * Pure domain value object: no filesystem, child processes, or network I/O.
 */

import {
  TRIAGE_EVIDENCE_SCHEMA_VERSION,
  TRIAGE_EVIDENCE_SOURCES,
  TriageEvidenceSource
} from '../vocabulary';
import { ValidationError } from '../errors';

export interface TriageEvidenceAnchor {
  readonly issue: number;
  readonly prNumber?: number;
  readonly headSha?: string;
}

export interface TriageEvidenceSerialized {
  readonly schemaVersion: 1;
  readonly source: TriageEvidenceSource;
  readonly key: string;
  readonly anchor: TriageEvidenceAnchor;
  readonly summary: string;
  readonly meta: Record<string, unknown>;
  readonly recordedAt: string;
}

export interface TriageEvidenceProps {
  readonly source: TriageEvidenceSource;
  readonly key: string;
  readonly summary: string;
  readonly issue: number;
  readonly prNumber?: number | null;
  readonly headSha?: string | null;
  readonly meta?: Record<string, unknown>;
  readonly recordedAt?: string;
}

function isTriageEvidenceSource(value: unknown): value is TriageEvidenceSource {
  return (
    typeof value === 'string' &&
    (TRIAGE_EVIDENCE_SOURCES as readonly string[]).includes(value)
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function keyMatchesSource(
  source: TriageEvidenceSource,
  key: string,
  headSha: string | null
): boolean {
  switch (source) {
    case 'pr-comment':
      return /^id:\d+$/.test(key) || /^body:/.test(key);
    case 'ci-check': {
      if (!headSha) {
        return false;
      }
      const parts = key.split(':');
      return (
        parts.length === 3 &&
        parts[0] === 'ci' &&
        parts[1].length > 0 &&
        parts[2].length > 0 &&
        parts[2] === headSha
      );
    }
    case 'operator-note':
      return /^note:[0-9a-f]{64}$/.test(key);
    default:
      return false;
  }
}

export class TriageEvidence {
  public readonly source: TriageEvidenceSource;
  public readonly key: string;
  public readonly summary: string;
  public readonly issue: number;
  public readonly prNumber: number | null;
  public readonly headSha: string | null;
  public readonly meta: Readonly<Record<string, unknown>>;
  public readonly recordedAt: string;

  constructor(props: TriageEvidenceProps) {
    if (!props || typeof props !== 'object') {
      throw new ValidationError('props', props, 'TriageEvidence props must be an object.');
    }

    if (!isTriageEvidenceSource(props.source)) {
      throw new ValidationError(
        'source',
        props.source,
        `Invalid triage evidence source '${String(props.source)}'. Must be one of: ${TRIAGE_EVIDENCE_SOURCES.join(', ')}.`
      );
    }

    if (
      typeof props.issue !== 'number' ||
      !Number.isInteger(props.issue) ||
      props.issue <= 0
    ) {
      throw new ValidationError(
        'issue',
        props.issue,
        'Triage evidence issue must be a positive integer.'
      );
    }

    const prNumber =
      props.prNumber === undefined || props.prNumber === null ? null : props.prNumber;
    if (
      prNumber !== null &&
      (typeof prNumber !== 'number' || !Number.isInteger(prNumber) || prNumber <= 0)
    ) {
      throw new ValidationError(
        'prNumber',
        props.prNumber,
        'Triage evidence PR number must be a positive integer.'
      );
    }

    let headSha: string | null = null;
    if (props.headSha !== undefined && props.headSha !== null) {
      if (typeof props.headSha !== 'string' || props.headSha.trim().length === 0) {
        throw new ValidationError(
          'headSha',
          props.headSha,
          'Triage evidence head SHA must be a non-empty string.'
        );
      }
      headSha = props.headSha.trim();
    }

    if (typeof props.key !== 'string' || props.key.trim().length === 0) {
      throw new ValidationError(
        'key',
        props.key,
        'Triage evidence key must be a non-empty string.'
      );
    }
    const key = props.key.trim();

    if (!keyMatchesSource(props.source, key, headSha)) {
      throw new ValidationError(
        'key',
        props.key,
        `Triage evidence key '${key}' is not valid for source '${props.source}'.`
      );
    }

    if (typeof props.summary !== 'string' || props.summary.trim().length === 0) {
      throw new ValidationError(
        'summary',
        props.summary,
        'Triage evidence summary must be a non-empty string.'
      );
    }

    const meta = props.meta === undefined ? {} : props.meta;
    if (!isPlainObject(meta)) {
      throw new ValidationError(
        'meta',
        meta,
        'Triage evidence meta must be a plain object.'
      );
    }

    const recordedAt =
      props.recordedAt === undefined ? new Date().toISOString() : props.recordedAt;
    if (typeof recordedAt !== 'string' || recordedAt.trim().length === 0) {
      throw new ValidationError(
        'recordedAt',
        recordedAt,
        'Triage evidence timestamp must be a non-empty ISO-8601 string.'
      );
    }
    if (Number.isNaN(Date.parse(recordedAt))) {
      throw new ValidationError(
        'recordedAt',
        recordedAt,
        'Triage evidence timestamp must be a parseable date.'
      );
    }

    this.source = props.source;
    this.key = key;
    this.summary = props.summary;
    this.issue = props.issue;
    this.prNumber = prNumber;
    this.headSha = headSha;
    this.meta = Object.freeze({ ...meta });
    this.recordedAt = recordedAt.trim();

    Object.freeze(this);
  }

  public get anchor(): TriageEvidenceAnchor {
    return {
      issue: this.issue,
      ...(this.prNumber !== null ? { prNumber: this.prNumber } : {}),
      ...(this.headSha !== null ? { headSha: this.headSha } : {})
    };
  }

  /** The frozen ledger-ready record shape (issue #573). */
  public toJSON(): TriageEvidenceSerialized {
    return {
      schemaVersion: TRIAGE_EVIDENCE_SCHEMA_VERSION,
      source: this.source,
      key: this.key,
      anchor: this.anchor,
      summary: this.summary,
      meta: { ...this.meta },
      recordedAt: this.recordedAt
    };
  }

  /**
   * Rebuilds evidence from a serialized record.
   *
   * NEVER throws: a malformed record returns `null`, so a hand-edited
   * checkpoint can never take the pipeline down.
   */
  public static fromJSON(json: unknown): TriageEvidence | null {
    if (!isPlainObject(json)) {
      return null;
    }
    if (json.schemaVersion !== TRIAGE_EVIDENCE_SCHEMA_VERSION) {
      return null;
    }
    if (!isPlainObject(json.anchor)) {
      return null;
    }
    if (!isPlainObject(json.meta)) {
      return null;
    }

    try {
      const anchor = json.anchor as Record<string, unknown>;
      return new TriageEvidence({
        source: json.source as TriageEvidenceSource,
        key: json.key as string,
        summary: json.summary as string,
        issue: anchor.issue as number,
        prNumber: anchor.prNumber as number | undefined,
        headSha: anchor.headSha as string | undefined,
        meta: json.meta as Record<string, unknown>,
        recordedAt: json.recordedAt as string
      });
    } catch {
      return null;
    }
  }
}

/**
 * Hydrates a raw snapshot list, dropping malformed records and preserving
 * valid ones in order. A legacy checkpoint (absent field) loads as `[]`.
 */
export function hydrateTriageEvidence(raw: unknown): TriageEvidence[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const hydrated: TriageEvidence[] = [];
  for (const entry of raw) {
    const evidence = TriageEvidence.fromJSON(entry);
    if (evidence) {
      hydrated.push(evidence);
    }
  }
  return hydrated;
}
