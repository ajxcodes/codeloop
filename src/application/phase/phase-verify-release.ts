/**
 * codeloop - PhaseVerifyReleaseUseCase (issue #593)
 */

import {
  PhaseCheckpoint,
  PhaseOrchestrationError,
  MS_PER_SECOND,
  PHASE_STOP_CODES,
  formatFinalPhaseSummary,
  phaseSummaryMarker
} from '../../domain';
import type { GitHubGateway } from '../../ports';
import { postUmbrellaCommentOnce } from './phase-reporting';
import type { PhaseMechanicalResult, PhaseVerifyReleaseDependencies } from './types';
import {
  parseVersionText,
  persistCheckpoint,
  redactAndTruncate,
  redactFor,
  stopAndThrow
} from './phase-shared';
import { loadDefinitionOrThrow } from './phase-shared';

export class PhaseVerifyReleaseUseCase {
  private readonly definitionRepository;
  private readonly checkpointRepository;
  private readonly gitGateway;
  private readonly commandExecutor;
  private readonly githubGateway?: GitHubGateway;
  private readonly now: () => Date;

  constructor(deps: PhaseVerifyReleaseDependencies) {
    this.definitionRepository = deps.definitionRepository;
    this.checkpointRepository = deps.checkpointRepository;
    this.gitGateway = deps.gitGateway;
    this.commandExecutor = deps.commandExecutor;
    this.githubGateway = deps.githubGateway;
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
    const workspaceRoot = await this.gitGateway.resolveWorkspaceRoot(workspaceDir);
    const stop = (code: string, reason: string): never =>
      stopAndThrow({
        definition,
        checkpoint,
        repository: this.checkpointRepository,
        dryRun,
        code,
        reason,
        now
      });

    if (checkpoint.release.status !== 'MERGED' && checkpoint.release.status !== 'VERIFIED') {
      stop(
        PHASE_STOP_CODES.INVALID_STATE,
        `Release PR is not merged yet (status '${checkpoint.release.status}'); merge it before verifying the release.`
      );
    }

    const release = definition.release;
    const wouldWrite: string[] = [];
    if (!dryRun) {
      try {
        await this.gitGateway.fetchBaseBranch(release.baseBranch, workspaceRoot);
      } catch {
        // Local refs remain the fallback.
      }
    }
    const originRef = await this.gitGateway.resolveRef(`origin/${release.baseBranch}`, workspaceRoot);
    const localRef = await this.gitGateway.resolveRef(`refs/heads/${release.baseBranch}`, workspaceRoot);
    const baseRef = originRef ?? localRef ?? release.baseBranch;
    const rawVersion = await this.gitGateway.showFileAtRef(
      baseRef,
      release.versionSource.file,
      workspaceRoot
    );
    if (rawVersion === null) {
      stop(
        PHASE_STOP_CODES.RELEASE_VERSION_MISMATCH,
        `Could not read '${release.versionSource.file}' at '${baseRef}'.`
      );
    }
    const version = parseVersionText(rawVersion as string, release.versionSource);
    if (version !== release.targetVersion) {
      stop(
        PHASE_STOP_CODES.RELEASE_VERSION_MISMATCH,
        `Base branch '${release.baseBranch}' version is '${version ?? 'unreadable'}', expected '${release.targetVersion}'.`
      );
    }

    const tagName = `${release.tagPrefix}${release.targetVersion}`;
    const tagState = await this.gitGateway.resolveTagState({
      tag: tagName,
      workspaceDir: workspaceRoot,
      remote: true,
      dryRun
    });
    const tagPresent = Boolean(tagState.localSha || tagState.remoteSha);
    let tagNameRecorded: string | null = null;
    let tagShaRecorded: string | null = null;
    let tagSkippedEvidence: string;
    if (tagPresent) {
      if (release.tagPolicy === 'forbidden') {
        stop(PHASE_STOP_CODES.UNEXPECTED_TAG, `Tag '${tagName}' exists but tagPolicy is 'forbidden'.`);
      }
      if (tagState.localSha && tagState.remoteSha && tagState.localSha !== tagState.remoteSha) {
        stop(
          PHASE_STOP_CODES.TAG_MISMATCH,
          `Tag '${tagName}' differs between local (${tagState.localSha}) and remote (${tagState.remoteSha}).`
        );
      }
      const tagSha = tagState.localSha ?? tagState.remoteSha!;
      const baseTip = originRef ?? localRef ?? checkpoint.release.mergeCommit;
      if (!baseTip) {
        stop(PHASE_STOP_CODES.TAG_MISMATCH, `Cannot resolve base branch tip to verify tag '${tagName}'.`);
      }
      const onBase =
        tagSha === baseTip ||
        (await this.gitGateway.isAncestor(tagSha, baseTip as string, workspaceRoot));
      if (!onBase) {
        stop(
          PHASE_STOP_CODES.TAG_MISMATCH,
          `Tag '${tagName}' (${tagSha}) is not on base branch '${release.baseBranch}' (${baseTip}).`
        );
      }
      const rawAtTag = await this.gitGateway.showFileAtRef(
        tagSha,
        release.versionSource.file,
        workspaceRoot
      );
      const versionAtTag = rawAtTag ? parseVersionText(rawAtTag, release.versionSource) : null;
      if (versionAtTag !== release.targetVersion) {
        stop(
          PHASE_STOP_CODES.TAG_MISMATCH,
          `Version at tag '${tagName}' is '${versionAtTag ?? 'unreadable'}', expected '${release.targetVersion}'.`
        );
      }
      tagNameRecorded = tagName;
      tagShaRecorded = tagSha;
      tagSkippedEvidence = `tag ${tagName}@${tagSha} verified`;
    } else if (release.tagPolicy === 'required') {
      const observedAt = checkpoint.release.tagObservedAt ?? now.toISOString();
      const elapsedMs = Math.max(0, now.getTime() - Date.parse(observedAt));
      const timeoutMs = release.tagWaitTimeoutSeconds * MS_PER_SECOND;
      if (elapsedMs >= timeoutMs) {
        stop(
          PHASE_STOP_CODES.TAG_TIMEOUT,
          `Tag '${tagName}' did not appear within ${release.tagWaitTimeoutSeconds}s.`
        );
      }
      let observedCheckpoint = checkpoint;
      if (!checkpoint.release.tagObservedAt) {
        observedCheckpoint = checkpoint.withRelease({ tagObservedAt: observedAt }, now);
        persistCheckpoint(definition, this.checkpointRepository,
          observedCheckpoint,
          dryRun,
          wouldWrite,
          'record tag observation start'
        );
      } else if (dryRun) {
        wouldWrite.push(`record tag observation start for ${tagName}`);
      }
      const retryAfterSeconds = Math.max(
        1,
        Math.min(
          definition.waitPolicy.checkIntervalSeconds,
          Math.ceil((timeoutMs - elapsedMs) / MS_PER_SECOND)
        )
      );
      return {
        dryRun,
        phaseId: definition.id,
        checkpoint: dryRun ? checkpoint : observedCheckpoint,
        wouldWrite,
        awaitingTag: true,
        retryAfterSeconds,
        message: redactFor(
          definition,
          `Awaiting required tag '${tagName}' (timeout ${release.tagWaitTimeoutSeconds}s).`
        )
      };
    } else {
      tagSkippedEvidence = `tag skipped (${release.tagPolicy})`;
    }

    const baseEvidence = `base ${release.baseBranch} version ${version} matches ${release.targetVersion}; ${tagSkippedEvidence}`;
    let evidence = checkpoint.release.verificationEvidence ?? baseEvidence;

    const needsVerifyCommand =
      Boolean(release.verifyCommand) &&
      !(
        checkpoint.release.status === 'VERIFIED' &&
        checkpoint.release.verifiedVersion === release.targetVersion
      );

    if (needsVerifyCommand) {
      if (dryRun) {
        return {
          dryRun: true,
          phaseId: definition.id,
          checkpoint,
          wouldWrite: [`run release verify command: ${release.verifyCommand}`],
          message: `[dry-run] Would run release verification command: ${release.verifyCommand}`
        };
      }
      if (!this.commandExecutor) {
        stop(PHASE_STOP_CODES.CAPABILITY_MISSING, 'No command executor available to run release.verifyCommand.');
      }
      let commandResult;
      try {
        commandResult = await this.commandExecutor!.execute(release.verifyCommand as string, {
          cwd: workspaceRoot,
          timeoutMs: release.verifyTimeoutSeconds * MS_PER_SECOND
        });
      } catch (err) {
        stop(
          PHASE_STOP_CODES.RELEASE_VERIFICATION_FAILED,
          `Release verification command failed: ${err instanceof Error ? err.message : String(err)}`
        );
      }
      const output = redactAndTruncate(
        definition,
        `${commandResult!.stdout ?? ''}\n${commandResult!.stderr ?? ''}`.trim(),
        200
      );
      if (commandResult!.timedOut || commandResult!.exitCode !== 0) {
        stop(
          PHASE_STOP_CODES.RELEASE_VERIFICATION_FAILED,
          `Release verification command exited ${commandResult!.exitCode}${commandResult!.timedOut ? ' (timed out)' : ''}: ${output}`
        );
      }
      evidence = redactFor(
        definition,
        `${baseEvidence}; verify command passed${output ? `: ${output}` : ''}`
      );
    } else {
      evidence = redactFor(definition, evidence);
    }

    let next: PhaseCheckpoint = checkpoint.withRelease(
      {
        status: 'VERIFIED',
        prUrl: checkpoint.release.prUrl
          ? redactFor(definition, checkpoint.release.prUrl)
          : checkpoint.release.prUrl,
        label: release.expectedSemVerLabel,
        targetVersion: release.targetVersion,
        tagName: tagNameRecorded === null ? null : redactFor(definition, tagNameRecorded),
        tagSha: tagShaRecorded,
        verifiedVersion: version ?? release.targetVersion,
        verificationEvidence: evidence,
        stopReason: null
      },
      now
    );
    const hasPostReleaseChecks = definition.postRelease.checks.length > 0;
    if (hasPostReleaseChecks) {
      next = next.withStep('POST_RELEASE', undefined, now);
    } else if (!definition.reporting.updateUmbrella) {
      next = next.withStep('COMPLETE', undefined, now);
    } else if (checkpoint.reporting.finalSummaryPosted) {
      next = next.withStep('COMPLETE', undefined, now);
    } else if (dryRun) {
      wouldWrite.push(`post final phase summary to umbrella issue #${definition.umbrellaIssue}`);
      next = next.withStep('COMPLETE', undefined, now);
    } else {
      const summaryCheckpoint = next.withStep('POST_RELEASE', undefined, now);
      try {
        const posted = await postUmbrellaCommentOnce({
          definition,
          githubGateway: this.githubGateway,
          umbrellaIssue: definition.umbrellaIssue,
          marker: phaseSummaryMarker(definition.id),
          body: formatFinalPhaseSummary(definition, summaryCheckpoint),
          workspaceRoot,
          dryRun: false,
          wouldWrite
        });
        if (posted.posted || posted.alreadyPresent) {
          next = summaryCheckpoint
            .withReporting({ finalSummaryPosted: true }, now)
            .withStep('COMPLETE', undefined, now);
        } else {
          next = summaryCheckpoint.withStep('COMPLETE', undefined, now);
        }
      } catch (err) {
        if (err instanceof PhaseOrchestrationError) {
          stop(err.reason, err.message);
        }
        throw err;
      }
    }
    if (dryRun) {
      wouldWrite.push(`mark release VERIFIED for version ${release.targetVersion}`);
      return {
        dryRun: true,
        phaseId: definition.id,
        checkpoint,
        wouldWrite,
        message: `[dry-run] Would verify release version ${release.targetVersion} and tag '${tagNameRecorded ?? tagName}'.`
      };
    }
    persistCheckpoint(definition, this.checkpointRepository,
      next,
      false,
      wouldWrite,
      `mark release VERIFIED and advance to ${next.currentStep}`
    );
    return {
      dryRun: false,
      phaseId: definition.id,
      checkpoint: next,
      wouldWrite,
      message: redactFor(
        definition,
        `Verified release version ${release.targetVersion} on '${release.baseBranch}' (${evidence}).`
      )
    };
  }
}
