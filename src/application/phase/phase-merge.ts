/**
 * codeloop - PhaseMergeUseCase (issue #593)
 */

import {
  PhaseCheckpoint,
  PhaseDefinition,
  PhaseIssueSummary,
  PhaseOrchestrationError,
  PHASE_STOP_CODES,
  MS_PER_SECOND,
  PHASE_REGEX_MERGE_HEAD_HINT,
  PHASE_REGEX_MERGE_CHANGE_HINT
} from '../../domain';
import type { PhaseMechanicalResult } from './types';
import {
  activeIssueSummary,
  computeRounds,
  extractTaskBranch,
  persistCheckpoint,
  redactCheckpoint,
  redactAndTruncate,
  redactFor,
  stopAndThrow
} from './phase-shared';
import { evaluatePrChecks, resolveIssuePr, roundCapStop } from './phase-pr';
import { loadDefinitionOrThrow } from './phase-shared';
import type { PhaseMergeDependencies } from './types';

export class PhaseMergeUseCase {
  private readonly definitionRepository;
  private readonly checkpointRepository;
  private readonly githubGateway;
  private readonly issueReader;
  private readonly now: () => Date;

  constructor(deps: PhaseMergeDependencies) {
    this.definitionRepository = deps.definitionRepository;
    this.checkpointRepository = deps.checkpointRepository;
    this.githubGateway = deps.githubGateway;
    this.issueReader = deps.issueReader;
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
    return this.run({
      definition,
      checkpoint,
      workspaceDir,
      dryRun,
      now
    });
  }

  private async run(input: {
    readonly definition: PhaseDefinition;
    readonly checkpoint: PhaseCheckpoint;
    readonly workspaceDir: string;
    readonly dryRun: boolean;
    readonly now: Date;
  }): Promise<PhaseMechanicalResult> {
    const { definition, checkpoint, workspaceDir, dryRun, now } = input;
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

    const index = checkpoint.currentIssueIndex;
    const summary = activeIssueSummary(checkpoint);
    if (!summary || index >= definition.issues.length) {
      stop(PHASE_STOP_CODES.PR_UNRESOLVED, 'No active issue is available to merge.');
    }
    const activeSummary = summary as PhaseIssueSummary;
    const issueNumber = activeSummary.issue;
    const workspaceRoot = workspaceDir;

    if (activeSummary.status === 'MERGED' && activeSummary.mergeCommit) {
      if (
        this.githubGateway?.fetchPullRequestByNumber &&
        activeSummary.prNumber
      ) {
        try {
          const live = await Promise.resolve(
            this.githubGateway.fetchPullRequestByNumber(activeSummary.prNumber, { cwd: workspaceRoot })
          );
          if (live?.state === 'MERGED' && live.mergeCommitSha && live.mergeCommitSha !== activeSummary.mergeCommit) {
            stop(
              PHASE_STOP_CODES.MERGE_COMMIT_UNVERIFIABLE,
              `Recorded merge commit '${activeSummary.mergeCommit}' differs from live merge commit '${live.mergeCommitSha}'.`
            );
          }
        } catch {
          // Persisted verified merge commit remains the evidence.
        }
      }
      return {
        dryRun,
        phaseId: definition.id,
        checkpoint,
        wouldWrite: [],
        message: `Issue #${issueNumber} PR is already merged at ${activeSummary.mergeCommit}; nothing to do.`
      };
    }

    const snapshot = await this.issueReader.readSnapshot(issueNumber);
    const taskBranch = extractTaskBranch(snapshot);
    const resolved = await resolveIssuePr(this.githubGateway, {
      collectorBranch: definition.collectorBranch,
      taskBranch,
      workspaceRoot
    });
    if (!resolved.ok) {
      stop(resolved.code, resolved.reason);
    }
    const pr = (resolved as { ok: true; pr: import('./types').PhasePrView }).pr;
    if (activeSummary.headSha && activeSummary.headSha !== pr.headSha) {
      stop(
        PHASE_STOP_CODES.PR_HEAD_SHA_CHANGED,
        `PR #${pr.number} head SHA changed from recorded '${activeSummary.headSha}' to '${pr.headSha}'.`
      );
    }
    const rounds = computeRounds(snapshot);
    const cap = roundCapStop(
      rounds.triageRounds,
      rounds.reviewRounds,
      definition.waitPolicy.maxTriageRounds,
      definition.waitPolicy.maxReviewRounds
    );
    if (cap) stop(cap.code, cap.reason);

    if (pr.state === 'MERGED') {
      let mergeCommit = pr.mergeCommitSha;
      if (!mergeCommit && this.githubGateway?.fetchPullRequestByNumber) {
        try {
          const live = await Promise.resolve(
            this.githubGateway.fetchPullRequestByNumber(pr.number, { cwd: workspaceRoot })
          );
          mergeCommit = live?.mergeCommitSha ?? null;
        } catch {
          mergeCommit = null;
        }
      }
      mergeCommit = mergeCommit ?? activeSummary.mergeCommit;
      if (!mergeCommit) stop(PHASE_STOP_CODES.MERGE_COMMIT_UNVERIFIABLE, `Merged PR #${pr.number} did not report a merge commit.`);
      let next = checkpoint.withIssue(
        index,
        {
          status: 'MERGED',
          mergeCommit: mergeCommit as string,
          prNumber: pr.number,
          prUrl: redactFor(definition, pr.url),
          headSha: pr.headSha,
          baseBranch: redactFor(definition, pr.baseBranch),
          headBranch: redactFor(definition, pr.headBranch),
          triageRounds: rounds.triageRounds,
          reviewRounds: rounds.reviewRounds
        },
        now
      );
      next = next.withStep('SYNC', index, now);
      const wouldWrite: string[] = [];
      persistCheckpoint(definition, this.checkpointRepository, next, dryRun, wouldWrite, `record idempotent merge of PR #${pr.number}`);
      return {
        dryRun,
        phaseId: definition.id,
        checkpoint: dryRun ? checkpoint : next,
        wouldWrite,
        message: `PR #${pr.number} is already merged at ${mergeCommit as string}.`
      };
    }
    if (pr.state === 'CLOSED') {
      stop(PHASE_STOP_CODES.PR_CLOSED_UNMERGED, `PR #${pr.number} is CLOSED without being merged.`);
    }

    const directive = await this.issueReader.getDirective(issueNumber, {
      dryRun,
      workspaceDir,
      phaseId: definition.id
    });
    if (
      directive.actionType !== 'completed' &&
      directive.actionType !== 'preflight' &&
      directive.actionType !== 'advance'
    ) {
      stop(
        PHASE_STOP_CODES.INVALID_STATE,
        `Issue #${issueNumber} still has an active issue-level directive (${directive.actionType}); refusing to merge before TRIAGE/gates finish.`
      );
    }

    const checks = await evaluatePrChecks(this.githubGateway, pr.number, workspaceRoot);
    if (checks.outcome === 'failed') stop(PHASE_STOP_CODES.CHECKS_FAILED, checks.detail);
    if (checks.outcome === 'pending' || checks.outcome === 'infra_error') {
      const summaryForChecks = checkpoint.issues[index];
      const checksStartedAt = summaryForChecks.checksStartedAt ?? now.toISOString();
      const elapsedMs = Math.max(0, now.getTime() - Date.parse(checksStartedAt));
      const timeoutMs = definition.waitPolicy.checkTimeoutSeconds * MS_PER_SECOND;
      if (elapsedMs >= timeoutMs) {
        stop(
          checks.outcome === 'infra_error'
            ? PHASE_STOP_CODES.CHECKS_INFRA_ERROR
            : PHASE_STOP_CODES.CHECKS_TIMEOUT,
          checks.detail
        );
      }
      const retryAfterSeconds = Math.max(
        1,
        Math.min(
          definition.waitPolicy.checkIntervalSeconds,
          Math.ceil((timeoutMs - elapsedMs) / MS_PER_SECOND)
        )
      );
      if (dryRun) {
        return {
          dryRun: true,
          phaseId: definition.id,
          checkpoint,
          wouldWrite: [`await PR #${pr.number} checks (${retryAfterSeconds}s retry)`],
          message: `[dry-run] Checks for PR #${pr.number} are still pending; would await and retry in ${retryAfterSeconds}s.`
        };
      }
      const awaited = checkpoint
        .withIssue(
          index,
          {
            status: 'CHECKS_PENDING',
            checksResult: checks.outcome === 'infra_error' ? 'infra_error' : 'pending',
            checksStartedAt,
            checksDetail: redactAndTruncate(definition, checks.detail)
          },
          now
        )
        .withStep('AWAIT_CHECKS', index, now);
      await Promise.resolve(this.checkpointRepository.save(redactCheckpoint(definition, awaited)));
      throw new PhaseOrchestrationError(
        checks.outcome === 'infra_error'
          ? PHASE_STOP_CODES.CHECKS_INFRA_ERROR
          : PHASE_STOP_CODES.CHECKS_PENDING,
        `Checks for PR #${pr.number} are not green yet: ${checks.detail}. Retry after ${retryAfterSeconds}s.`,
        { phaseId: definition.id, retryAfterSeconds, prNumber: pr.number }
      );
    }
    if (checks.outcome === 'none') {
      const summaryForChecks = checkpoint.issues[index];
      const checksStartedAt = summaryForChecks.checksStartedAt ?? now.toISOString();
      const elapsedMs = Math.max(0, now.getTime() - Date.parse(checksStartedAt));
      const graceMs = definition.waitPolicy.noChecksGraceSeconds * MS_PER_SECOND;
      if (elapsedMs < graceMs) {
        const retryAfterSeconds = Math.max(
          1,
          Math.min(
            definition.waitPolicy.checkIntervalSeconds,
            Math.ceil((graceMs - elapsedMs) / MS_PER_SECOND)
          )
        );
        if (dryRun) {
          return {
            dryRun: true,
            phaseId: definition.id,
            checkpoint,
            wouldWrite: [`await PR #${pr.number} no-checks grace (${retryAfterSeconds}s retry)`],
            message: `[dry-run] PR #${pr.number} reported no checks; would await no-checks grace (${retryAfterSeconds}s remaining).`
          };
        }
        const awaited = checkpoint
          .withIssue(
            index,
            {
              status: 'CHECKS_PENDING',
              checksResult: 'none',
              checksStartedAt,
              checksDetail: redactAndTruncate(definition, checks.detail)
            },
            now
          )
          .withStep('AWAIT_CHECKS', index, now);
        await Promise.resolve(this.checkpointRepository.save(redactCheckpoint(definition, awaited)));
        throw new PhaseOrchestrationError(
          PHASE_STOP_CODES.CHECKS_PENDING,
          `PR #${pr.number} reported no checks; waiting no-checks grace (${retryAfterSeconds}s remaining).`,
          { phaseId: definition.id, retryAfterSeconds, prNumber: pr.number }
        );
      }
      if (!definition.mergePolicy.allowNoChecks) {
        stop(PHASE_STOP_CODES.NO_CHECKS_BLOCKED, `PR #${pr.number} reported no checks and allowNoChecks is false.`);
      }
    }

    const commentGraceMs = definition.waitPolicy.commentGraceSeconds * MS_PER_SECOND;
    const commentGraceStartedAt =
      checkpoint.issues[index].commentGraceStartedAt ?? now.toISOString();
    const commentGraceElapsedMs = Math.max(0, now.getTime() - Date.parse(commentGraceStartedAt));
    if (commentGraceElapsedMs < commentGraceMs) {
      const remainingMs = commentGraceMs - commentGraceElapsedMs;
      const retryAfterSeconds = Math.max(
        1,
        Math.min(
          definition.waitPolicy.checkIntervalSeconds,
          Math.ceil(remainingMs / MS_PER_SECOND)
        )
      );
      if (dryRun) {
        return {
          dryRun: true,
          phaseId: definition.id,
          checkpoint,
          wouldWrite: [
            `wait for comment grace on PR #${pr.number} (${retryAfterSeconds}s remaining)`,
            `merge PR #${pr.number} after comment grace expires`
          ],
          message: `[dry-run] Comment grace for PR #${pr.number} has not elapsed (${retryAfterSeconds}s remaining).`
        };
      }
      const awaited = checkpoint
        .withIssue(index, { commentGraceStartedAt }, now)
        .withStep('AWAIT_CHECKS', index, now);
      await Promise.resolve(this.checkpointRepository.save(redactCheckpoint(definition, awaited)));
      throw new PhaseOrchestrationError(
        PHASE_STOP_CODES.COMMENT_GRACE_PENDING,
        `Comment grace window (${definition.waitPolicy.commentGraceSeconds}s) for PR #${pr.number} has not elapsed; retry after ${retryAfterSeconds}s.`,
        { phaseId: definition.id, retryAfterSeconds, prNumber: pr.number }
      );
    }

    if (dryRun) {
      return {
        dryRun: true,
        phaseId: definition.id,
        checkpoint,
        wouldWrite: [`merge PR #${pr.number} (${definition.mergePolicy.method}) at head ${pr.headSha}`],
        message: `[dry-run] Would merge PR #${pr.number} with '${definition.mergePolicy.method}' at head ${pr.headSha}.`
      };
    }

    if (!this.githubGateway?.mergePullRequest) {
      stop(PHASE_STOP_CODES.CAPABILITY_MISSING, 'GitHub gateway lacks mergePullRequest; refusing to merge.');
    }
    let mergeCommit = '';
    try {
      const result = await Promise.resolve(
        this.githubGateway!.mergePullRequest!({
          prNumber: pr.number,
          method: definition.mergePolicy.method,
          expectedHeadOid: pr.headSha,
          cwd: workspaceRoot
        })
      );
      mergeCommit = result.mergeCommitSha;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (PHASE_REGEX_MERGE_HEAD_HINT.test(message) && PHASE_REGEX_MERGE_CHANGE_HINT.test(message)) {
        stop(PHASE_STOP_CODES.PR_HEAD_SHA_CHANGED, `Merge refused for head SHA mismatch: ${message}`);
      }
      stop(PHASE_STOP_CODES.MERGE_CONFLICT, `Failed to merge PR #${pr.number}: ${message}`);
    }

    let next = checkpoint.withIssue(
      index,
      {
        status: 'MERGED',
        prNumber: pr.number,
        prUrl: redactFor(definition, pr.url),
        headSha: pr.headSha,
        baseBranch: redactFor(definition, pr.baseBranch),
        headBranch: redactFor(definition, pr.headBranch),
        mergeCommit: mergeCommit as string,
        checksResult: checks.outcome === 'none' ? 'none' : 'passed',
        checksDetail: redactAndTruncate(definition, checks.detail),
        triageRounds: rounds.triageRounds,
        reviewRounds: rounds.reviewRounds
      },
      now
    );
    next = next.withStep('SYNC', index, now);
    const wouldWrite: string[] = [];
    persistCheckpoint(definition, this.checkpointRepository, next, false, wouldWrite, `record merge of PR #${pr.number}`);
    return {
      dryRun: false,
      phaseId: definition.id,
      checkpoint: next,
      wouldWrite,
      message: redactFor(
        definition,
        `Merged PR #${pr.number} with '${definition.mergePolicy.method}' at ${mergeCommit as string}.`
      )
    };
  }
}
