/**
 * codeloop - Phase reset and resume (issue #593)
 */

import { PhaseOrchestrationError, PHASE_STOP_CODES } from '../../domain';
import type {
  PhaseBaseDependencies,
  PhaseMechanicalResult
} from './types';

export type PhaseResetDependencies = PhaseBaseDependencies;
export type PhaseResumeDependencies = PhaseBaseDependencies;

export class PhaseResetUseCase {
  private readonly checkpointRepository;

  constructor(deps: PhaseResetDependencies) {
    this.checkpointRepository = deps.checkpointRepository;
  }

  public async execute(params: {
    readonly phaseId: string;
    readonly dryRun?: boolean;
  }): Promise<{ readonly dryRun: boolean; readonly phaseId: string; readonly removed: boolean; readonly wouldDelete: boolean; readonly path: string; readonly wouldWrite: readonly string[] }> {
    const dryRun = params.dryRun === true;
    // Validates the phase id before constructing any path.
    const path = this.checkpointRepository.getCheckpointPath(params.phaseId);
    if (dryRun) {
      return {
        dryRun: true,
        phaseId: params.phaseId,
        removed: false,
        wouldDelete: true,
        path,
        wouldWrite: [`delete phase checkpoint ${path}`]
      };
    }
    const removed = Boolean(await Promise.resolve(this.checkpointRepository.reset(params.phaseId)));
    if (!removed) {
      throw new PhaseOrchestrationError(
        PHASE_STOP_CODES.RESET_REFUSED,
        `No phase checkpoint exists for '${params.phaseId}' at ${path}.`,
        { phaseId: params.phaseId, path }
      );
    }
    return {
      dryRun: false,
      phaseId: params.phaseId,
      removed: true,
      wouldDelete: false,
      path,
      wouldWrite: []
    };
  }
}

export class PhaseResumeUseCase {
  private readonly checkpointRepository;
  private readonly now: () => Date;

  constructor(deps: PhaseResumeDependencies) {
    this.checkpointRepository = deps.checkpointRepository;
    this.now = deps.now ?? (() => new Date());
  }

  public async execute(params: {
    readonly phaseId: string;
    readonly workspaceDir?: string;
    readonly dryRun?: boolean;
  }): Promise<PhaseMechanicalResult> {
    const dryRun = params.dryRun === true;
    const phaseId = params.phaseId;
    const checkpoint = await Promise.resolve(this.checkpointRepository.load(phaseId));
    if (!checkpoint) {
      throw new PhaseOrchestrationError(
        PHASE_STOP_CODES.INVALID_STATE,
        `No phase checkpoint exists for '${phaseId}'.`,
        { phaseId }
      );
    }
    if (!checkpoint.stop) {
      return {
        dryRun,
        phaseId,
        checkpoint,
        wouldWrite: [],
        message: `Phase '${phaseId}' is not stopped; nothing to resume.`
      };
    }
    const now = this.now();
    let next = checkpoint.withStop(null, now);
    if (next.currentStep === 'BLOCKED') {
      const issue = activeIssueNumber(next);
      if (next.currentIssueIndex < next.issues.length) {
        const summary = next.issues[next.currentIssueIndex];
        if (summary.status === 'MERGED') {
          next = next.withStep('SYNC', undefined, now);
        } else if (summary.status === 'SYNCED') {
          if (next.currentIssueIndex + 1 < next.issues.length) {
            next = next.withStep('ISSUE', next.currentIssueIndex + 1, now);
          } else {
            next = next.withStep('RELEASE', next.issues.length, now);
          }
        } else {
          next = next.withStep('ISSUE', undefined, now);
        }
      } else if (next.release.status === 'MERGED') {
        next = next.withStep('VERIFY_RELEASE', undefined, now);
      } else if (
        next.release.status === 'PR_OPEN' ||
        next.release.status === 'CHECKS_PENDING' ||
        next.release.status === 'CHECKS_PASSED'
      ) {
        next = next.withStep('RELEASE_CHECKS', undefined, now);
      } else if (next.release.status === 'VERIFIED') {
        next = next.withStep('POST_RELEASE', undefined, now);
      } else {
        next = next.withStep('RELEASE', undefined, now);
      }
      void issue;
    }
    const wouldWrite: string[] = [];
    if (dryRun) {
      wouldWrite.push(`clear stop on phase checkpoint ${phaseId}`);
    } else {
      await Promise.resolve(this.checkpointRepository.save(next));
    }
    return {
      dryRun,
      phaseId,
      checkpoint: dryRun ? checkpoint : next,
      wouldWrite,
      message: `Resumed phase '${phaseId}' after stop '${checkpoint.stop.code}'.`
    };
  }
}

function activeIssueNumber(checkpoint: { readonly currentIssueIndex: number; readonly issues: readonly { readonly issue: number }[] }): number | null {
  if (checkpoint.currentIssueIndex < checkpoint.issues.length) {
    return checkpoint.issues[checkpoint.currentIssueIndex].issue;
  }
  return null;
}
