/**
 * codeloop - PhasePostReleaseUseCase and PhaseRecordCheckUseCase (issue #593)
 */

import {
  PhaseCheckpoint,
  PhaseOrchestrationError,
  PhasePostReleaseCheckRecord,
  MS_PER_SECOND,
  PHASE_DEFAULT_CHECK_TIMEOUT_SECONDS,
  PHASE_STOP_CODES
} from '../../domain';
import type {
  PhaseMechanicalResult,
  PhasePostReleaseDependencies,
  PhaseRecordCheckDependencies
} from './types';
import {
  persistCheckpoint,
  redactAndTruncate,
  redactFor
} from './phase-shared';
import { loadDefinitionOrThrow } from './phase-shared';

function overallStatus(records: readonly PhasePostReleaseCheckRecord[]): PhaseCheckpoint['postRelease']['status'] {
  if (records.some((record) => record.status === 'blocked')) return 'BLOCKED';
  if (records.some((record) => record.status === 'failed')) return 'FAILED';
  if (records.length > 0 && records.every((r) => r.status === 'passed' || r.status === 'skipped')) {
    return 'PASSED';
  }
  if (records.some((r) => r.status !== 'pending')) return 'IN_PROGRESS';
  return 'PENDING';
}

export class PhasePostReleaseUseCase {
  private readonly definitionRepository;
  private readonly checkpointRepository;
  private readonly commandExecutor;
  private readonly now: () => Date;

  constructor(deps: PhasePostReleaseDependencies) {
    this.definitionRepository = deps.definitionRepository;
    this.checkpointRepository = deps.checkpointRepository;
    this.commandExecutor = deps.commandExecutor;
    this.now = deps.now ?? (() => new Date());
  }

  public async execute(params: {
    readonly phaseId: string;
    readonly workspaceDir?: string;
    readonly dryRun?: boolean;
  }): Promise<PhaseMechanicalResult> {
    const dryRun = params.dryRun === true;
    const workspaceDir = params.workspaceDir || process.cwd();
    const now = this.now();
    const { definition } = await loadDefinitionOrThrow(
      this.definitionRepository,
      params.phaseId,
      workspaceDir
    );
    const checkpoint = await Promise.resolve(
      this.checkpointRepository.load(definition.id)
    );
    if (!checkpoint) {
      throw new PhaseOrchestrationError(PHASE_STOP_CODES.INVALID_STATE, `No phase checkpoint exists for '${definition.id}'.`, { phaseId: definition.id });
    }
    if (checkpoint.stop) {
      throw new PhaseOrchestrationError(
        checkpoint.stop.code as never,
        checkpoint.stop.reason,
        { phaseId: definition.id, stop: checkpoint.stop }
      );
    }
    const wouldWrite: string[] = [];
    let current = checkpoint;

    for (const check of definition.postRelease.checks) {
      if (check.type !== 'command') continue;
      const record = current.postRelease.checks.find((r) => r.id === check.id);
      if (record && record.status !== 'pending') continue;
      if (dryRun) {
        wouldWrite.push(`run post-release command check '${check.id}': ${check.command}`);
        continue;
      }
      if (!this.commandExecutor) {
        throw new PhaseOrchestrationError(
          PHASE_STOP_CODES.CAPABILITY_MISSING,
          `No command executor available to run post-release check '${check.id}'.`
        );
      }
      const timeoutMs = (check.timeoutSeconds ?? PHASE_DEFAULT_CHECK_TIMEOUT_SECONDS) * MS_PER_SECOND;
      let commandResult;
      let commandError: string | null = null;
      try {
        commandResult = await this.commandExecutor.execute(check.command as string, {
          cwd: workspaceDir,
          timeoutMs
        });
      } catch (err) {
        commandError = err instanceof Error ? err.message : String(err);
      }
      let status: PhasePostReleaseCheckRecord['status'];
      let reason: string | null = null;
      const outputText = commandResult
        ? `${commandResult.stdout ?? ''}\n${commandResult.stderr ?? ''}`.trim()
        : '';
      if (commandError) {
        status = 'failed';
        reason = `Command threw: ${redactAndTruncate(definition, commandError, 200)}`;
      } else if (commandResult!.timedOut) {
        status = 'failed';
        reason = `Command timed out after ${check.timeoutSeconds ?? PHASE_DEFAULT_CHECK_TIMEOUT_SECONDS}s`;
      } else if (commandResult!.exitCode !== 0) {
        status = 'failed';
        reason = `Command exited ${commandResult!.exitCode}`;
      } else {
        status = 'passed';
      }
      let evidence = redactAndTruncate(definition, outputText, 400);
      if (commandResult?.timedOut && commandResult.combinedOutput) {
        evidence = redactAndTruncate(definition, commandResult.combinedOutput, 400);
      }

      if (check.readOnly === false && check.restoreCommand) {
        let restoreError: string | null = null;
        let restoreFailed = false;
        let restoreOutput = '';
        try {
          const restore = await this.commandExecutor.execute(check.restoreCommand, {
            cwd: workspaceDir,
            timeoutMs
          });
          restoreOutput = `${restore.stdout ?? ''}\n${restore.stderr ?? ''}`.trim();
          if (restore.timedOut || restore.exitCode !== 0) {
            restoreFailed = true;
            restoreError = `Restore command exited ${restore.exitCode}${restore.timedOut ? ' (timed out)' : ''}`;
          }
        } catch (err) {
          restoreFailed = true;
          restoreError = `Restore command threw: ${err instanceof Error ? err.message : String(err)}`;
        }
        const restoreEvidence = redactAndTruncate(definition, restoreOutput, 200);
        evidence = redactAndTruncate(
          definition,
          [evidence, `restore: ${restoreEvidence || 'ok'}`].filter(Boolean).join('; '),
          400
        );
        if (restoreFailed) {
          status = 'blocked';
          reason = `Restoration failed: ${redactAndTruncate(definition, restoreError ?? 'unknown error', 200)}`;
        }
      }

      const newRecord: PhasePostReleaseCheckRecord = {
        id: check.id,
        status,
        reason: reason === null ? null : redactFor(definition, reason),
        evidence: evidence.length > 0 ? evidence : null,
        recordedAt: now.toISOString()
      };
      current = replaceCheck(current, newRecord, now);
      persistCheckpoint(definition, this.checkpointRepository,
        current,
        false,
        wouldWrite,
        `record post-release check '${check.id}' as ${status}`
      );
    }

    const status = overallStatus(current.postRelease.checks);
    if (status !== current.postRelease.status) {
      current = current.withPostRelease({ status }, now);
      if (!dryRun) {
        persistCheckpoint(definition, this.checkpointRepository,
          current,
          false,
          wouldWrite,
          `update post-release status to ${status}`
        );
      }
    } else if (dryRun) {
      // No writes in dry-run.
    }

    const pendingChecklist = definition.postRelease.checks
      .filter((check) => {
        if (check.type !== 'checklist') return false;
        const record = current.postRelease.checks.find((r) => r.id === check.id);
        return !record || record.status === 'pending';
      })
      .map((check) => check.id);
    const failedChecks = current.postRelease.checks
      .filter((record) => record.status === 'failed' || record.status === 'blocked')
      .map((record) => record.id);
    return {
      dryRun,
      phaseId: definition.id,
      checkpoint: dryRun ? checkpoint : current,
      wouldWrite,
      message: dryRun
        ? `[dry-run] Would run ${wouldWrite.length} post-release command check(s).`
        : failedChecks.length > 0
          ? `Post-release checks failed or blocked: ${failedChecks.join(', ')}.`
          : `Post-release command checks processed; pending checklist: ${pendingChecklist.join(', ') || 'none'}.`,
      pendingChecklist,
      failedChecks
    };
  }
}

function replaceCheck(
  checkpoint: PhaseCheckpoint,
  record: PhasePostReleaseCheckRecord,
  now: Date
): PhaseCheckpoint {
  const existing = checkpoint.postRelease.checks;
  const found = existing.some((entry) => entry.id === record.id);
  const checks = found
    ? existing.map((entry) => (entry.id === record.id ? record : entry))
    : [...existing, record];
  const status = overallStatus(checks);
  return checkpoint.withPostRelease({ status, checks }, now);
}

export class PhaseRecordCheckUseCase {
  private readonly definitionRepository;
  private readonly checkpointRepository;
  private readonly now: () => Date;

  constructor(deps: PhaseRecordCheckDependencies) {
    this.definitionRepository = deps.definitionRepository;
    this.checkpointRepository = deps.checkpointRepository;
    this.now = deps.now ?? (() => new Date());
  }

  public async execute(params: {
    readonly phaseId: string;
    readonly checkId: string;
    readonly status: string;
    readonly reason?: string | null;
    readonly workspaceDir?: string;
    readonly dryRun?: boolean;
  }): Promise<PhaseMechanicalResult> {
    const dryRun = params.dryRun === true;
    const workspaceDir = params.workspaceDir || process.cwd();
    const now = this.now();
    const { definition } = await loadDefinitionOrThrow(
      this.definitionRepository,
      params.phaseId,
      workspaceDir
    );
    const checkpoint = await Promise.resolve(
      this.checkpointRepository.load(definition.id)
    );
    if (!checkpoint) {
      throw new PhaseOrchestrationError(PHASE_STOP_CODES.INVALID_STATE, `No phase checkpoint exists for '${definition.id}'.`, { phaseId: definition.id });
    }
    const defCheck = definition.postRelease.checks.find((check) => check.id === params.checkId);
    if (!defCheck) {
      throw new PhaseOrchestrationError(
        PHASE_STOP_CODES.RECORD_REFUSED,
        `Unknown post-release check '${params.checkId}'.`,
        { checkId: params.checkId }
      );
    }
    if (defCheck.type !== 'checklist') {
      throw new PhaseOrchestrationError(
        PHASE_STOP_CODES.RECORD_REFUSED,
        `Post-release check '${params.checkId}' is a command check and cannot be recorded manually.`,
        { checkId: params.checkId }
      );
    }
    const statuses = ['passed', 'failed', 'skipped', 'blocked'] as const;
    if (!statuses.includes(params.status as (typeof statuses)[number])) {
      throw new PhaseOrchestrationError(
        PHASE_STOP_CODES.RECORD_REFUSED,
        `Invalid manual check status '${params.status}'; expected passed|failed|skipped|blocked.`,
        { checkId: params.checkId }
      );
    }
    const status = params.status as (typeof statuses)[number];
    const reasonRaw = params.reason === undefined || params.reason === null ? '' : params.reason.trim();
    if (status !== 'passed' && reasonRaw.length === 0) {
      throw new PhaseOrchestrationError(
        PHASE_STOP_CODES.RECORD_REFUSED,
        `A non-empty --reason is required to record check '${params.checkId}' as '${status}'.`,
        { checkId: params.checkId }
      );
    }
    const reason = reasonRaw.length > 0 ? redactFor(definition, reasonRaw) : null;

    const existing = checkpoint.postRelease.checks.find((r) => r.id === params.checkId);
    if (existing && existing.status !== 'pending') {
      const sameStatus = existing.status === status;
      const sameReason = (existing.reason ?? '') === (reason ?? '');
      if (sameStatus && sameReason) {
        return {
          dryRun,
          phaseId: definition.id,
          checkpoint,
          wouldWrite: [],
          message: `Check '${params.checkId}' is already recorded as '${status}'; unchanged.`
        };
      }
      throw new PhaseOrchestrationError(
        PHASE_STOP_CODES.RECORD_REFUSED,
        `Check '${params.checkId}' is already recorded as '${existing.status}'; refusing conflicting '${status}'.`,
        { checkId: params.checkId, existing: existing.status, requested: status }
      );
    }

    const record: PhasePostReleaseCheckRecord = {
      id: params.checkId,
      status,
      reason,
      evidence: redactFor(definition, `Manually recorded via record-check: ${status}`),
      recordedAt: now.toISOString()
    };
    let current = replaceCheck(checkpoint, record, now);
    const wouldWrite: string[] = [];
    if (dryRun) {
      wouldWrite.push(`record check '${params.checkId}' as ${status}`);
      return {
        dryRun: true,
        phaseId: definition.id,
        checkpoint,
        wouldWrite,
        message: `[dry-run] Would record check '${params.checkId}' as '${status}'.`
      };
    }
    current = current.withPostRelease(
      { status: overallStatus(current.postRelease.checks) },
      now
    );
    persistCheckpoint(definition, this.checkpointRepository,
      current,
      false,
      wouldWrite,
      `record manual check '${params.checkId}' as ${status}`
    );
    return {
      dryRun: false,
      phaseId: definition.id,
      checkpoint: current,
      wouldWrite,
      message: `Recorded check '${params.checkId}' as '${status}'.`
    };
  }
}
