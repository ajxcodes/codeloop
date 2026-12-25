/**
 * codeloop - PhaseNextUseCase (issue #593)
 *
 * Re-reads live GitHub/git state on every call, delegates per-issue stages to
 * the existing issue directive path, and never invents a completed step.
 */

import {
  PhaseCheckpoint,
  PhaseDefinition,
  PhaseIssueSummary,
  PhaseOrchestrationError,
  SecretRedactor,
  formatFinalPhaseSummary,
  formatPhaseProgressUpdate,
  phaseProgressMarker,
  phaseSummaryMarker,
  MS_PER_SECOND,
  PHASE_STOP_CODES,
  PHASE_ISSUE_STATES,
  STAGE_COMPLETED,
  STAGE_TRIAGE
} from '../../domain';
import type { GitHubPullRequestData } from '../../ports';
import type {
  PhaseActionType,
  PhaseNextDependencies,
  PhaseNextResult,
  PhasePrView
} from './types';
import {
  activeIssueSummary,
  blockedCheckpoint,
  buildStop,
  computeRounds,
  extractTaskBranch,
  parseVersionText,
  persistCheckpoint,
  redactCheckpoint,
  redactAndTruncate,
  redactFor
} from './phase-shared';
import {
  evaluatePrChecks,
  resolveIssuePr,
  roundCapStop
} from './phase-pr';
import { loadDefinitionOrThrow } from './phase-shared';
import { postUmbrellaCommentOnce } from './phase-reporting';

type GithubPrView = PhasePrView;

function viewFromPr(pr: GitHubPullRequestData): PhasePrView | null {
  if (!pr.headRefOid || pr.headRefOid.trim().length === 0) return null;
  return {
    number: pr.number,
    url: pr.url,
    headSha: pr.headRefOid.trim(),
    baseBranch: pr.baseRefName,
    headBranch: pr.headRefName,
    state: pr.state.toUpperCase(),
    mergeCommitSha:
      pr.mergeCommitSha && pr.mergeCommitSha.trim().length > 0
        ? pr.mergeCommitSha.trim()
        : null,
    labels: [...pr.labels]
  };
}

function isTriageRoute(
  directive: { readonly actionType: string; readonly currentStage: string; readonly nextStage: string } | null
): boolean {
  if (!directive) return false;
  if (directive.currentStage === STAGE_TRIAGE || directive.nextStage === STAGE_TRIAGE) return true;
  return directive.actionType === 'subagent' || directive.actionType === 'human_gate' || directive.actionType === 'wait';
}

export class PhaseNextUseCase {
  private readonly definitionRepository;
  private readonly checkpointRepository;
  private readonly gitGateway;
  private readonly githubGateway;
  private readonly issueReader;
  private readonly now: () => Date;

  constructor(deps: PhaseNextDependencies) {
    this.definitionRepository = deps.definitionRepository;
    this.checkpointRepository = deps.checkpointRepository;
    this.gitGateway = deps.gitGateway;
    this.githubGateway = deps.githubGateway;
    this.issueReader = deps.issueReader;
    this.now = deps.now ?? (() => new Date());
  }

  public async execute(params: {
    readonly phaseId: string;
    readonly workspaceDir?: string;
    readonly dryRun?: boolean;
  }): Promise<PhaseNextResult> {
    const dryRun = params.dryRun === true;
    const workspaceDir = params.workspaceDir || process.cwd();
    const { definition } = await loadDefinitionOrThrow(
      this.definitionRepository,
      params.phaseId,
      workspaceDir
    );
    const checkpoint = await Promise.resolve(
      this.checkpointRepository.load(definition.id)
    );
    if (!checkpoint) {
      throw new PhaseOrchestrationError(
        PHASE_STOP_CODES.INVALID_STATE,
        `No phase checkpoint exists for '${definition.id}'. Run 'codeloop phase init ${definition.id}' first.`,
        { phaseId: definition.id }
      );
    }
    const workspaceRoot = await this.gitGateway.resolveWorkspaceRoot(workspaceDir);
    const wouldWrite: string[] = [];
    const result = await this.advance({
      definition,
      checkpoint,
      workspaceRoot,
      dryRun,
      wouldWrite
    });
    return SecretRedactor.redactValue(result, {
      extraPatterns: definition.reporting.redactPatterns
    }) as PhaseNextResult;
  }

  private makeDirective(
    definition: PhaseDefinition,
    checkpoint: PhaseCheckpoint,
    dryRun: boolean,
    wouldWrite: readonly string[],
    patch: Partial<PhaseNextResult> & {
      actionType: PhaseActionType;
      title: string;
      description: string;
      humanSummary: string;
    }
  ): PhaseNextResult {
    const issue = activeIssueSummary(checkpoint);
    const redactOptions = { extraPatterns: definition.reporting.redactPatterns };
    const redactedIssueDirective = patch.issueDirective
      ? (SecretRedactor.redactValue(patch.issueDirective, redactOptions) as typeof patch.issueDirective)
      : null;
    const redactedHumanGate = patch.humanGate
      ? (SecretRedactor.redactValue(patch.humanGate, redactOptions) as typeof patch.humanGate)
      : undefined;
    return {
      dryRun,
      phaseId: definition.id,
      step: patch.step ?? checkpoint.currentStep,
      actionType: patch.actionType,
      actionable: patch.actionable ?? false,
      title: redactFor(definition, patch.title),
      description: redactFor(definition, patch.description),
      humanSummary: redactFor(definition, patch.humanSummary),
      currentIssueIndex: checkpoint.currentIssueIndex,
      currentIssue: issue ? issue.issue : null,
      issue,
      issueDirective: redactedIssueDirective,
      pr: patch.pr ?? null,
      release: checkpoint.release,
      postRelease: checkpoint.postRelease,
      stop: checkpoint.stop,
      nextCommand: patch.nextCommand ? redactFor(definition, patch.nextCommand) : null,
      ...(patch.retryAfterSeconds !== undefined
        ? { retryAfterSeconds: patch.retryAfterSeconds }
        : {}),
      ...(redactedHumanGate ? { humanGate: redactedHumanGate } : {}),
      ...(patch.branchInfoCommand
        ? { branchInfoCommand: redactFor(definition, patch.branchInfoCommand) }
        : {}),
      ...(patch.expectedCollectorBase
        ? { expectedCollectorBase: redactFor(definition, patch.expectedCollectorBase) }
        : {}),
      ...(patch.warning ? { warning: redactFor(definition, patch.warning) } : {}),
      wouldWrite
    };
  }

  private stopDirective(
    definition: PhaseDefinition,
    checkpoint: PhaseCheckpoint,
    dryRun: boolean,
    wouldWrite: string[],
    code: string,
    reason: string,
    humanGate: boolean,
    now: Date
  ): PhaseNextResult {
    const stop = buildStop(definition, code, reason, humanGate, now);
    const next = blockedCheckpoint(checkpoint, stop, now);
    if (dryRun) {
      wouldWrite.push(`record phase stop ${code}`);
    } else {
      this.checkpointRepository.save(redactCheckpoint(definition, next));
    }
    return this.makeDirective(definition, next, dryRun, wouldWrite, {
      actionType: humanGate ? 'human_gate' : 'blocked',
      actionable: false,
      title: humanGate ? `Human gate: ${code}` : `Blocked: ${code}`,
      description: redactFor(definition, reason),
      humanSummary: redactFor(definition, `Phase stopped (${code}): ${reason}`),
      nextCommand: `codeloop phase resume ${definition.id}`,
      ...(humanGate ? { humanGate: { checklist: [redactFor(definition, reason)], command: `codeloop phase resume ${definition.id}` } } : {})
    });
  }

  private blockedFromExisting(
    definition: PhaseDefinition,
    checkpoint: PhaseCheckpoint,
    dryRun: boolean
  ): PhaseNextResult {
    const stop = checkpoint.stop!;
    return this.makeDirective(definition, checkpoint, dryRun, [], {
      actionType: stop.humanGate ? 'human_gate' : 'blocked',
      actionable: false,
      title: stop.humanGate ? 'Phase awaiting human decision' : 'Phase blocked',
      description: redactFor(definition, stop.reason),
      humanSummary: redactFor(definition, `Phase stopped (${stop.code}): ${stop.reason}`),
      nextCommand: `codeloop phase resume ${definition.id}`,
      ...(stop.humanGate
        ? {
            humanGate: {
              checklist: [redactFor(definition, stop.reason)],
              command: `codeloop phase resume ${definition.id}`
            }
          }
        : {})
    });
  }

  private async advance(input: {
    readonly definition: PhaseDefinition;
    readonly checkpoint: PhaseCheckpoint;
    readonly workspaceRoot: string;
    readonly dryRun: boolean;
    readonly wouldWrite: string[];
  }): Promise<PhaseNextResult> {
    const { definition, workspaceRoot, dryRun, wouldWrite } = input;
    const checkpoint = input.checkpoint;
    const now = this.now();

    if (checkpoint.stop) {
      return this.blockedFromExisting(definition, checkpoint, dryRun);
    }
    if (checkpoint.currentStep === 'COMPLETE') {
      return this.makeDirective(definition, checkpoint, dryRun, wouldWrite, {
        actionType: 'complete',
        actionable: false,
        title: 'Phase complete',
        description: `Phase '${definition.id}' has completed.`,
        humanSummary: `Phase '${definition.id}' is complete.`
      });
    }

    switch (checkpoint.currentStep) {
      case 'ISSUE':
      case 'AWAIT_CHECKS':
      case 'MERGE':
        return this.handleIssue({
          definition,
          checkpoint,
          workspaceRoot,
          dryRun,
          wouldWrite,
          now
        });
      case 'SYNC':
        return this.handleSync({
          definition,
          checkpoint,
          workspaceRoot,
          dryRun,
          wouldWrite,
          now
        });
      case 'RELEASE':
        return this.handleReleaseReady({
          definition,
          checkpoint,
          workspaceRoot,
          dryRun,
          wouldWrite,
          now
        });
      case 'RELEASE_CHECKS':
      case 'RELEASE_MERGE':
        return this.handleReleasePr({
          definition,
          checkpoint,
          workspaceRoot,
          dryRun,
          wouldWrite,
          now
        });
      case 'VERIFY_RELEASE':
        return this.handleVerifyRelease({
          definition,
          checkpoint,
          workspaceRoot,
          dryRun,
          wouldWrite,
          now
        });
      case 'POST_RELEASE':
        return this.handlePostRelease({
          definition,
          checkpoint,
          workspaceRoot,
          dryRun,
          wouldWrite,
          now
        });
      case 'BLOCKED':
      default:
        return this.stopDirective(
          definition,
          checkpoint,
          dryRun,
          wouldWrite,
          PHASE_STOP_CODES.INVALID_STATE,
          `Phase checkpoint is in step '${checkpoint.currentStep}' without a recorded stop.`,
          false,
          now
        );
    }
  }

  private startIssueCommand(
    definition: PhaseDefinition,
    issueNumber: number,
    mode: string
  ): string {
    const base = `codeloop plan --issue ${issueNumber}`;
    if (mode === 'bug' || mode === 'discovery') return `${base} --type discovery`;
    if (mode === 'enhancement' || mode === 'plan') return `${base} --type implementation`;
    return base;
  }

  private summaryPatchFromCp(
    definition: PhaseDefinition,
    checkpoint: PhaseCheckpoint,
    index: number,
    patch: Partial<PhaseIssueSummary>,
    now: Date,
    description: string,
    dryRun: boolean,
    wouldWrite: string[]
  ): PhaseCheckpoint {
    const next = checkpoint.withIssue(index, patch, now);
    persistCheckpoint(definition, this.checkpointRepository, next, dryRun, wouldWrite, description);
    return next;
  }

  private async handleIssue(input: {
    readonly definition: PhaseDefinition;
    readonly checkpoint: PhaseCheckpoint;
    readonly workspaceRoot: string;
    readonly dryRun: boolean;
    readonly wouldWrite: string[];
    readonly now: Date;
  }): Promise<PhaseNextResult> {
    const { definition, workspaceRoot, dryRun, wouldWrite, now } = input;
    let checkpoint = input.checkpoint;
    const index = checkpoint.currentIssueIndex;
    if (index >= definition.issues.length) {
      checkpoint = checkpoint.withStep('RELEASE', index, now);
      persistCheckpoint(definition, this.checkpointRepository, checkpoint, dryRun, wouldWrite, 'advance phase to RELEASE');
      return this.handleReleaseReady({ definition, checkpoint, workspaceRoot, dryRun, wouldWrite, now });
    }
    const entry = definition.issues[index];
    const issueNumber = entry.number;
    const summary = checkpoint.issues[index];
    const snapshot = await this.issueReader.readSnapshot(issueNumber);

    if (snapshot === null) {
      const command = this.startIssueCommand(definition, issueNumber, entry.mode);
      return this.makeDirective(definition, checkpoint, dryRun, wouldWrite, {
        actionType: 'start_issue',
        actionable: true,
        step: 'ISSUE',
        title: `Start issue #${issueNumber}`,
        description: `Start issue #${issueNumber} on collector branch '${definition.collectorBranch}'.`,
        humanSummary: `Run '${command}' (validate branch with 'codeloop branch-info --issue ${issueNumber}'; expected collector base '${definition.collectorBranch}').`,
        nextCommand: command,
        branchInfoCommand: `codeloop branch-info --issue ${issueNumber}`,
        expectedCollectorBase: definition.collectorBranch
      });
    }

    const rounds = computeRounds(snapshot);
    if (snapshot.currentStage !== STAGE_COMPLETED) {
      if (
        summary.status === 'PENDING' ||
        summary.status === 'ACTIVE' ||
        summary.triageRounds !== rounds.triageRounds ||
        summary.reviewRounds !== rounds.reviewRounds
      ) {
        checkpoint = this.summaryPatchFromCp(definition, checkpoint,
          index,
          {
            status: summary.status === 'ACTIVE' || summary.status === 'PENDING' ? 'ACTIVE' : summary.status,
            triageRounds: rounds.triageRounds,
            reviewRounds: rounds.reviewRounds
          },
          now,
          `record active issue #${issueNumber}`,
          dryRun,
          wouldWrite
        );
      }
      const directive = await this.issueReader.getDirective(issueNumber, {
        dryRun,
        workspaceDir: workspaceRoot,
        phaseId: definition.id
      });
      return this.makeDirective(definition, checkpoint, dryRun, wouldWrite, {
        actionType: 'resume_issue',
        actionable: directive.actionType === 'subagent',
        step: 'ISSUE',
        title: `Resume issue #${issueNumber}`,
        description: directive.description || `Resume issue #${issueNumber} through the existing issue lifecycle.`,
        humanSummary: directive.humanSummary || `Resume issue #${issueNumber} with 'codeloop next --issue ${issueNumber} --json'.`,
        issueDirective: directive
      });
    }

    const directive = await this.issueReader.getDirective(issueNumber, {
      dryRun,
      workspaceDir: workspaceRoot,
      phaseId: definition.id
    });
    if (
      directive.actionType !== 'completed' &&
      directive.actionType !== 'preflight' &&
      directive.actionType !== 'advance'
    ) {
      return this.makeDirective(definition, checkpoint, dryRun, wouldWrite, {
        actionType: 'resume_issue',
        actionable: directive.actionType === 'subagent',
        step: 'ISSUE',
        title: `Issue #${issueNumber} requires triage`,
        description: directive.description || `Issue #${issueNumber} has an active issue-level directive.`,
        humanSummary: directive.humanSummary || `Follow the issue directive for #${issueNumber}.`,
        issueDirective: directive
      });
    }

    const taskBranch = extractTaskBranch(snapshot);
    const resolved = await resolveIssuePr(this.githubGateway, {
      collectorBranch: definition.collectorBranch,
      taskBranch,
      workspaceRoot
    });
    if (!resolved.ok) {
      return this.stopDirective(
        definition,
        checkpoint,
        dryRun,
        wouldWrite,
        resolved.code,
        resolved.reason,
        false,
        now
      );
    }
    const pr = resolved.pr;
    if (summary.headSha && summary.headSha !== pr.headSha) {
      return this.stopDirective(
        definition,
        checkpoint,
        dryRun,
        wouldWrite,
        PHASE_STOP_CODES.PR_HEAD_SHA_CHANGED,
        `PR #${pr.number} head SHA changed from recorded '${summary.headSha}' to '${pr.headSha}'.`,
        false,
        now
      );
    }

    const cap = roundCapStop(
      rounds.triageRounds,
      rounds.reviewRounds,
      definition.waitPolicy.maxTriageRounds,
      definition.waitPolicy.maxReviewRounds
    );
    if (cap) {
      return this.stopDirective(definition, checkpoint, dryRun, wouldWrite, cap.code, cap.reason, false, now);
    }

    checkpoint = this.summaryPatchFromCp(definition, checkpoint,
      index,
      {
        prNumber: pr.number,
        prUrl: redactFor(definition, pr.url),
        headSha: pr.headSha,
        baseBranch: redactFor(definition, pr.baseBranch),
        headBranch: redactFor(definition, pr.headBranch),
        triageRounds: rounds.triageRounds,
        reviewRounds: rounds.reviewRounds
      },
      now,
      `record PR #${pr.number} for issue #${issueNumber}`,
      dryRun,
      wouldWrite
    );

    if (pr.state === 'MERGED') {
      let mergeCommit = pr.mergeCommitSha;
      if (!mergeCommit && this.githubGateway?.fetchPullRequestByNumber) {
        try {
          const fresh = await Promise.resolve(
            this.githubGateway.fetchPullRequestByNumber(pr.number, { cwd: workspaceRoot })
          );
          mergeCommit = fresh?.mergeCommitSha ?? null;
        } catch {
          mergeCommit = null;
        }
      }
      if (!mergeCommit) mergeCommit = summary.mergeCommit;
      if (!mergeCommit) {
        return this.stopDirective(
          definition,
          checkpoint,
          dryRun,
          wouldWrite,
          PHASE_STOP_CODES.MERGE_COMMIT_UNVERIFIABLE,
          `PR #${pr.number} is MERGED but its merge commit could not be verified.`,
          false,
          now
        );
      }
      checkpoint = checkpoint.withIssue(
        index,
        { status: 'MERGED', mergeCommit },
        now
      );
      checkpoint = checkpoint.withStep('SYNC', index, now);
      persistCheckpoint(definition, this.checkpointRepository,
        checkpoint,
        dryRun,
        wouldWrite,
        `record merged PR #${pr.number} and advance to SYNC`
      );
      return this.makeDirective(definition, checkpoint, dryRun, wouldWrite, {
        actionType: 'sync_issue',
        actionable: true,
        step: 'SYNC',
        title: `Sync collector after PR #${pr.number}`,
        description: `PR #${pr.number} merged at ${mergeCommit}; fast-forward '${definition.collectorBranch}', run codeloop sync, verify closure.`,
        humanSummary: `Run 'codeloop phase sync ${definition.id}' to fast-forward the collector and close issue #${issueNumber} with merge evidence.`,
        nextCommand: `codeloop phase sync ${definition.id}`,
        pr
      });
    }

    if (pr.state === 'CLOSED') {
      return this.stopDirective(
        definition,
        checkpoint,
        dryRun,
        wouldWrite,
        PHASE_STOP_CODES.PR_CLOSED_UNMERGED,
        `PR #${pr.number} is CLOSED without being merged.`,
        false,
        now
      );
    }

    const checkEval = await evaluatePrChecks(this.githubGateway, pr.number, workspaceRoot);
    const summaryAfterPr = checkpoint.issues[index];
    let checksStartedAt = summaryAfterPr.checksStartedAt;
    if (!checksStartedAt) checksStartedAt = now.toISOString();
    const elapsedMs = Math.max(0, now.getTime() - Date.parse(checksStartedAt));
    const timeoutMs = definition.waitPolicy.checkTimeoutSeconds * MS_PER_SECOND;
    const retryAfter = (remainingMs: number): number =>
      Math.max(
        1,
        Math.min(
          definition.waitPolicy.checkIntervalSeconds,
          Math.ceil(remainingMs / MS_PER_SECOND)
        )
      );

    if (checkEval.outcome === 'infra_error') {
      if (elapsedMs >= timeoutMs) {
        return this.stopDirective(
          definition,
          checkpoint,
          dryRun,
          wouldWrite,
          PHASE_STOP_CODES.CHECKS_INFRA_ERROR,
          checkEval.detail,
          false,
          now
        );
      }
      checkpoint = this.summaryPatchFromCp(definition, checkpoint,
        index,
        {
          status: 'CHECKS_PENDING',
          checksResult: 'infra_error',
          checksStartedAt,
          checksDetail: redactAndTruncate(definition, checkEval.detail)
        },
        now,
        `record infrastructure error waiting for checks on PR #${pr.number}`,
        dryRun,
        wouldWrite
      );
      checkpoint = checkpoint.withStep('AWAIT_CHECKS', index, now);
      return this.makeDirective(definition, checkpoint, dryRun, wouldWrite, {
        actionType: 'await_checks',
        actionable: false,
        step: 'AWAIT_CHECKS',
        title: `Awaiting checks for PR #${pr.number}`,
        description: checkEval.detail,
        humanSummary: redactFor(definition, `Check infrastructure error for PR #${pr.number}: ${checkEval.detail}. Retry in ${retryAfter(timeoutMs - elapsedMs)}s.`),
        nextCommand: `codeloop phase next ${definition.id} --json`,
        retryAfterSeconds: retryAfter(timeoutMs - elapsedMs),
        pr,
        warning: redactFor(definition, checkEval.detail)
      });
    }

    if (checkEval.outcome === 'pending') {
      if (elapsedMs >= timeoutMs) {
        return this.stopDirective(
          definition,
          checkpoint,
          dryRun,
          wouldWrite,
          PHASE_STOP_CODES.CHECKS_TIMEOUT,
          `Checks for PR #${pr.number} did not finish within ${definition.waitPolicy.checkTimeoutSeconds}s: ${checkEval.detail}`,
          false,
          now
        );
      }
      checkpoint = this.summaryPatchFromCp(definition, checkpoint,
        index,
        {
          status: 'CHECKS_PENDING',
          checksResult: 'pending',
          checksStartedAt,
          checksDetail: redactAndTruncate(definition, checkEval.detail)
        },
        now,
        `record pending checks on PR #${pr.number}`,
        dryRun,
        wouldWrite
      );
      checkpoint = checkpoint.withStep('AWAIT_CHECKS', index, now);
      return this.makeDirective(definition, checkpoint, dryRun, wouldWrite, {
        actionType: 'await_checks',
        actionable: false,
        step: 'AWAIT_CHECKS',
        title: `Awaiting checks for PR #${pr.number}`,
        description: checkEval.detail,
        humanSummary: `Checks are pending for PR #${pr.number}. Poll again in ${retryAfter(timeoutMs - elapsedMs)}s.`,
        nextCommand: `codeloop phase next ${definition.id} --json`,
        retryAfterSeconds: retryAfter(timeoutMs - elapsedMs),
        pr
      });
    }

    if (checkEval.outcome === 'none') {
      const graceMs = definition.waitPolicy.noChecksGraceSeconds * MS_PER_SECOND;
      if (elapsedMs < graceMs) {
        checkpoint = this.summaryPatchFromCp(definition, checkpoint,
          index,
          {
            status: 'CHECKS_PENDING',
            checksResult: 'none',
            checksStartedAt,
            checksDetail: redactAndTruncate(definition, checkEval.detail)
          },
          now,
          `wait no-checks grace on PR #${pr.number}`,
          dryRun,
          wouldWrite
        );
        checkpoint = checkpoint.withStep('AWAIT_CHECKS', index, now);
        return this.makeDirective(definition, checkpoint, dryRun, wouldWrite, {
          actionType: 'await_checks',
          actionable: false,
          step: 'AWAIT_CHECKS',
          title: `Awaiting checks grace for PR #${pr.number}`,
          description: checkEval.detail,
          humanSummary: `No checks reported yet for PR #${pr.number}; waiting ${retryAfter(graceMs - elapsedMs)}s within grace period.`,
          nextCommand: `codeloop phase next ${definition.id} --json`,
          retryAfterSeconds: retryAfter(graceMs - elapsedMs),
          pr
        });
      }
      if (!definition.mergePolicy.allowNoChecks) {
        return this.stopDirective(
          definition,
          checkpoint,
          dryRun,
          wouldWrite,
          PHASE_STOP_CODES.NO_CHECKS_BLOCKED,
          `PR #${pr.number} reported no checks and mergePolicy.allowNoChecks is false.`,
          false,
          now
        );
      }
    }

    if (checkEval.outcome === 'failed') {
      checkpoint = this.summaryPatchFromCp(definition, checkpoint,
        index,
        {
          status: 'CHECKS_FAILED',
          checksResult: 'failed',
          checksStartedAt,
          checksDetail: redactAndTruncate(definition, checkEval.detail)
        },
        now,
        `record failed checks on PR #${pr.number}`,
        dryRun,
        wouldWrite
      );
      const failedDirective =
        (isTriageRoute(directive as unknown as { readonly actionType: string; readonly currentStage: string; readonly nextStage: string })
          ? directive
          : await this.issueReader.getDirective(issueNumber, {
              dryRun,
              workspaceDir: workspaceRoot,
              phaseId: definition.id
            })) as typeof directive;
      if (isTriageRoute(failedDirective as unknown as { readonly actionType: string; readonly currentStage: string; readonly nextStage: string })) {
        checkpoint = checkpoint.withStep('ISSUE', index, now);
        persistCheckpoint(definition, this.checkpointRepository, checkpoint, dryRun, wouldWrite, 'route failed checks to TRIAGE');
        return this.makeDirective(definition, checkpoint, dryRun, wouldWrite, {
          actionType: 'resume_issue',
          actionable: (failedDirective as { readonly actionType: string }).actionType === 'subagent',
          step: 'ISSUE',
          title: `Route failed checks for PR #${pr.number} to triage`,
          description: checkEval.detail,
          humanSummary: failedDirective.humanSummary || `Follow the issue TRIAGE directive for #${issueNumber}.`,
          issueDirective: failedDirective,
          pr
        });
      }
      return this.stopDirective(
        definition,
        checkpoint,
        dryRun,
        wouldWrite,
        PHASE_STOP_CODES.CHECKS_FAILED,
        `PR #${pr.number} checks failed and no issue-level triage route is available: ${checkEval.detail}`,
        true,
        now
      );
    }

    // Passed (or allowed no-checks). Apply comment grace via the issue directive.
    const resultValue: 'passed' | 'none' = checkEval.outcome === 'none' ? 'none' : 'passed';
    checkpoint = this.summaryPatchFromCp(definition, checkpoint,
      index,
      {
        status: 'CHECKS_PASSED',
        checksResult: resultValue,
        checksStartedAt,
        checksDetail: redactAndTruncate(definition, checkEval.detail)
      },
      now,
      `record green checks on PR #${pr.number}`,
      dryRun,
      wouldWrite
    );

    const passedDirective =
      (isTriageRoute(directive as unknown as { readonly actionType: string; readonly currentStage: string; readonly nextStage: string })
        ? directive
        : await this.issueReader.getDirective(issueNumber, {
            dryRun,
            workspaceDir: workspaceRoot,
            phaseId: definition.id
          })) as typeof directive;
    if (isTriageRoute(passedDirective as unknown as { readonly actionType: string; readonly currentStage: string; readonly nextStage: string })) {
      checkpoint = checkpoint.withStep('ISSUE', index, now);
      persistCheckpoint(definition, this.checkpointRepository, checkpoint, dryRun, wouldWrite, 'route review feedback to TRIAGE');
      return this.makeDirective(definition, checkpoint, dryRun, wouldWrite, {
        actionType: 'resume_issue',
        actionable: (passedDirective as { readonly actionType: string }).actionType === 'subagent',
        step: 'ISSUE',
        title: `Route feedback for PR #${pr.number} to triage`,
        description: passedDirective.description || `Actionable feedback requires TRIAGE for issue #${issueNumber}.`,
        humanSummary: passedDirective.humanSummary || `Follow the issue TRIAGE directive for #${issueNumber}.`,
        issueDirective: passedDirective,
        pr
      });
    }

    const commentGraceMs = definition.waitPolicy.commentGraceSeconds * MS_PER_SECOND;
    const commentGraceStartedAt =
      checkpoint.issues[index].commentGraceStartedAt ?? now.toISOString();
    const commentGraceElapsedMs = Math.max(0, now.getTime() - Date.parse(commentGraceStartedAt));
    if (commentGraceElapsedMs < commentGraceMs) {
      checkpoint = checkpoint.withIssue(
        index,
        { commentGraceStartedAt },
        now
      );
      checkpoint = checkpoint.withStep('AWAIT_CHECKS', index, now);
      persistCheckpoint(definition, this.checkpointRepository,
        checkpoint,
        dryRun,
        wouldWrite,
        `record comment grace start for PR #${pr.number}`
      );
      const remainingMs = commentGraceMs - commentGraceElapsedMs;
      const retryAfterSeconds = Math.max(
        1,
        Math.min(
          definition.waitPolicy.checkIntervalSeconds,
          Math.ceil(remainingMs / MS_PER_SECOND)
        )
      );
      return this.makeDirective(definition, checkpoint, dryRun, wouldWrite, {
        actionType: 'await_checks',
        actionable: false,
        step: 'AWAIT_CHECKS',
        title: `Awaiting comment grace for PR #${pr.number}`,
        description: `Checks passed for PR #${pr.number}; waiting the configured ${definition.waitPolicy.commentGraceSeconds}s comment grace before merge.`,
        humanSummary: `Checks passed for PR #${pr.number}; waiting comment grace (${retryAfterSeconds}s remaining before merge is emitted).`,
        nextCommand: `codeloop phase next ${definition.id} --json`,
        retryAfterSeconds,
        pr
      });
    }

    checkpoint = checkpoint.withStep('MERGE', index, now);
    persistCheckpoint(definition, this.checkpointRepository,
      checkpoint,
      dryRun,
      wouldWrite,
      `advance to MERGE for PR #${pr.number}`
    );
    return this.makeDirective(definition, checkpoint, dryRun, wouldWrite, {
      actionType: 'merge_pr',
      actionable: true,
      step: 'MERGE',
      title: `Merge PR #${pr.number}`,
      description: `PR #${pr.number} is green at head ${pr.headSha}; merge with configured method '${definition.mergePolicy.method}'.`,
      humanSummary: `Run 'codeloop phase merge ${definition.id}' to merge PR #${pr.number} (head ${pr.headSha}).`,
      nextCommand: `codeloop phase merge ${definition.id}`,
      pr
    });
  }

  private async handleSync(input: {
    readonly definition: PhaseDefinition;
    readonly checkpoint: PhaseCheckpoint;
    readonly workspaceRoot: string;
    readonly dryRun: boolean;
    readonly wouldWrite: string[];
    readonly now: Date;
  }): Promise<PhaseNextResult> {
    const { definition, workspaceRoot, dryRun, wouldWrite, now } = input;
    let checkpoint = input.checkpoint;
    const index = checkpoint.currentIssueIndex;
    if (index >= definition.issues.length) {
      checkpoint = checkpoint.withStep('RELEASE', index, now);
      return this.handleReleaseReady({ definition, checkpoint, workspaceRoot, dryRun, wouldWrite, now });
    }
    const summary = checkpoint.issues[index];
    const issueNumber = summary.issue;
    let mergeCommit = summary.mergeCommit;
    if (!mergeCommit && summary.prNumber && this.githubGateway?.fetchPullRequestByNumber) {
      try {
        const pr = await Promise.resolve(
          this.githubGateway.fetchPullRequestByNumber(summary.prNumber, { cwd: workspaceRoot })
        );
        mergeCommit = pr?.mergeCommitSha ?? null;
      } catch {
        mergeCommit = null;
      }
    }
    if (!mergeCommit) {
      return this.stopDirective(
        definition,
        checkpoint,
        dryRun,
        wouldWrite,
        PHASE_STOP_CODES.MERGE_COMMIT_UNVERIFIABLE,
        `Issue #${issueNumber} has no verifiable merge commit.`,
        false,
        now
      );
    }
    if (this.githubGateway?.fetchPullRequestByNumber && summary.prNumber) {
      try {
        const livePr = await Promise.resolve(
          this.githubGateway.fetchPullRequestByNumber(summary.prNumber, { cwd: workspaceRoot })
        );
        if (livePr) {
          if (livePr.state !== PHASE_ISSUE_STATES.MERGED) {
            return this.stopDirective(
              definition,
              checkpoint,
              dryRun,
              wouldWrite,
              PHASE_STOP_CODES.MERGE_COMMIT_UNVERIFIABLE,
              `PR #${summary.prNumber} is not MERGED (state '${livePr.state}').`,
              false,
              now
            );
          }
          if (livePr.mergeCommitSha && livePr.mergeCommitSha !== mergeCommit) {
            return this.stopDirective(
              definition,
              checkpoint,
              dryRun,
              wouldWrite,
              PHASE_STOP_CODES.MERGE_COMMIT_UNVERIFIABLE,
              `PR #${summary.prNumber} merge commit '${livePr.mergeCommitSha}' does not match recorded '${mergeCommit}'.`,
              false,
              now
            );
          }
        }
      } catch (err) {
        if (err instanceof PhaseOrchestrationError) throw err;
      }
    }
    const inCollector = await this.gitGateway.isAncestor(
      mergeCommit,
      definition.collectorBranch,
      workspaceRoot
    );
    let issueState: string;
    if (!this.githubGateway?.fetchIssueStrict) {
      return this.stopDirective(
        definition,
        checkpoint,
        dryRun,
        wouldWrite,
        PHASE_STOP_CODES.ISSUE_CLOSURE_UNVERIFIED,
        'GitHub gateway lacks fetchIssueStrict; cannot verify issue closure.',
        false,
        now
      );
    }
    try {
      const issue = await Promise.resolve(
        this.githubGateway.fetchIssueStrict(issueNumber, { cwd: workspaceRoot })
      );
      issueState = String(issue.state ?? '');
    } catch (err) {
      return this.stopDirective(
        definition,
        checkpoint,
        dryRun,
        wouldWrite,
        PHASE_STOP_CODES.ISSUE_CLOSURE_UNVERIFIED,
        `Could not verify closure of issue #${issueNumber}: ${err instanceof Error ? err.message : String(err)}`,
        false,
        now
      );
    }

    if (issueState === 'CLOSED' && inCollector) {
      const syncedCheckpoint = checkpoint
        .withIssue(index, { status: 'SYNCED' }, now)
        .withReporting(
          { lastProgressIssue: issueNumber, lastProgressMergeCommit: mergeCommit },
          now
        );
      if (definition.reporting.updateUmbrella) {
        const body = formatPhaseProgressUpdate(
          definition,
          syncedCheckpoint,
          syncedCheckpoint.issues[index]
        );
        try {
          await postUmbrellaCommentOnce({
            definition,
            githubGateway: this.githubGateway,
            umbrellaIssue: definition.umbrellaIssue,
            marker: phaseProgressMarker(definition.id, issueNumber, mergeCommit),
            body,
            workspaceRoot,
            dryRun,
            wouldWrite
          });
        } catch (err) {
          if (err instanceof PhaseOrchestrationError) {
            return this.stopDirective(
              definition,
              checkpoint,
              dryRun,
              wouldWrite,
              err.reason,
              err.message,
              false,
              now
            );
          }
          throw err;
        }
      }
      const nextIndex = index + 1;
      checkpoint = syncedCheckpoint.withStep(
        nextIndex < definition.issues.length ? 'ISSUE' : 'RELEASE',
        nextIndex,
        now
      );
      persistCheckpoint(definition, this.checkpointRepository,
        checkpoint,
        dryRun,
        wouldWrite,
        `mark issue #${issueNumber} SYNCED and advance`
      );
      if (nextIndex < definition.issues.length) {
        return this.handleIssue({ definition, checkpoint, workspaceRoot, dryRun, wouldWrite, now });
      }
      return this.handleReleaseReady({ definition, checkpoint, workspaceRoot, dryRun, wouldWrite, now });
    }
    if (issueState !== 'OPEN' && issueState !== 'CLOSED') {
      return this.stopDirective(
        definition,
        checkpoint,
        dryRun,
        wouldWrite,
        PHASE_STOP_CODES.ISSUE_CLOSURE_UNVERIFIED,
        `Issue #${issueNumber} reported an unrecognised state '${issueState}'.`,
        false,
        now
      );
    }
    return this.makeDirective(definition, checkpoint, dryRun, wouldWrite, {
      actionType: 'sync_issue',
      actionable: true,
      step: 'SYNC',
      title: `Sync and close issue #${issueNumber}`,
      description:
        issueState === 'OPEN'
          ? `Issue #${issueNumber} is still OPEN after merge commit ${mergeCommit}.`
          : `Merge commit ${mergeCommit} is not yet reachable from '${definition.collectorBranch}'.`,
      humanSummary: `Run 'codeloop phase sync ${definition.id}' to fast-forward '${definition.collectorBranch}', close issue #${issueNumber}, and update the umbrella.`,
      nextCommand: `codeloop phase sync ${definition.id}`
    });
  }

  private async checkReleaseIssuesClosed(
    definition: PhaseDefinition,
    workspaceRoot: string
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly code: string; readonly reason: string }> {
    if (!this.githubGateway?.fetchIssueStrict) {
      return {
        ok: false,
        code: PHASE_STOP_CODES.CAPABILITY_MISSING,
        reason: 'GitHub gateway lacks fetchIssueStrict; cannot verify release readiness.'
      };
    }
    const open: number[] = [];
    for (const entry of definition.issues) {
      try {
        const issue = await Promise.resolve(
          this.githubGateway.fetchIssueStrict(entry.number, { cwd: workspaceRoot })
        );
        if (issue.state !== 'CLOSED') open.push(entry.number);
      } catch (err) {
        return {
          ok: false,
          code: PHASE_STOP_CODES.ISSUE_MISSING,
          reason: `Could not read issue #${entry.number}: ${err instanceof Error ? err.message : String(err)}`
        };
      }
    }
    try {
      await Promise.resolve(
        this.githubGateway.fetchIssueStrict(definition.umbrellaIssue, { cwd: workspaceRoot })
      );
    } catch (err) {
      return {
        ok: false,
        code: PHASE_STOP_CODES.ISSUE_MISSING,
        reason: `Tracking umbrella issue #${definition.umbrellaIssue} could not be read: ${err instanceof Error ? err.message : String(err)}`
      };
    }
    if (this.githubGateway.listMilestoneIssues) {
      try {
        const milestoneTitle =
          definition.milestone.title ??
          (definition.milestone.number !== undefined
            ? (await this.githubGateway.fetchIssueStrict(definition.umbrellaIssue, { cwd: workspaceRoot })).milestone?.title
            : undefined);
        if (milestoneTitle) {
          const list = await Promise.resolve(
            this.githubGateway.listMilestoneIssues(milestoneTitle, { cwd: workspaceRoot })
          );
          for (const issue of list) {
            if (issue.state !== 'OPEN') continue;
            if (issue.number === definition.umbrellaIssue) continue;
            if (definition.excludedIssues.includes(issue.number)) continue;
            if (!open.includes(issue.number)) open.push(issue.number);
          }
        }
      } catch (err) {
        return {
          ok: false,
          code: PHASE_STOP_CODES.MILESTONE_MISSING,
          reason: `Could not list milestone issues before release: ${err instanceof Error ? err.message : String(err)}`
        };
      }
    }
    if (open.length > 0) {
      return {
        ok: false,
        code: PHASE_STOP_CODES.RELEASE_ISSUES_OPEN,
        reason: `Implementation issues still open before release: ${open.map((n) => `#${n}`).join(', ')}.`
      };
    }
    return { ok: true };
  }

  private async handleReleaseReady(input: {
    readonly definition: PhaseDefinition;
    readonly checkpoint: PhaseCheckpoint;
    readonly workspaceRoot: string;
    readonly dryRun: boolean;
    readonly wouldWrite: string[];
    readonly now: Date;
  }): Promise<PhaseNextResult> {
    const { definition, workspaceRoot, dryRun, wouldWrite, now } = input;
    let checkpoint = input.checkpoint;
    const readiness = await this.checkReleaseIssuesClosed(definition, workspaceRoot);
    if (!readiness.ok) {
      return this.stopDirective(
        definition,
        checkpoint,
        dryRun,
        wouldWrite,
        readiness.code,
        readiness.reason,
        false,
        now
      );
    }
    if (checkpoint.currentStep !== 'RELEASE') {
      checkpoint = checkpoint.withStep('RELEASE', definition.issues.length, now);
      persistCheckpoint(definition, this.checkpointRepository, checkpoint, dryRun, wouldWrite, 'advance to RELEASE');
    }
    return this.makeDirective(definition, checkpoint, dryRun, wouldWrite, {
      actionType: 'release',
      actionable: true,
      step: 'RELEASE',
      title: 'Prepare milestone release PR',
      description: `All implementation issues are closed; prepare release '${definition.release.expectedSemVerLabel}' for version ${definition.release.targetVersion}.`,
      humanSummary: `Run 'codeloop phase release ${definition.id}' to prepare the release PR with label '${definition.release.expectedSemVerLabel}'.`,
      nextCommand: `codeloop phase release ${definition.id}`
    });
  }

  private async resolveReleasePr(
    definition: PhaseDefinition,
    checkpoint: PhaseCheckpoint,
    workspaceRoot: string
  ): Promise<{ readonly ok: true; readonly pr: GithubPrView } | { readonly ok: false; readonly code: string; readonly reason: string }> {
    let pr: GitHubPullRequestData | null = null;
    if (this.githubGateway?.fetchPullRequestByNumber && checkpoint.release.prNumber) {
      try {
        pr = await Promise.resolve(
          this.githubGateway.fetchPullRequestByNumber(checkpoint.release.prNumber, {
            cwd: workspaceRoot
          })
        );
      } catch (err) {
        return {
          ok: false,
          code: PHASE_STOP_CODES.PR_UNRESOLVED,
          reason: `Could not fetch release PR #${checkpoint.release.prNumber}: ${err instanceof Error ? err.message : String(err)}`
        };
      }
      if (!pr) {
        return {
          ok: false,
          code: PHASE_STOP_CODES.RELEASE_PR_MISSING,
          reason: `Release PR #${checkpoint.release.prNumber} was not found.`
        };
      }
    } else if (this.githubGateway?.listPullRequests) {
      try {
        const candidates = await Promise.resolve(
          this.githubGateway.listPullRequests({
            headBranch: definition.collectorBranch,
            state: 'all',
            cwd: workspaceRoot
          })
        );
        const matching = candidates.filter(
          (candidate) =>
            candidate.headRefName === definition.collectorBranch &&
            candidate.baseRefName === definition.release.baseBranch
        );
        if (matching.length === 0) {
          return {
            ok: false,
            code: PHASE_STOP_CODES.RELEASE_PR_MISSING,
            reason: `No release PR found for head '${definition.collectorBranch}' into '${definition.release.baseBranch}'.`
          };
        }
        if (matching.length > 1) {
          return {
            ok: false,
            code: PHASE_STOP_CODES.PR_AMBIGUOUS,
            reason: `Multiple release PRs found for '${definition.collectorBranch}': ${matching.map((m) => `#${m.number}`).join(', ')}.`
          };
        }
        pr = matching[0];
      } catch (err) {
        return {
          ok: false,
          code: PHASE_STOP_CODES.PR_UNRESOLVED,
          reason: `Could not list release PRs: ${err instanceof Error ? err.message : String(err)}`
        };
      }
    }
    if (!pr) {
      return {
        ok: false,
        code: PHASE_STOP_CODES.RELEASE_PR_MISSING,
        reason: 'No release PR could be resolved.'
      };
    }
    const view = viewFromPr(pr);
    if (!view) {
      return {
        ok: false,
        code: PHASE_STOP_CODES.PR_HEAD_UNKNOWN,
        reason: `Release PR #${pr.number} did not report a head commit SHA.`
      };
    }
    if (view.baseBranch !== definition.release.baseBranch) {
      return {
        ok: false,
        code: PHASE_STOP_CODES.PR_BASE_MISMATCH,
        reason: `Release PR #${view.number} targets '${view.baseBranch}', expected '${definition.release.baseBranch}'.`
      };
    }
    if (view.headBranch !== definition.collectorBranch) {
      return {
        ok: false,
        code: PHASE_STOP_CODES.PR_HEAD_MISMATCH,
        reason: `Release PR #${view.number} head is '${view.headBranch}', expected '${definition.collectorBranch}'.`
      };
    }
    if (!view.labels.includes(definition.release.expectedSemVerLabel)) {
      return {
        ok: false,
        code: PHASE_STOP_CODES.RELEASE_LABEL_MISMATCH,
        reason: `Release PR #${view.number} lacks expected label '${definition.release.expectedSemVerLabel}'.`
      };
    }
    if (checkpoint.release.headSha && checkpoint.release.headSha !== view.headSha) {
      return {
        ok: false,
        code: PHASE_STOP_CODES.PR_HEAD_SHA_CHANGED,
        reason: `Release PR #${view.number} head SHA changed from '${checkpoint.release.headSha}' to '${view.headSha}'.`
      };
    }
    return { ok: true, pr: view };
  }

  private async handleReleasePr(input: {
    readonly definition: PhaseDefinition;
    readonly checkpoint: PhaseCheckpoint;
    readonly workspaceRoot: string;
    readonly dryRun: boolean;
    readonly wouldWrite: string[];
    readonly now: Date;
  }): Promise<PhaseNextResult> {
    const { definition, workspaceRoot, dryRun, wouldWrite, now } = input;
    let checkpoint = input.checkpoint;
    const resolved = await this.resolveReleasePr(definition, checkpoint, workspaceRoot);
    if (!resolved.ok) {
      return this.stopDirective(
        definition,
        checkpoint,
        dryRun,
        wouldWrite,
        resolved.code,
        resolved.reason,
        false,
        now
      );
    }
    const pr = resolved.pr;
    if (pr.state === 'MERGED') {
      let mergeCommit = pr.mergeCommitSha;
      if (!mergeCommit && checkpoint.release.prNumber && this.githubGateway?.fetchPullRequestByNumber) {
        try {
          const fresh = await Promise.resolve(
            this.githubGateway.fetchPullRequestByNumber(checkpoint.release.prNumber, { cwd: workspaceRoot })
          );
          mergeCommit = fresh?.mergeCommitSha ?? null;
        } catch {
          mergeCommit = null;
        }
      }
      if (!mergeCommit) mergeCommit = checkpoint.release.mergeCommit;
      if (!mergeCommit) {
        return this.stopDirective(
          definition,
          checkpoint,
          dryRun,
          wouldWrite,
          PHASE_STOP_CODES.MERGE_COMMIT_UNVERIFIABLE,
          `Release PR #${pr.number} is MERGED but its merge commit could not be verified.`,
          false,
          now
        );
      }
      checkpoint = checkpoint.withRelease(
        { status: 'MERGED', mergeCommit, headSha: pr.headSha, prNumber: pr.number, prUrl: redactFor(definition, pr.url), label: definition.release.expectedSemVerLabel },
        now
      );
      checkpoint = checkpoint.withStep('VERIFY_RELEASE', undefined, now);
      persistCheckpoint(definition, this.checkpointRepository, checkpoint, dryRun, wouldWrite, 'record merged release PR');
      return this.handleVerifyRelease({ definition, checkpoint, workspaceRoot, dryRun, wouldWrite, now });
    }
    if (pr.state === 'CLOSED') {
      return this.stopDirective(
        definition,
        checkpoint,
        dryRun,
        wouldWrite,
        PHASE_STOP_CODES.PR_CLOSED_UNMERGED,
        `Release PR #${pr.number} is CLOSED without being merged.`,
        false,
        now
      );
    }
    const checkEval = await evaluatePrChecks(this.githubGateway, pr.number, workspaceRoot);
    const releaseChecksStartedAt = checkpoint.release.checksStartedAt ?? now.toISOString();
    const elapsedMs = Math.max(0, now.getTime() - Date.parse(releaseChecksStartedAt));
    const timeoutMs = definition.waitPolicy.checkTimeoutSeconds * MS_PER_SECOND;
    const retryAfter = (remainingMs: number): number =>
      Math.max(1, Math.min(definition.waitPolicy.checkIntervalSeconds, Math.ceil(remainingMs / MS_PER_SECOND)));

    if (checkEval.outcome === 'failed') {
      checkpoint = checkpoint.withRelease(
        { status: 'CHECKS_FAILED', headSha: pr.headSha, prNumber: pr.number, prUrl: redactFor(definition, pr.url), label: definition.release.expectedSemVerLabel, stopReason: checkEval.detail },
        now
      );
      return this.stopDirective(
        definition,
        checkpoint,
        dryRun,
        wouldWrite,
        PHASE_STOP_CODES.RELEASE_CHECKS_FAILED,
        checkEval.detail,
        false,
        now
      );
    }
    if (checkEval.outcome === 'pending' || checkEval.outcome === 'infra_error') {
      if (elapsedMs >= timeoutMs) {
        return this.stopDirective(
          definition,
          checkpoint,
          dryRun,
          wouldWrite,
          checkEval.outcome === 'infra_error' ? PHASE_STOP_CODES.CHECKS_INFRA_ERROR : PHASE_STOP_CODES.CHECKS_TIMEOUT,
          checkEval.detail,
          false,
          now
        );
      }
      checkpoint = checkpoint.withRelease(
        {
          status: 'CHECKS_PENDING',
          headSha: pr.headSha,
          prNumber: pr.number,
          prUrl: redactFor(definition, pr.url),
          label: definition.release.expectedSemVerLabel,
          checksStartedAt: releaseChecksStartedAt
        },
        now
      );
      persistCheckpoint(definition, this.checkpointRepository, checkpoint, dryRun, wouldWrite, 'record pending release checks');
      return this.makeDirective(definition, checkpoint, dryRun, wouldWrite, {
        actionType: 'await_checks',
        actionable: false,
        step: 'RELEASE_CHECKS',
        title: `Awaiting release PR #${pr.number} checks`,
        description: checkEval.detail,
        humanSummary: `Release PR #${pr.number} checks are pending; retry in ${retryAfter(timeoutMs - elapsedMs)}s.`,
        nextCommand: `codeloop phase next ${definition.id} --json`,
        retryAfterSeconds: retryAfter(timeoutMs - elapsedMs),
        pr
      });
    }
    if (checkEval.outcome === 'none') {
      const graceMs = definition.waitPolicy.noChecksGraceSeconds * MS_PER_SECOND;
      if (elapsedMs < graceMs) {
        checkpoint = checkpoint.withRelease(
          {
            status: 'CHECKS_PENDING',
            headSha: pr.headSha,
            prNumber: pr.number,
            prUrl: redactFor(definition, pr.url),
            label: definition.release.expectedSemVerLabel,
            checksStartedAt: releaseChecksStartedAt
          },
          now
        );
        persistCheckpoint(definition, this.checkpointRepository, checkpoint, dryRun, wouldWrite, 'record pending no-checks grace for release PR');
        return this.makeDirective(definition, checkpoint, dryRun, wouldWrite, {
          actionType: 'await_checks',
          actionable: false,
          step: 'RELEASE_CHECKS',
          title: `Awaiting release PR checks grace`,
          description: checkEval.detail,
          humanSummary: `Release PR #${pr.number} reported no checks; waiting ${retryAfter(graceMs - elapsedMs)}s.`,
          nextCommand: `codeloop phase next ${definition.id} --json`,
          retryAfterSeconds: retryAfter(graceMs - elapsedMs),
          pr
        });
      }
      if (!definition.mergePolicy.allowNoChecks) {
        return this.stopDirective(
          definition,
          checkpoint,
          dryRun,
          wouldWrite,
          PHASE_STOP_CODES.RELEASE_CHECKS_FAILED,
          `Release PR #${pr.number} reported no checks and mergePolicy.allowNoChecks is false.`,
          false,
          now
        );
      }
    }

    checkpoint = checkpoint.withRelease(
      { status: 'CHECKS_PASSED', headSha: pr.headSha, prNumber: pr.number, prUrl: redactFor(definition, pr.url), label: definition.release.expectedSemVerLabel },
      now
    );
    checkpoint = checkpoint.withStep('RELEASE_MERGE', undefined, now);
    persistCheckpoint(definition, this.checkpointRepository, checkpoint, dryRun, wouldWrite, 'advance to RELEASE_MERGE');
    return this.makeDirective(definition, checkpoint, dryRun, wouldWrite, {
      actionType: 'merge_release',
      actionable: true,
      step: 'RELEASE_MERGE',
      title: `Merge release PR #${pr.number}`,
      description: `Release PR #${pr.number} is green at head ${pr.headSha}; merge with configured method '${definition.mergePolicy.method}'.`,
      humanSummary: `Run 'codeloop phase merge-release ${definition.id}' to merge release PR #${pr.number}.`,
      nextCommand: `codeloop phase merge-release ${definition.id}`,
      pr
    });
  }

  private async handleVerifyRelease(input: {
    readonly definition: PhaseDefinition;
    readonly checkpoint: PhaseCheckpoint;
    readonly workspaceRoot: string;
    readonly dryRun: boolean;
    readonly wouldWrite: string[];
    readonly now: Date;
  }): Promise<PhaseNextResult> {
    const { definition, workspaceRoot, dryRun, wouldWrite, now } = input;
    let checkpoint = input.checkpoint;
    const release = definition.release;
    const stop = (code: string, reason: string, humanGate = false): PhaseNextResult =>
      this.stopDirective(definition, checkpoint, dryRun, wouldWrite, code, reason, humanGate, now);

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
      return stop(
        PHASE_STOP_CODES.RELEASE_VERSION_MISMATCH,
        `Could not read '${release.versionSource.file}' at '${baseRef}'.`
      );
    }
    const version = parseVersionText(rawVersion, release.versionSource);
    if (version !== release.targetVersion) {
      return stop(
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
    const releasePatch: Record<string, unknown> = {
      label: release.expectedSemVerLabel,
      targetVersion: release.targetVersion,
      prNumber: checkpoint.release.prNumber,
      headSha: checkpoint.release.headSha
    };
    if (tagPresent) {
      if (release.tagPolicy === 'forbidden') {
        return stop(PHASE_STOP_CODES.UNEXPECTED_TAG, `Tag '${tagName}' exists but tagPolicy is 'forbidden'.`);
      }
      if (tagState.localSha && tagState.remoteSha && tagState.localSha !== tagState.remoteSha) {
        return stop(
          PHASE_STOP_CODES.TAG_MISMATCH,
          `Tag '${tagName}' differs between local (${tagState.localSha}) and remote (${tagState.remoteSha}).`
        );
      }
      const tagSha = tagState.localSha ?? tagState.remoteSha!;
      const baseTip =
        originRef ??
        localRef ??
        checkpoint.release.mergeCommit;
      if (!baseTip) {
        return stop(PHASE_STOP_CODES.TAG_MISMATCH, `Cannot resolve base branch tip to verify tag '${tagName}'.`);
      }
      const onBase =
        tagSha === baseTip ||
        (await this.gitGateway.isAncestor(tagSha, baseTip, workspaceRoot));
      if (!onBase) {
        return stop(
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
        return stop(
          PHASE_STOP_CODES.TAG_MISMATCH,
          `Version at tag '${tagName}' is '${versionAtTag ?? 'unreadable'}', expected '${release.targetVersion}'.`
        );
      }
      releasePatch.tagName = tagName;
      releasePatch.tagSha = tagSha;
    } else if (release.tagPolicy === 'required') {
      const observedAt = checkpoint.release.tagObservedAt ?? now.toISOString();
      if (!checkpoint.release.tagObservedAt) {
        checkpoint = checkpoint.withRelease({ tagObservedAt: observedAt }, now);
        persistCheckpoint(definition, this.checkpointRepository, checkpoint, dryRun, wouldWrite, 'record tag observation start');
      }
      const elapsedMs = Math.max(0, now.getTime() - Date.parse(observedAt));
      const timeoutMs = release.tagWaitTimeoutSeconds * MS_PER_SECOND;
      if (elapsedMs >= timeoutMs) {
        return stop(
          PHASE_STOP_CODES.TAG_TIMEOUT,
          `Tag '${tagName}' did not appear within ${release.tagWaitTimeoutSeconds}s.`
        );
      }
      const retryAfterSeconds = Math.max(
        1,
        Math.min(
          definition.waitPolicy.checkIntervalSeconds,
          Math.ceil((timeoutMs - elapsedMs) / MS_PER_SECOND)
        )
      );
      return this.makeDirective(definition, checkpoint, dryRun, wouldWrite, {
        actionType: 'await_tag',
        actionable: false,
        step: 'VERIFY_RELEASE',
        title: `Awaiting tag ${tagName}`,
        description: `Tag '${tagName}' is required and not yet published.`,
        humanSummary: `Awaiting required tag '${tagName}'; retry in ${retryAfterSeconds}s.`,
        nextCommand: `codeloop phase next ${definition.id} --json`,
        retryAfterSeconds
      });
    } else {
      releasePatch.tagName = null;
      releasePatch.tagSha = null;
    }

    if (
      release.verifyCommand &&
      checkpoint.release.status !== 'VERIFIED' &&
      checkpoint.release.verifiedVersion !== release.targetVersion
    ) {
      if (dryRun) {
        wouldWrite.push(`run release verify command: ${release.verifyCommand}`);
      }
      checkpoint = checkpoint.withRelease(releasePatch as never, now);
      if (checkpoint.currentStep !== 'VERIFY_RELEASE') {
        checkpoint = checkpoint.withStep('VERIFY_RELEASE', undefined, now);
      }
      persistCheckpoint(definition, this.checkpointRepository, checkpoint, dryRun, wouldWrite, 'record verified version awaiting verify command');
      return this.makeDirective(definition, checkpoint, dryRun, wouldWrite, {
        actionType: 'verify_release',
        actionable: true,
        step: 'VERIFY_RELEASE',
        title: 'Run configured release verification command',
        description: `Run '${release.verifyCommand}' and record redacted evidence.`,
        humanSummary: `Run 'codeloop phase verify-release ${definition.id}' to execute the configured release verification command.`,
        nextCommand: `codeloop phase verify-release ${definition.id}`
      });
    }

    const tagEvidence = tagPresent
      ? `tag ${tagName}@${releasePatch.tagSha as string} verified`
      : `tag skipped (${release.tagPolicy})`;
    const evidence =
      checkpoint.release.verificationEvidence ??
      redactFor(
        definition,
        `base ${release.baseBranch} version ${version} matches ${release.targetVersion}; ${tagEvidence}`
      );
    checkpoint = checkpoint.withRelease(
      {
        ...(releasePatch as Record<string, unknown>),
        status: 'VERIFIED',
        verifiedVersion: version,
        verificationEvidence: evidence,
        stopReason: null
      } as never,
      now
    );
    checkpoint = checkpoint.withStep('POST_RELEASE', undefined, now);
    persistCheckpoint(definition, this.checkpointRepository, checkpoint, dryRun, wouldWrite, 'record release VERIFIED');
    return this.handlePostRelease({ definition, checkpoint, workspaceRoot, dryRun, wouldWrite, now });
  }

  private async handlePostRelease(input: {
    readonly definition: PhaseDefinition;
    readonly checkpoint: PhaseCheckpoint;
    readonly workspaceRoot: string;
    readonly dryRun: boolean;
    readonly wouldWrite: string[];
    readonly now: Date;
  }): Promise<PhaseNextResult> {
    const { definition, workspaceRoot, dryRun, wouldWrite, now } = input;
    let checkpoint = input.checkpoint;
    const records = checkpoint.postRelease.checks;
    const failed = records.filter((record) => record.status === 'failed');
    const blocked = records.filter((record) => record.status === 'blocked');
    if (failed.length > 0 || blocked.length > 0) {
      const code = failed.length > 0 ? PHASE_STOP_CODES.POST_RELEASE_FAILED : PHASE_STOP_CODES.POST_RELEASE_BLOCKED;
      const list = [...failed, ...blocked]
        .map((record) => `${record.id}: ${record.reason ?? record.status}`)
        .join('; ');
      return this.stopDirective(
        definition,
        checkpoint,
        dryRun,
        wouldWrite,
        code,
        `Post-release checks did not pass: ${list}`,
        false,
        now
      );
    }
    const allDone = records.every(
      (record) => record.status === 'passed' || record.status === 'skipped'
    );
    if (allDone) {
      if (definition.reporting.updateUmbrella && !checkpoint.reporting.finalSummaryPosted) {
        const summary = formatFinalPhaseSummary(definition, checkpoint);
        try {
          const posted = await postUmbrellaCommentOnce({
            definition,
            githubGateway: this.githubGateway,
            umbrellaIssue: definition.umbrellaIssue,
            marker: phaseSummaryMarker(definition.id),
            body: summary,
            workspaceRoot,
            dryRun,
            wouldWrite
          });
          if (posted.posted || posted.alreadyPresent) {
            checkpoint = checkpoint.withReporting({ finalSummaryPosted: true }, now);
          }
        } catch (err) {
          if (err instanceof PhaseOrchestrationError) {
            return this.stopDirective(
              definition,
              checkpoint,
              dryRun,
              wouldWrite,
              err.reason,
              err.message,
              false,
              now
            );
          }
          throw err;
        }
      }
      const nextStatus = 'PASSED';
      checkpoint = checkpoint.withPostRelease({ status: nextStatus }, now);
      checkpoint = checkpoint.withStep('COMPLETE', checkpoint.currentIssueIndex, now);
      persistCheckpoint(definition, this.checkpointRepository, checkpoint, dryRun, wouldWrite, 'mark phase COMPLETE');
      return this.makeDirective(definition, checkpoint, dryRun, wouldWrite, {
        actionType: 'complete',
        actionable: false,
        step: 'COMPLETE',
        title: 'Phase complete',
        description: `Phase '${definition.id}' completed all issues, release verification and post-release checks.`,
        humanSummary: formatFinalPhaseSummary(definition, checkpoint)
      });
    }

    const pendingDef = definition.postRelease.checks.find((check) => {
      const record = records.find((r) => r.id === check.id);
      return record ? record.status === 'pending' : true;
    });
    if (!pendingDef) {
      return this.makeDirective(definition, checkpoint, dryRun, wouldWrite, {
        actionType: 'complete',
        actionable: false,
        step: 'POST_RELEASE',
        title: 'Post-release checks pending',
        description: 'No pending post-release check definition was found.',
        humanSummary: 'Inspect phase post-release check state.'
      });
    }
    if (pendingDef.type === 'command') {
      return this.makeDirective(definition, checkpoint, dryRun, wouldWrite, {
        actionType: 'post_release',
        actionable: true,
        step: 'POST_RELEASE',
        title: `Run post-release check '${pendingDef.id}'`,
        description: pendingDef.title,
        humanSummary: `Run 'codeloop phase post-release ${definition.id}' to execute configured check '${pendingDef.id}'.`,
        nextCommand: `codeloop phase post-release ${definition.id}`
      });
    }
    const command = `codeloop phase record-check ${definition.id} ${pendingDef.id} <passed|failed|skipped|blocked> --reason "<text>"`;
    return this.makeDirective(definition, checkpoint, dryRun, wouldWrite, {
      actionType: 'human_gate',
      actionable: false,
      step: 'POST_RELEASE',
      title: `Post-release checklist '${pendingDef.id}'`,
      description: `${pendingDef.title}: ${(pendingDef.items ?? []).join('; ')}`,
      humanSummary: `Complete checklist '${pendingDef.id}' (${(pendingDef.items ?? []).join('; ')}) and record it with: ${command}`,
      nextCommand: command,
      humanGate: {
        checklist: pendingDef.items ?? [],
        command
      }
    });
  }
}
