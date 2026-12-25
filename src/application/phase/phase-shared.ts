/**
 * codeloop - Shared phase application helpers (issue #593)
 */

import {
  PhaseCheckpoint,
  PhaseDefinition,
  PhaseOrchestrationError,
  PhaseOrchestrationCode,
  SecretRedactor,
  StateMachineSnapshot,
  PhaseStopRecord,
  PhaseVersionSource,
  STAGE_REVIEW,
  STAGE_TRIAGE
} from '../../domain';
import type {
  PhaseCheckpointRepository,
  PhaseDefinitionRepository
} from '../../ports';
import type { PhaseIssueSummary } from '../../domain';

export function redactFor(definition: PhaseDefinition, text: string): string {
  return SecretRedactor.redact(text, {
    extraPatterns: definition.reporting.redactPatterns
  });
}

export function truncateText(text: string, max = 400): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

export function redactAndTruncate(definition: PhaseDefinition, text: string, max = 400): string {
  return truncateText(redactFor(definition, text), max);
}

export function redactCheckpoint(
  definition: PhaseDefinition,
  checkpoint: PhaseCheckpoint
): PhaseCheckpoint {
  const redacted = SecretRedactor.redactValue(checkpoint.toJSON(), {
    extraPatterns: definition.reporting.redactPatterns
  });
  try {
    return PhaseCheckpoint.parse(redacted);
  } catch {
    return checkpoint;
  }
}

export function persistCheckpoint(
  definition: PhaseDefinition,
  repository: PhaseCheckpointRepository,
  checkpoint: PhaseCheckpoint,
  dryRun: boolean,
  wouldWrite: string[],
  description: string
): void {
  if (dryRun) {
    wouldWrite.push(description);
    return;
  }
  repository.save(redactCheckpoint(definition, checkpoint));
}

export function buildStop(
  definition: PhaseDefinition,
  code: string,
  reason: string,
  humanGate: boolean,
  now: Date
): PhaseStopRecord {
  return {
    code,
    reason: redactFor(definition, reason),
    humanGate,
    recordedAt: now.toISOString()
  };
}

export function blockedCheckpoint(
  checkpoint: PhaseCheckpoint,
  stop: PhaseStopRecord,
  now: Date
): PhaseCheckpoint {
  return checkpoint.withStop(stop, now).withStep('BLOCKED', undefined, now);
}

export function stopAndThrow(input: {
  readonly definition: PhaseDefinition;
  readonly checkpoint: PhaseCheckpoint;
  readonly repository: PhaseCheckpointRepository;
  readonly dryRun: boolean;
  readonly code: string;
  readonly reason: string;
  readonly humanGate?: boolean;
  readonly now: Date;
}): never {
  const stop = buildStop(
    input.definition,
    input.code,
    input.reason,
    input.humanGate === true,
    input.now
  );
  const next = blockedCheckpoint(input.checkpoint, stop, input.now);
  if (!input.dryRun) {
    input.repository.save(redactCheckpoint(input.definition, next));
  }
  throw new PhaseOrchestrationError(
    input.code as PhaseOrchestrationCode,
    input.reason,
    { phaseId: input.checkpoint.phaseId, stop }
  );
}

export function activeIssueSummary(
  checkpoint: PhaseCheckpoint
): PhaseIssueSummary | null {
  if (checkpoint.currentIssueIndex < 0 || checkpoint.currentIssueIndex >= checkpoint.issues.length) {
    return null;
  }
  return checkpoint.issues[checkpoint.currentIssueIndex];
}

export function computeRounds(snapshot: StateMachineSnapshot | null): {
  readonly triageRounds: number;
  readonly reviewRounds: number;
} {
  const history = snapshot && Array.isArray(snapshot.history) ? snapshot.history : [];
  let triageRounds = 0;
  let reviewRounds = 0;
  for (const entry of history) {
    const stage = String((entry as { stage?: unknown }).stage ?? '').toUpperCase();
    if (stage === STAGE_TRIAGE) triageRounds += 1;
    if (stage === STAGE_REVIEW) reviewRounds += 1;
  }
  return { triageRounds, reviewRounds };
}

export function extractTaskBranch(snapshot: StateMachineSnapshot | null): string | null {
  if (!snapshot) return null;
  const worktree = snapshot.worktree as Record<string, unknown> | null | undefined;
  if (worktree && typeof worktree.branch === 'string' && worktree.branch.trim().length > 0) {
    return worktree.branch.trim();
  }
  return null;
}

export function parseVersionText(
  raw: string,
  source: PhaseVersionSource
): string | null {
  if (source.kind === 'json') {
    try {
      const parsed = JSON.parse(raw);
      let value: unknown = parsed;
      for (const segment of source.field.split('.')) {
        if (value === null || typeof value !== 'object') return null;
        value = (value as Record<string, unknown>)[segment];
      }
      if (typeof value === 'string' || typeof value === 'number') {
        const text = String(value).trim();
        return text.length > 0 ? text : null;
      }
      return null;
    } catch {
      return null;
    }
  }
  try {
    const match = new RegExp(source.pattern).exec(raw);
    if (!match) return null;
    const captured = match[1] !== undefined ? match[1] : match[0];
    const text = String(captured).trim();
    return text.length > 0 ? text : null;
  } catch {
    return null;
  }
}

export async function loadDefinitionOrThrow(
  repository: PhaseDefinitionRepository,
  argument: string,
  workspaceDir: string
): Promise<{ readonly definition: PhaseDefinition; readonly definitionPath: string }> {
  const loaded = await Promise.resolve(repository.load({ argument, workspaceDir }));
  let definition: PhaseDefinition;
  try {
    definition = PhaseDefinition.parse(loaded.raw);
  } catch (err) {
    if (err instanceof PhaseOrchestrationError) {
      throw new PhaseOrchestrationError(
        err.reason,
        `${err.message} (definition: ${loaded.path})`,
        { ...(err.details ?? {}), definitionPath: loaded.path }
      );
    }
    throw err;
  }
  return { definition, definitionPath: loaded.path };
}
