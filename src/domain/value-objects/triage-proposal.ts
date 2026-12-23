/**
 * codeloop - TriageProposal Value Object (issue #574)
 *
 * The ledger-ready record of a model-proposed triage routing decision and,
 * once a human (or a non-gated policy) approves it, of that approval.
 *
 * Frozen JSON shape before ajxcodes/projects#124:
 * - pending: `schemaVersion`, `action`, `notes`, `evidenceKeys`, `proposedAt`;
 * - approved adds `approvedBy` (`human` | `yolo` | `config`) and `approvedAt`.
 *
 * Pure domain value object: no I/O, no crypto, no external dependencies.
 */

import {
  TRIAGE_PROPOSAL_SCHEMA_VERSION,
  TRIAGE_APPROVAL_SOURCES,
  TRIAGE_DISPOSITION_ACTIONS,
  TriageApprovalSource,
  TriageDispositionAction
} from '../vocabulary';
import {
  STAGE_IMPLEMENT,
  STAGE_PLAN,
  STAGE_DISCOVERY,
  STAGE_COMPLETED,
  StageName
} from '../lifecycle-stages';
import { ValidationError } from '../errors';

export interface TriageProposalSerialized {
  readonly schemaVersion: 1;
  readonly action: TriageDispositionAction;
  readonly notes: string;
  readonly evidenceKeys: readonly string[];
  readonly proposedAt: string;
  readonly approvedBy?: TriageApprovalSource;
  readonly approvedAt?: string;
}

export interface TriageProposalProps {
  readonly action: TriageDispositionAction;
  readonly notes?: string;
  readonly evidenceKeys: readonly string[];
  readonly proposedAt?: string;
  readonly approvedBy?: TriageApprovalSource | null;
  readonly approvedAt?: string | null;
  readonly schemaVersion?: 1;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isApprovalSource(value: unknown): value is TriageApprovalSource {
  return (
    typeof value === 'string' &&
    (TRIAGE_APPROVAL_SOURCES as readonly string[]).includes(value)
  );
}

function isDispositionAction(value: unknown): value is TriageDispositionAction {
  return (
    typeof value === 'string' &&
    (TRIAGE_DISPOSITION_ACTIONS as readonly string[]).includes(value)
  );
}

function normalizeKeys(keys: readonly string[]): readonly string[] {
  if (!Array.isArray(keys)) {
    throw new ValidationError(
      'evidenceKeys',
      keys,
      'Triage proposal evidenceKeys must be an array of non-empty strings.'
    );
  }
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const key of keys) {
    if (typeof key !== 'string' || key.trim().length === 0) {
      throw new ValidationError(
        'evidenceKeys',
        key,
        'Triage proposal evidence keys must be non-empty strings.'
      );
    }
    const trimmed = key.trim();
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      unique.push(trimmed);
    }
  }
  return Object.freeze(unique);
}

function isParseableTimestamp(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    !Number.isNaN(Date.parse(value))
  );
}

export class TriageProposal {
  public readonly schemaVersion: 1;
  public readonly action: TriageDispositionAction;
  public readonly notes: string;
  public readonly evidenceKeys: readonly string[];
  public readonly proposedAt: string;
  public readonly approvedBy: TriageApprovalSource | null;
  public readonly approvedAt: string | null;

  constructor(props: TriageProposalProps) {
    if (!props || typeof props !== 'object') {
      throw new ValidationError('props', props, 'TriageProposal props must be an object.');
    }
    if (props.schemaVersion !== undefined && props.schemaVersion !== TRIAGE_PROPOSAL_SCHEMA_VERSION) {
      throw new ValidationError(
        'schemaVersion',
        props.schemaVersion,
        'Triage proposal schemaVersion must be 1.'
      );
    }
    if (!isDispositionAction(props.action)) {
      throw new ValidationError(
        'action',
        props.action,
        `Invalid triage proposal action '${String(props.action)}'. Must be one of: ${TRIAGE_DISPOSITION_ACTIONS.join(', ')}.`
      );
    }

    const notes = props.notes === undefined ? '' : props.notes;
    if (typeof notes !== 'string') {
      throw new ValidationError('notes', notes, 'Triage proposal notes must be a string.');
    }

    const evidenceKeys = normalizeKeys(props.evidenceKeys);
    const proposedAt =
      props.proposedAt === undefined ? new Date().toISOString() : props.proposedAt;
    if (!isParseableTimestamp(proposedAt)) {
      throw new ValidationError(
        'proposedAt',
        proposedAt,
        'Triage proposal proposedAt must be a parseable ISO timestamp.'
      );
    }

    const approvedBy =
      props.approvedBy === undefined || props.approvedBy === null ? null : props.approvedBy;
    const approvedAt =
      props.approvedAt === undefined || props.approvedAt === null ? null : props.approvedAt;

    if ((approvedBy === null) !== (approvedAt === null)) {
      throw new ValidationError(
        'approvedBy',
        approvedBy,
        'Triage proposal approval fields approvedBy and approvedAt must be both present or both absent.'
      );
    }
    if (approvedBy !== null) {
      if (!isApprovalSource(approvedBy)) {
        throw new ValidationError(
          'approvedBy',
          approvedBy,
          `Invalid triage approval source '${String(approvedBy)}'. Must be one of: ${TRIAGE_APPROVAL_SOURCES.join(', ')}.`
        );
      }
      if (!isParseableTimestamp(approvedAt)) {
        throw new ValidationError(
          'approvedAt',
          approvedAt,
          'Triage proposal approvedAt must be a parseable ISO timestamp.'
        );
      }
    }

    this.schemaVersion = TRIAGE_PROPOSAL_SCHEMA_VERSION;
    this.action = props.action;
    this.notes = notes;
    this.evidenceKeys = evidenceKeys;
    this.proposedAt = proposedAt;
    this.approvedBy = approvedBy;
    this.approvedAt = approvedAt;

    Object.freeze(this);
  }

  public get isPending(): boolean {
    return this.approvedBy === null;
  }

  public approve(
    approvedBy: TriageApprovalSource,
    approvedAt: string = new Date().toISOString()
  ): TriageProposal {
    return new TriageProposal({
      schemaVersion: TRIAGE_PROPOSAL_SCHEMA_VERSION,
      action: this.action,
      notes: this.notes,
      evidenceKeys: this.evidenceKeys,
      proposedAt: this.proposedAt,
      approvedBy,
      approvedAt
    });
  }

  /** Symmetric set inequality: catches new keys and disappeared/rolled keys. */
  public isStale(currentKeys: readonly string[]): boolean {
    const current = Array.isArray(currentKeys) ? currentKeys : [];
    return (
      current.some((key) => !this.evidenceKeys.includes(key)) ||
      this.evidenceKeys.some((key) => !current.includes(key))
    );
  }

  public toJSON(): TriageProposalSerialized {
    return {
      schemaVersion: TRIAGE_PROPOSAL_SCHEMA_VERSION,
      action: this.action,
      notes: this.notes,
      evidenceKeys: [...this.evidenceKeys],
      proposedAt: this.proposedAt,
      ...(this.approvedBy !== null && this.approvedAt !== null
        ? { approvedBy: this.approvedBy, approvedAt: this.approvedAt }
        : {})
    };
  }

  /** Non-throwing parser for snapshots and ledger replay events. */
  public static fromJSON(json: unknown): TriageProposal | null {
    if (!isPlainObject(json)) {
      return null;
    }
    if (json.schemaVersion !== TRIAGE_PROPOSAL_SCHEMA_VERSION) {
      return null;
    }
    if (
      !Array.isArray(json.evidenceKeys) ||
      !json.evidenceKeys.every((key) => typeof key === 'string')
    ) {
      return null;
    }
    if (typeof json.notes !== 'string' || typeof json.proposedAt !== 'string') {
      return null;
    }

    const hasApprovedBy = 'approvedBy' in json;
    const hasApprovedAt = 'approvedAt' in json;
    if (hasApprovedBy !== hasApprovedAt) {
      return null;
    }

    let approvedBy: TriageApprovalSource | null = null;
    let approvedAt: string | null = null;
    if (hasApprovedBy && hasApprovedAt) {
      if (typeof json.approvedBy !== 'string' || typeof json.approvedAt !== 'string') {
        return null;
      }
      approvedBy = json.approvedBy as TriageApprovalSource;
      approvedAt = json.approvedAt;
    }

    try {
      return new TriageProposal({
        schemaVersion: TRIAGE_PROPOSAL_SCHEMA_VERSION,
        action: json.action as TriageDispositionAction,
        notes: json.notes,
        evidenceKeys: json.evidenceKeys,
        proposedAt: json.proposedAt,
        approvedBy,
        approvedAt
      });
    } catch {
      return null;
    }
  }
}

/** Single action -> target stage map shared by apply, approve and directives. */
export function triageTargetStageForAction(action: TriageDispositionAction): StageName {
  switch (action) {
    case 'implement':
      return STAGE_IMPLEMENT;
    case 'plan':
      return STAGE_PLAN;
    case 'discovery':
      return STAGE_DISCOVERY;
    case 'completed':
    case 'dismiss':
      return STAGE_COMPLETED;
    default:
      return STAGE_COMPLETED;
  }
}
