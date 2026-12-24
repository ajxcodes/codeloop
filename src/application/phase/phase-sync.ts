/**
 * codeloop - PhaseSyncUseCase (issue #593)
 */

import {
  PhaseOrchestrationError,
  formatPhaseProgressUpdate,
  phaseProgressMarker,
  PHASE_STOP_CODES,
  PHASE_REGEX_CONFLICT_HINT
} from '../../domain';
import type { PhaseMechanicalResult, PhaseSyncDependencies } from './types';
import {
  activeIssueSummary,
  persistCheckpoint,
  redactAndTruncate,
  redactFor,
  stopAndThrow
} from './phase-shared';
import { postUmbrellaCommentOnce } from './phase-reporting';
import { loadDefinitionOrThrow } from './phase-shared';

export class PhaseSyncUseCase {
  private readonly definitionRepository;
  private readonly checkpointRepository;
  private readonly gitGateway;
  private readonly githubGateway;
  private readonly syncRunner;
  private readonly now: () => Date;

  constructor(deps: PhaseSyncDependencies) {
    this.definitionRepository = deps.definitionRepository;
    this.checkpointRepository = deps.checkpointRepository;
    this.gitGateway = deps.gitGateway;
    this.githubGateway = deps.githubGateway;
    this.syncRunner = deps.syncRunner;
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

    const index = checkpoint.currentIssueIndex;
    const summary = activeIssueSummary(checkpoint);
    if (!summary || index >= definition.issues.length) {
      stop(PHASE_STOP_CODES.PR_UNRESOLVED, 'No active issue is available to sync.');
    }
    const activeSummary = summary!;
    const issueNumber = activeSummary.issue;
    const wouldWrite: string[] = [];

    let mergeCommit = activeSummary.mergeCommit;
    if (!mergeCommit && activeSummary.prNumber && this.githubGateway?.fetchPullRequestByNumber) {
      try {
        const pr = await Promise.resolve(
          this.githubGateway.fetchPullRequestByNumber(activeSummary.prNumber, { cwd: workspaceRoot })
        );
        mergeCommit = pr?.mergeCommitSha ?? null;
      } catch {
        mergeCommit = null;
      }
    }
    if (!mergeCommit) {
      stop(PHASE_STOP_CODES.MERGE_COMMIT_UNVERIFIABLE, `Issue #${issueNumber} has no verified merge commit.`);
    }

    const verifiedMergeCommit = mergeCommit as string;
    if (activeSummary.status === 'SYNCED') {
      // Idempotent re-run: verify live closure only, no writes or duplicate comments.
      const fetchIssueStrictRaw = this.githubGateway?.fetchIssueStrict;
      if (!fetchIssueStrictRaw) {
        stop(
          PHASE_STOP_CODES.CAPABILITY_MISSING,
          'GitHub gateway lacks fetchIssueStrict; cannot verify issue closure.'
        );
      }
      const fetchIssueStrict = fetchIssueStrictRaw!.bind(this.githubGateway);
      try {
        const issue = await Promise.resolve(
          fetchIssueStrict(issueNumber, { cwd: workspaceRoot })
        );
        if (issue.state !== 'CLOSED') {
          stop(PHASE_STOP_CODES.ISSUE_CLOSURE_UNVERIFIED, `Issue #${issueNumber} is not CLOSED (state '${issue.state}').`);
        }
      } catch (err) {
        if (err instanceof PhaseOrchestrationError && err.reason !== PHASE_STOP_CODES.INVALID_STATE) throw err;
        stop(
          PHASE_STOP_CODES.ISSUE_CLOSURE_UNVERIFIED,
          `Could not verify closure of issue #${issueNumber}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
      return {
        dryRun,
        phaseId: definition.id,
        checkpoint,
        wouldWrite,
        message: `Issue #${issueNumber} is already synced and closed.`
      };
    }

    const commit = verifiedMergeCommit;
    if (this.githubGateway?.fetchPullRequestByNumber && activeSummary.prNumber) {
      try {
        const livePr = await Promise.resolve(
          this.githubGateway.fetchPullRequestByNumber(activeSummary.prNumber, { cwd: workspaceRoot })
        );
        if (livePr) {
          if (livePr.state !== 'MERGED') {
            stop(PHASE_STOP_CODES.MERGE_COMMIT_UNVERIFIABLE, `PR #${activeSummary.prNumber} is not MERGED (state '${livePr.state}').`);
          }
          if (livePr.mergeCommitSha && livePr.mergeCommitSha !== commit) {
            stop(
              PHASE_STOP_CODES.MERGE_COMMIT_UNVERIFIABLE,
              `PR #${activeSummary.prNumber} merge commit '${livePr.mergeCommitSha}' does not match recorded '${commit}'.`
            );
          }
        }
      } catch (err) {
        if (err instanceof PhaseOrchestrationError) throw err;
        // Recorded merge evidence remains usable if the read fails.
      }
    }

    const ff = await this.gitGateway.fastForwardCollector({
      branch: definition.collectorBranch,
      workspaceDir: workspaceRoot,
      dryRun
    });
    if (!ff.ok) {
      const reason = ff.reason ?? `Could not fast-forward collector '${definition.collectorBranch}'.`;
      const code = PHASE_REGEX_CONFLICT_HINT.test(reason) ? PHASE_STOP_CODES.MERGE_CONFLICT : PHASE_STOP_CODES.COLLECTOR_NON_FAST_FORWARD;
      stop(code, reason);
    }

    if (dryRun) {
      wouldWrite.push(`synchronize collector '${definition.collectorBranch}' and close issue #${issueNumber}`);
      wouldWrite.push(`post umbrella progress for issue #${issueNumber}`);
      return {
        dryRun: true,
        phaseId: definition.id,
        checkpoint,
        wouldWrite,
        message: `[dry-run] Would fast-forward '${definition.collectorBranch}', sync merged PRs, verify closure of #${issueNumber}, and update the umbrella.`
      };
    }

    const syncResult = await this.syncRunner.execute({
      workspaceDir: workspaceRoot,
      dryRun: false
    });
    if (!syncResult.success) {
      stop(
        PHASE_STOP_CODES.SYNC_INCOMPLETE,
        `codeloop sync reported incomplete: ${redactAndTruncate(definition, syncResult.message)}`
      );
    }

    if (!this.githubGateway?.fetchIssueStrict) {
      stop(PHASE_STOP_CODES.CAPABILITY_MISSING, 'GitHub gateway lacks fetchIssueStrict; cannot verify issue closure.');
    }
    const fetchIssueStrict = this.githubGateway!.fetchIssueStrict!.bind(this.githubGateway);
    const readIssue = async (): Promise<{ state?: string }> =>
      Promise.resolve(fetchIssueStrict(issueNumber, { cwd: workspaceRoot }));
    let issue;
    try {
      issue = await readIssue();
    } catch (err) {
      stop(
        PHASE_STOP_CODES.ISSUE_CLOSURE_UNVERIFIED,
        `Could not read issue #${issueNumber} after sync: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    if ((issue as { state?: string }).state === 'OPEN') {
      const closeIssueRaw = this.githubGateway?.closeIssue;
      const commentOnIssueRaw = this.githubGateway?.commentOnIssue;
      if (!closeIssueRaw || !commentOnIssueRaw) {
        stop(PHASE_STOP_CODES.CAPABILITY_MISSING, 'GitHub gateway lacks closeIssue/commentOnIssue; refusing partial closure.');
      }
      const closeIssue = closeIssueRaw!.bind(this.githubGateway);
      const commentOnIssue = commentOnIssueRaw!.bind(this.githubGateway);
      try {
        await Promise.resolve(closeIssue(issueNumber, { cwd: workspaceRoot }));
        await Promise.resolve(
          commentOnIssue(
            issueNumber,
            `Closed by codeloop phase sync: merged PR #${activeSummary.prNumber ?? 'unknown'} at ${commit} into ${definition.collectorBranch}.`,
            { cwd: workspaceRoot }
          )
        );
      } catch (err) {
        stop(
          PHASE_STOP_CODES.ISSUE_CLOSURE_UNVERIFIED,
          `Failed to close issue #${issueNumber}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
      try {
        issue = await readIssue();
      } catch (err) {
        stop(
          PHASE_STOP_CODES.ISSUE_CLOSURE_UNVERIFIED,
          `Could not re-verify closure of issue #${issueNumber}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
    if ((issue as { state?: string }).state !== 'CLOSED') {
      stop(
        PHASE_STOP_CODES.ISSUE_CLOSURE_UNVERIFIED,
        `Issue #${issueNumber} is not CLOSED after verified merge (state '${(issue as { state?: string }).state}').`
      );
    }

    let next = checkpoint.withIssue(index, { status: 'SYNCED' }, now);
    next = next.withReporting(
      { lastProgressIssue: issueNumber, lastProgressMergeCommit: commit },
      now
    );
    let progressPosted = false;
    if (definition.reporting.updateUmbrella) {
      const summaryAfter = next.issues[index];
      const body = formatPhaseProgressUpdate(definition, next, summaryAfter);
      try {
        const result = await postUmbrellaCommentOnce({
          definition,
          githubGateway: this.githubGateway,
          umbrellaIssue: definition.umbrellaIssue,
          marker: phaseProgressMarker(definition.id, issueNumber, commit),
          body,
          workspaceRoot,
          dryRun: false,
          wouldWrite
        });
        progressPosted = result.posted;
      } catch (err) {
        if (err instanceof PhaseOrchestrationError) {
          stop(err.reason, err.message);
        }
        throw err;
      }
    }
    persistCheckpoint(definition, this.checkpointRepository, next, false, wouldWrite, `mark issue #${issueNumber} SYNCED`);
    return {
      dryRun: false,
      phaseId: definition.id,
      checkpoint: next,
      wouldWrite,
      message: redactFor(
        definition,
        `Synced collector '${definition.collectorBranch}' and verified issue #${issueNumber} closed at ${commit}.`
      ),
      progressPosted
    };
  }
}
