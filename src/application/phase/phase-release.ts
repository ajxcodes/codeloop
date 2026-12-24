/**
 * codeloop - PhaseReleaseUseCase and PhaseMergeReleaseUseCase (issue #593)
 */

import {
  MilestoneReleaseError,
  PhaseDefinition,
  PhaseOrchestrationError,
  PHASE_STOP_CODES,
  PHASE_REGEX_MERGE_HEAD_HINT,
  PHASE_REGEX_MERGE_CHANGE_HINT,
  PHASE_REGEX_EXPECTED_RELEASE_LABEL,
  MS_PER_SECOND
} from '../../domain';
import type { GitHubPullRequestData } from '../../ports';
import { MilestoneReleaseUseCase } from '../milestone-release';
import type {
  PhaseMechanicalResult,
  PhaseReleaseDependencies,
  PhaseReleaseRunner
} from './types';
import {
  persistCheckpoint,
  redactCheckpoint,
  redactAndTruncate,
  redactFor,
  stopAndThrow
} from './phase-shared';
import { evaluatePrChecks } from './phase-pr';
import { loadDefinitionOrThrow } from './phase-shared';

function redactOutput(definition: PhaseDefinition, text: string): string {
  return redactAndTruncate(definition, text, 400);
}

export class PhaseReleaseUseCase {
  private readonly definitionRepository;
  private readonly checkpointRepository;
  private readonly gitGateway;
  private readonly githubGateway;
  private readonly commandExecutor;
  private readonly releaseRunner?: PhaseReleaseRunner;
  private readonly now: () => Date;

  constructor(deps: PhaseReleaseDependencies) {
    this.definitionRepository = deps.definitionRepository;
    this.checkpointRepository = deps.checkpointRepository;
    this.gitGateway = deps.gitGateway;
    this.githubGateway = deps.githubGateway;
    this.commandExecutor = deps.commandExecutor;
    this.now = deps.now ?? (() => new Date());
    this.releaseRunner =
      deps.milestoneRelease ??
      (deps.worktreeManager
        ? new MilestoneReleaseUseCase(
            deps.worktreeManager,
            deps.githubGateway,
            deps.configRepo,
            deps.commandExecutor
          )
        : undefined);
  }

  public async execute(params: {
    readonly phaseId: string;
    readonly workspaceDir?: string;
    readonly dryRun?: boolean;
    readonly configPath?: string | null;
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
    const wouldWrite: string[] = [];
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

    // 1. Release readiness: every ordered issue CLOSED; only umbrella/excluded may remain open.
    if (!this.githubGateway?.fetchIssueStrict) {
      stop(PHASE_STOP_CODES.CAPABILITY_MISSING, 'GitHub gateway lacks fetchIssueStrict; cannot verify release readiness.');
    }
    const fetchIssueStrict = this.githubGateway!.fetchIssueStrict!.bind(this.githubGateway);
    const listMilestoneIssues = this.githubGateway!.listMilestoneIssues?.bind(this.githubGateway);
    const open: number[] = [];
    for (const entry of definition.issues) {
      try {
        const issue = await Promise.resolve(
          fetchIssueStrict(entry.number, { cwd: workspaceRoot })
        );
        if (issue.state !== 'CLOSED') open.push(entry.number);
      } catch (err) {
        stop(
          PHASE_STOP_CODES.ISSUE_MISSING,
          `Could not read issue #${entry.number} before release: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
    try {
      await Promise.resolve(
        fetchIssueStrict(definition.umbrellaIssue, { cwd: workspaceRoot })
      );
    } catch (err) {
      stop(
        PHASE_STOP_CODES.ISSUE_MISSING,
        `Tracking umbrella issue #${definition.umbrellaIssue} could not be read: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    if (listMilestoneIssues) {
      try {
        const milestoneTitle =
          definition.milestone.title ??
          (
            await Promise.resolve(
              fetchIssueStrict(definition.umbrellaIssue, { cwd: workspaceRoot })
            )
          ).milestone?.title;
        if (milestoneTitle) {
          const issues = await Promise.resolve(
            listMilestoneIssues(milestoneTitle, { cwd: workspaceRoot })
          );
          for (const issue of issues) {
            if (issue.state !== 'OPEN') continue;
            if (issue.number === definition.umbrellaIssue) continue;
            if (definition.excludedIssues.includes(issue.number)) continue;
            if (!open.includes(issue.number)) open.push(issue.number);
          }
        }
      } catch (err) {
        stop(
          PHASE_STOP_CODES.MILESTONE_MISSING,
          `Could not list milestone issues before release: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
    if (open.length > 0) {
      stop(
        PHASE_STOP_CODES.RELEASE_ISSUES_OPEN,
        `Implementation issues still open before release: ${open.map((n) => `#${n}`).join(', ')}.`
      );
    }

    // 2. Optional pre-bump / version sync command.
    if (definition.release.preBumpCommand) {
      if (dryRun) {
        wouldWrite.push(`run pre-bump command: ${definition.release.preBumpCommand}`);
      } else {
        if (!this.commandExecutor) {
          stop(PHASE_STOP_CODES.CAPABILITY_MISSING, 'No command executor available to run release.preBumpCommand.');
        }
        let res;
        try {
          res = await this.commandExecutor!.execute(definition.release.preBumpCommand, {
            cwd: workspaceRoot
          });
        } catch (err) {
          stop(PHASE_STOP_CODES.PRE_BUMP_FAILED, `Pre-bump command failed: ${err instanceof Error ? err.message : String(err)}`);
        }
        if (res!.timedOut || res!.exitCode !== 0) {
          stop(
            PHASE_STOP_CODES.PRE_BUMP_FAILED,
            `Pre-bump command exited ${res!.exitCode}${res!.timedOut ? ' (timed out)' : ''}: ${redactOutput(definition, res!.stderr || res!.stdout || '')}`
          );
        }
      }
    }

    // 3. Reuse the existing milestone release use case with the expected label guard.
    if (!this.releaseRunner) {
      stop(
        PHASE_STOP_CODES.CAPABILITY_MISSING,
        'No milestone release dependency configured (worktreeManager or milestoneRelease runner required).'
      );
    }
    let result;
    try {
      result = await this.releaseRunner!.execute({
        phaseBranch: definition.collectorBranch,
        baseBranch: definition.release.baseBranch,
        workspaceDir: workspaceRoot,
        dryRun,
        refresh: false,
        configPath: params.configPath ?? null,
        expectedReleaseLabel: definition.release.expectedSemVerLabel
      });
    } catch (err) {
      if (err instanceof MilestoneReleaseError) {
        if (PHASE_REGEX_EXPECTED_RELEASE_LABEL.test(err.message)) {
          stop(PHASE_STOP_CODES.RELEASE_LABEL_MISMATCH, err.message);
        }
        stop(PHASE_STOP_CODES.INVALID_STATE, err.message);
      }
      if (err instanceof PhaseOrchestrationError) throw err;
      throw err;
    }

    if (result.evaluation.releaseLabel !== definition.release.expectedSemVerLabel) {
      stop(
        PHASE_STOP_CODES.RELEASE_LABEL_MISMATCH,
        `Computed release label '${result.evaluation.releaseLabel}' does not match expected '${definition.release.expectedSemVerLabel}'.`
      );
    }
    if (
      result.phaseBranch !== definition.collectorBranch ||
      result.baseBranch !== definition.release.baseBranch
    ) {
      stop(
        PHASE_STOP_CODES.PR_BASE_MISMATCH,
        `Release prepared for '${result.phaseBranch}' -> '${result.baseBranch}', expected '${definition.collectorBranch}' -> '${definition.release.baseBranch}'.`
      );
    }

    if (dryRun) {
      wouldWrite.push(`create/refresh release PR from ${definition.collectorBranch} to ${definition.release.baseBranch}`);
      return {
        dryRun: true,
        phaseId: definition.id,
        checkpoint,
        wouldWrite,
        message: redactFor(definition, result.message)
      };
    }

    const pr = result.pullRequest;
    if (!pr) {
      stop(PHASE_STOP_CODES.RELEASE_PR_MISSING, 'Milestone release reported success without a pull request.');
    }
    let headSha = pr!.headRefOid?.trim() || null;
    const fetchPrByNumber = this.githubGateway?.fetchPullRequestByNumber?.bind(this.githubGateway);
    if (!headSha && fetchPrByNumber) {
      try {
        const live = await Promise.resolve(
          fetchPrByNumber(pr!.number, { cwd: workspaceRoot })
        );
        headSha = live?.headRefOid?.trim() || null;
      } catch {
        headSha = null;
      }
    }
    let next = checkpoint.withRelease(
      {
        status: 'PR_OPEN',
        prNumber: pr!.number,
        prUrl: redactFor(definition, pr!.url),
        headSha,
        label: definition.release.expectedSemVerLabel,
        targetVersion: definition.release.targetVersion,
        stopReason: null
      },
      now
    );
    next = next.withStep('RELEASE_CHECKS', undefined, now);
    persistCheckpoint(definition, this.checkpointRepository,
      next,
      false,
      wouldWrite,
      `record release PR #${pr!.number}`
    );
    return {
      dryRun: false,
      phaseId: definition.id,
      checkpoint: next,
      wouldWrite,
      message: redactFor(
        definition,
        `Prepared release PR #${pr!.number} (${pr!.url}) with label '${definition.release.expectedSemVerLabel}'.`
      )
    };
  }
}

type ReleasePrView = {
  readonly number: number;
  readonly url: string;
  readonly headSha: string;
  readonly baseBranch: string;
  readonly headBranch: string;
  readonly state: string;
  readonly mergeCommitSha: string | null;
  readonly labels: readonly string[];
};

function toView(pr: GitHubPullRequestData): ReleasePrView | null {
  if (!pr.headRefOid || pr.headRefOid.trim().length === 0) return null;
  return {
    number: pr.number,
    url: pr.url,
    headSha: pr.headRefOid.trim(),
    baseBranch: pr.baseRefName,
    headBranch: pr.headRefName,
    state: pr.state.toUpperCase(),
    mergeCommitSha: pr.mergeCommitSha?.trim() || null,
    labels: [...pr.labels]
  };
}

export class PhaseMergeReleaseUseCase {
  private readonly definitionRepository;
  private readonly checkpointRepository;
  private readonly githubGateway;
  private readonly now: () => Date;

  constructor(deps: {
    readonly definitionRepository: PhaseReleaseDependencies['definitionRepository'];
    readonly checkpointRepository: PhaseReleaseDependencies['checkpointRepository'];
    readonly githubGateway?: PhaseReleaseDependencies['githubGateway'];
    readonly now?: () => Date;
  }) {
    this.definitionRepository = deps.definitionRepository;
    this.checkpointRepository = deps.checkpointRepository;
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

    if (
      (checkpoint.release.status === 'MERGED' || checkpoint.release.status === 'VERIFIED') &&
      checkpoint.release.mergeCommit
    ) {
      return {
        dryRun,
        phaseId: definition.id,
        checkpoint,
        wouldWrite: [],
        message: `Release PR #${checkpoint.release.prNumber ?? 'unknown'} is already merged at ${checkpoint.release.mergeCommit}.`
      };
    }
    const releasePrNumber = checkpoint.release.prNumber;
    if (!releasePrNumber) {
      stop(PHASE_STOP_CODES.RELEASE_PR_MISSING, 'No release PR number is recorded in the phase checkpoint.');
    }
    const recordedPrNumber = releasePrNumber as number;

    let pr: GitHubPullRequestData | null = null;
    if (this.githubGateway?.fetchPullRequestByNumber) {
      try {
        pr = await Promise.resolve(
          this.githubGateway.fetchPullRequestByNumber(recordedPrNumber, {
            cwd: workspaceDir
          })
        );
      } catch (err) {
        stop(PHASE_STOP_CODES.PR_UNRESOLVED, `Could not fetch release PR #${recordedPrNumber}: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (!pr) stop(PHASE_STOP_CODES.RELEASE_PR_MISSING, `Release PR #${recordedPrNumber} was not found.`);
    } else if (this.githubGateway?.listPullRequests) {
      try {
        const candidates = await Promise.resolve(
          this.githubGateway.listPullRequests({
            headBranch: definition.collectorBranch,
            state: 'all',
            cwd: workspaceDir
          })
        );
        const matched = candidates.filter(
          (candidate) =>
            candidate.headRefName === definition.collectorBranch &&
            candidate.baseRefName === definition.release.baseBranch
        );
        if (matched.length === 0) stop(PHASE_STOP_CODES.RELEASE_PR_MISSING, 'No release PR matched the collector branch and release base.');
        if (matched.length > 1) stop(PHASE_STOP_CODES.PR_AMBIGUOUS, `Multiple release PRs found: ${matched.map((m) => `#${m.number}`).join(', ')}.`);
        pr = matched[0];
      } catch (err) {
        if (err instanceof PhaseOrchestrationError) throw err;
        stop(PHASE_STOP_CODES.PR_UNRESOLVED, `Could not list release PRs: ${err instanceof Error ? err.message : String(err)}`);
      }
    } else {
      stop(PHASE_STOP_CODES.CAPABILITY_MISSING, 'GitHub gateway lacks PR read capability needed to merge the release PR.');
    }

    const view = toView(pr!);
    if (!view) stop(PHASE_STOP_CODES.PR_HEAD_UNKNOWN, `Release PR #${pr!.number} did not report a head commit SHA.`);
    const releasePr = view!;
    if (releasePr.baseBranch !== definition.release.baseBranch) {
      stop(PHASE_STOP_CODES.PR_BASE_MISMATCH, `Release PR #${releasePr.number} targets '${releasePr.baseBranch}', expected '${definition.release.baseBranch}'.`);
    }
    if (releasePr.headBranch !== definition.collectorBranch) {
      stop(PHASE_STOP_CODES.PR_HEAD_MISMATCH, `Release PR #${releasePr.number} head is '${releasePr.headBranch}', expected '${definition.collectorBranch}'.`);
    }
    if (!releasePr.labels.includes(definition.release.expectedSemVerLabel)) {
      stop(PHASE_STOP_CODES.RELEASE_LABEL_MISMATCH, `Release PR #${releasePr.number} lacks expected label '${definition.release.expectedSemVerLabel}'.`);
    }
    if (checkpoint.release.headSha && checkpoint.release.headSha !== releasePr.headSha) {
      stop(
        PHASE_STOP_CODES.PR_HEAD_SHA_CHANGED,
        `Release PR #${releasePr.number} head SHA changed from '${checkpoint.release.headSha}' to '${releasePr.headSha}'.`
      );
    }

    if (releasePr.state === 'MERGED') {
      const mergeCommit = releasePr.mergeCommitSha ?? checkpoint.release.mergeCommit;
      if (!mergeCommit) stop(PHASE_STOP_CODES.MERGE_COMMIT_UNVERIFIABLE, `Merged release PR #${releasePr.number} did not report a merge commit.`);
      let next = checkpoint.withRelease(
        {
          status: 'MERGED',
          mergeCommit: mergeCommit as string,
          headSha: releasePr.headSha,
          prNumber: releasePr.number,
          prUrl: redactFor(definition, releasePr.url),
          label: definition.release.expectedSemVerLabel
        },
        now
      );
      next = next.withStep('VERIFY_RELEASE', undefined, now);
      const wouldWrite: string[] = [];
      persistCheckpoint(definition, this.checkpointRepository, next, dryRun, wouldWrite, `record release PR #${releasePr.number} merged`);
      return {
        dryRun,
        phaseId: definition.id,
        checkpoint: dryRun ? checkpoint : next,
        wouldWrite,
        message: `Release PR #${releasePr.number} is already merged at ${mergeCommit as string}.`
      };
    }
    if (releasePr.state === 'CLOSED') {
      stop(PHASE_STOP_CODES.PR_CLOSED_UNMERGED, `Release PR #${releasePr.number} is CLOSED without being merged.`);
    }

    const checks = await evaluatePrChecks(this.githubGateway, releasePr.number, workspaceDir);
    if (checks.outcome === 'failed') stop(PHASE_STOP_CODES.RELEASE_CHECKS_FAILED, checks.detail);
    const releaseChecksStartedAt = checkpoint.release.checksStartedAt ?? now.toISOString();
    const releaseChecksElapsedMs = Math.max(0, now.getTime() - Date.parse(releaseChecksStartedAt));
    const releaseChecksTimeoutMs = definition.waitPolicy.checkTimeoutSeconds * MS_PER_SECOND;
    if (checks.outcome === 'pending' || checks.outcome === 'infra_error') {
      if (releaseChecksElapsedMs >= releaseChecksTimeoutMs) {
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
          Math.ceil((releaseChecksTimeoutMs - releaseChecksElapsedMs) / MS_PER_SECOND)
        )
      );
      if (dryRun) {
        return {
          dryRun: true,
          phaseId: definition.id,
          checkpoint,
          wouldWrite: [`await release PR #${releasePr.number} checks (${retryAfterSeconds}s retry)`],
          message: `[dry-run] Release PR #${releasePr.number} checks are still pending; would await and retry in ${retryAfterSeconds}s.`
        };
      }
      const awaited = checkpoint
        .withRelease(
          {
            status: 'CHECKS_PENDING',
            headSha: releasePr.headSha,
            prNumber: releasePr.number,
            prUrl: redactFor(definition, releasePr.url),
            label: definition.release.expectedSemVerLabel,
            checksStartedAt: releaseChecksStartedAt
          },
          now
        )
        .withStep('RELEASE_CHECKS', undefined, now);
      await Promise.resolve(this.checkpointRepository.save(redactCheckpoint(definition, awaited)));
      throw new PhaseOrchestrationError(
        checks.outcome === 'infra_error'
          ? PHASE_STOP_CODES.CHECKS_INFRA_ERROR
          : PHASE_STOP_CODES.CHECKS_PENDING,
        `Release PR #${releasePr.number} checks are not green yet: ${checks.detail}. Retry after ${retryAfterSeconds}s.`,
        { phaseId: definition.id, retryAfterSeconds, prNumber: releasePr.number }
      );
    }
    if (checks.outcome === 'none') {
      const noChecksGraceMs = definition.waitPolicy.noChecksGraceSeconds * MS_PER_SECOND;
      if (releaseChecksElapsedMs < noChecksGraceMs) {
        const retryAfterSeconds = Math.max(
          1,
          Math.min(
            definition.waitPolicy.checkIntervalSeconds,
            Math.ceil((noChecksGraceMs - releaseChecksElapsedMs) / MS_PER_SECOND)
          )
        );
        if (dryRun) {
          return {
            dryRun: true,
            phaseId: definition.id,
            checkpoint,
            wouldWrite: [`await release PR #${releasePr.number} no-checks grace (${retryAfterSeconds}s retry)`],
            message: `[dry-run] Release PR #${releasePr.number} reported no checks; would await no-checks grace (${retryAfterSeconds}s remaining).`
          };
        }
        const awaited = checkpoint
          .withRelease(
            {
              status: 'CHECKS_PENDING',
              headSha: releasePr.headSha,
              prNumber: releasePr.number,
              prUrl: redactFor(definition, releasePr.url),
              label: definition.release.expectedSemVerLabel,
              checksStartedAt: releaseChecksStartedAt
            },
            now
          )
          .withStep('RELEASE_CHECKS', undefined, now);
        await Promise.resolve(this.checkpointRepository.save(redactCheckpoint(definition, awaited)));
        throw new PhaseOrchestrationError(
          PHASE_STOP_CODES.CHECKS_PENDING,
          `Release PR #${releasePr.number} reported no checks; waiting no-checks grace (${retryAfterSeconds}s remaining).`,
          { phaseId: definition.id, retryAfterSeconds, prNumber: releasePr.number }
        );
      }
      if (!definition.mergePolicy.allowNoChecks) {
        stop(PHASE_STOP_CODES.RELEASE_CHECKS_FAILED, `Release PR #${releasePr.number} reported no checks and allowNoChecks is false.`);
      }
    }

    if (dryRun) {
      return {
        dryRun: true,
        phaseId: definition.id,
        checkpoint,
        wouldWrite: [`merge release PR #${releasePr.number} (${definition.mergePolicy.method}) at head ${releasePr.headSha}`],
        message: `[dry-run] Would merge release PR #${releasePr.number} with '${definition.mergePolicy.method}' at head ${releasePr.headSha}.`
      };
    }
    if (!this.githubGateway?.mergePullRequest) {
      stop(PHASE_STOP_CODES.CAPABILITY_MISSING, 'GitHub gateway lacks mergePullRequest; refusing to merge the release PR.');
    }
    let mergeCommit = '';
    try {
      const merged = await Promise.resolve(
        this.githubGateway!.mergePullRequest!({
          prNumber: releasePr.number,
          method: definition.mergePolicy.method,
          expectedHeadOid: releasePr.headSha,
          cwd: workspaceDir
        })
      );
      mergeCommit = merged.mergeCommitSha;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (PHASE_REGEX_MERGE_HEAD_HINT.test(message) && PHASE_REGEX_MERGE_CHANGE_HINT.test(message)) {
        stop(PHASE_STOP_CODES.PR_HEAD_SHA_CHANGED, `Release merge refused for head SHA mismatch: ${message}`);
      }
      stop(PHASE_STOP_CODES.MERGE_CONFLICT, `Failed to merge release PR #${releasePr.number}: ${message}`);
    }
    let next = checkpoint.withRelease(
      {
        status: 'MERGED',
        mergeCommit: mergeCommit as string,
        headSha: releasePr.headSha,
        prNumber: releasePr.number,
        prUrl: redactFor(definition, releasePr.url),
        label: definition.release.expectedSemVerLabel
      },
      now
    );
    next = next.withStep('VERIFY_RELEASE', undefined, now);
    const wouldWrite: string[] = [];
    persistCheckpoint(definition, this.checkpointRepository,
      next,
      false,
      wouldWrite,
      `record merge of release PR #${releasePr.number}`
    );
    return {
      dryRun: false,
      phaseId: definition.id,
      checkpoint: next,
      wouldWrite,
      message: redactFor(
        definition,
        `Merged release PR #${releasePr.number} at ${mergeCommit as string}.`
      )
    };
  }
}
