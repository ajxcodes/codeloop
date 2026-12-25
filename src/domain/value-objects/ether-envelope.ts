/**
 * codeloop - Ether JSON envelope parser and typed readers (#608)
 *
 * Ether emits exactly ONE JSON line per command:
 *   { ok, command, sandbox_id, timestamp, data, error }
 * This module fails closed on empty, non-JSON or multi-line output. Pure
 * domain: zero I/O.
 */

import { isPlainObject } from './markdown';
import {
  ETHER_ERROR_EMPTY_OUTPUT,
  ETHER_ERROR_INVALID_ENVELOPE
} from '../ether';

export type EtherErrorInfo = {
  readonly code: string;
  readonly message: string;
} & Record<string, unknown>;

export interface EtherEnvelope {
  readonly ok: boolean;
  readonly command: string;
  readonly sandbox_id: string | null;
  readonly timestamp: string | null;
  readonly data: Record<string, unknown>;
  readonly error: EtherErrorInfo | null;
}

export type EtherEnvelopeParseCode =
  | typeof ETHER_ERROR_EMPTY_OUTPUT
  | typeof ETHER_ERROR_INVALID_ENVELOPE;

export class EtherEnvelopeParseError extends Error {
  public readonly code: EtherEnvelopeParseCode;

  constructor(code: EtherEnvelopeParseCode, message: string) {
    super(message);
    this.name = 'EtherEnvelopeParseError';
    this.code = code;
  }
}

function invalid(reason: string): EtherEnvelopeParseError {
  return new EtherEnvelopeParseError(
    ETHER_ERROR_INVALID_ENVELOPE,
    `Invalid Ether envelope: ${reason}`
  );
}

/**
 * Parses and validates Ether's single-line JSON envelope.
 *
 * Trailing/leading whitespace is ignored, but MORE than one non-empty line is
 * rejected (Ether's contract is one JSON line on stdout).
 */
export function parseEtherEnvelope(stdout: string): EtherEnvelope {
  if (typeof stdout !== 'string' || stdout.trim().length === 0) {
    throw new EtherEnvelopeParseError(
      ETHER_ERROR_EMPTY_OUTPUT,
      'Ether produced empty output (no JSON envelope on stdout).'
    );
  }
  const raw = stdout.trim();
  if (/[\r\n]/.test(raw)) {
    throw invalid('expected exactly one JSON line on stdout');
  }

  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch (err: unknown) {
    throw invalid(
      `stdout is not valid JSON (${err instanceof Error ? err.message : String(err)})`
    );
  }
  if (!isPlainObject(decoded)) {
    throw invalid('the envelope must be a JSON object');
  }
  if (typeof decoded.ok !== 'boolean') {
    throw invalid("field 'ok' must be a boolean");
  }
  if (typeof decoded.command !== 'string') {
    throw invalid("field 'command' must be a string");
  }
  if (
    decoded.sandbox_id !== undefined &&
    decoded.sandbox_id !== null &&
    typeof decoded.sandbox_id !== 'string'
  ) {
    throw invalid("field 'sandbox_id' must be a string or null");
  }
  if (
    decoded.timestamp !== undefined &&
    decoded.timestamp !== null &&
    typeof decoded.timestamp !== 'string'
  ) {
    throw invalid("field 'timestamp' must be a string or null");
  }
  if (!isPlainObject(decoded.data)) {
    throw invalid("field 'data' must be a JSON object");
  }

  let error: EtherErrorInfo | null = null;
  if (decoded.error !== undefined && decoded.error !== null) {
    if (!isPlainObject(decoded.error)) {
      throw invalid("field 'error' must be an object or null");
    }
    const code = decoded.error.code;
    const message = decoded.error.message;
    if (typeof code !== 'string' || code.trim().length === 0) {
      throw invalid("field 'error.code' must be a non-empty string");
    }
    if (typeof message !== 'string') {
      throw invalid("field 'error.message' must be a string");
    }
    error = { ...decoded.error, code, message } as EtherErrorInfo;
  }
  if (decoded.ok === false && error === null) {
    throw invalid("an ok:false envelope must carry error.code and error.message");
  }

  return Object.freeze({
    ok: decoded.ok,
    command: decoded.command,
    sandbox_id: typeof decoded.sandbox_id === 'string' ? decoded.sandbox_id : null,
    timestamp: typeof decoded.timestamp === 'string' ? decoded.timestamp : null,
    data: decoded.data,
    error
  });
}

function readString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === 'string' ? value : null;
}

function readBoolean(record: Record<string, unknown>, key: string): boolean | null {
  const value = record[key];
  return typeof value === 'boolean' ? value : null;
}

function readStringList(record: Record<string, unknown>, key: string): readonly string[] {
  const value = record[key];
  if (!Array.isArray(value)) return Object.freeze([]);
  return Object.freeze(value.filter((entry): entry is string => typeof entry === 'string'));
}

export interface EtherDoctorData {
  readonly edition: string | null;
  readonly status: string | null;
  readonly engine: string | null;
  readonly version: string | null;
  readonly socket_path: string | null;
  readonly rootless: boolean | null;
  readonly arch: string | null;
  readonly os: string | null;
  readonly warnings: readonly string[];
}

export function readDoctorData(data: Record<string, unknown>): EtherDoctorData {
  const record = isPlainObject(data) ? data : {};
  return {
    edition: readString(record, 'edition'),
    status: readString(record, 'status'),
    engine: readString(record, 'engine'),
    version: readString(record, 'version'),
    socket_path: readString(record, 'socket_path'),
    rootless: readBoolean(record, 'rootless'),
    arch: readString(record, 'arch'),
    os: readString(record, 'os'),
    warnings: readStringList(record, 'warnings')
  };
}

export interface EtherUpData {
  readonly env: Record<string, string>;
  readonly warnings: readonly string[];
}

export function readUpData(data: Record<string, unknown>): EtherUpData {
  const record = isPlainObject(data) ? data : {};
  const env: Record<string, string> = {};
  const rawEnv = record.env;
  if (isPlainObject(rawEnv)) {
    for (const [key, value] of Object.entries(rawEnv)) {
      if (typeof value === 'string') {
        env[key] = value;
      }
    }
  }
  return {
    env,
    warnings: readStringList(record, 'warnings')
  };
}

export interface EtherDownData {
  readonly status: string | null;
  readonly sandbox_id: string | null;
}

export function readDownData(data: Record<string, unknown>): EtherDownData {
  const record = isPlainObject(data) ? data : {};
  return {
    status: readString(record, 'status'),
    sandbox_id: readString(record, 'sandbox_id')
  };
}

export interface EtherPruneData {
  readonly removed_sandboxes: readonly string[];
  readonly removed_networks: readonly string[];
  readonly removedResourceCounts: Readonly<Record<string, number>>;
}

function readRemovedList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry === 'string' && entry.trim().length > 0) {
      out.push(entry.trim());
      continue;
    }
    if (isPlainObject(entry)) {
      const candidate = entry.id ?? entry.name ?? entry.sandbox_id ?? entry.network_id;
      if (typeof candidate === 'string' && candidate.trim().length > 0) {
        out.push(candidate.trim());
      }
    }
  }
  return out;
}

export function readPruneData(data: Record<string, unknown>): EtherPruneData {
  const record = isPlainObject(data) ? data : {};
  const removedResourceCounts: Record<string, number> = {};
  for (const [key, value] of Object.entries(record)) {
    if (key.startsWith('removed_') && Array.isArray(value)) {
      removedResourceCounts[key] = value.length;
    }
  }
  return {
    removed_sandboxes: Object.freeze(readRemovedList(record.removed_sandboxes)),
    removed_networks: Object.freeze(readRemovedList(record.removed_networks)),
    removedResourceCounts: Object.freeze(removedResourceCounts)
  };
}

/** Counts of all `removed_*` arrays EXCLUDING sandboxes and networks. */
export function readRemovedResourceCounts(
  prune: EtherPruneData
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const [key, count] of Object.entries(prune.removedResourceCounts)) {
    if (key === 'removed_sandboxes' || key === 'removed_networks') continue;
    counts[key] = count;
  }
  return counts;
}
