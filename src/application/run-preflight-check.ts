/**
 * codeloop - RunPreFlightCheckUseCase (Application Layer)
 *
 * Coordinates smart pre-flight checks before worktree provisioning:
 * 1. Anti-Duplicate: halts cleanly if task issue is CLOSED on GitHub
 * 2. Anti-Duplicate: halts cleanly if an associated PR is already MERGED *and* asserts delivery (#226)
 * 3. Resume Mode: re-attaches to existing worktree/branch if an OPEN PR or branch already exists
 *
 * Strict Hexagonal Architecture: Depends exclusively on Domain and Ports. Zero direct I/O.
 */

import {
  PreFlightCheckEngine,
  PreFlightCheckResult,
  PreFlightHaltError,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  PREFLIGHT_ACTION_HALT,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  PREFLIGHT_ACTION_RESUME,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  PREFLIGHT_ACTION_PROCEED,
  IssueNumber,
  StateMachine,
  prAssertsIssueDelivery,
  branchNameReferencesIssue,
  ETHER_REQUIRED_HALT_TYPE
} from '../domain';
import type { EtherPreflightSummary } from '../domain';
import { GitHubGateway, WorktreeManagerPort, StateRepository } from '../ports';
import type { CodeLoopConfig } from '../ports';
import type { EtherSandboxService } from './ether-sandbox-service';

export interface RunPreFlightCheckParams {
  readonly issueNumber?: number | string | null;
  readonly workspaceDir?: string;
  readonly trackerRepo?: string;
  readonly config?: CodeLoopConfig;
  /** Active workspace package name; narrows branch matching to package-qualified task branches. */
  readonly workspacePackageName?: string | null;
}

export class RunPreFlightCheckUseCase {
  private readonly githubGateway?: GitHubGateway;
  private readonly worktreeManager?: WorktreeManagerPort;
  private readonly stateRepo?: StateRepository;
  private readonly etherSandboxService?: EtherSandboxService;

  constructor(
    githubGateway?: GitHubGateway,
    worktreeManager?: WorktreeManagerPort,
    stateRepo?: StateRepository,
    etherSandboxService?: EtherSandboxService
  ) {
    this.githubGateway = githubGateway;
    this.worktreeManager = worktreeManager;
    this.stateRepo = stateRepo;
    this.etherSandboxService = etherSandboxService;
  }

  public async execute(params: RunPreFlightCheckParams = {}): Promise<PreFlightCheckResult> {
    let rawIssue = params.issueNumber;
    const cwd = params.workspaceDir || process.cwd();

    // Ether sandbox pre-flight diagnostics run on EVERY evaluation (including
    // the no-issue early return). Absent Ether is non-fatal unless required.
    let sandboxSummary: EtherPreflightSummary | undefined;
    if (this.etherSandboxService) {
      try {
        sandboxSummary = await this.etherSandboxService.preflight({
          workspaceDir: cwd,
          config: params.config
        });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        sandboxSummary = {
          status: 'degraded',
          edition: null,
          runtimeStatus: null,
          runtimeEngine: null,
          runtimeVersion: null,
          socketPath: null,
          rootless: null,
          arch: null,
          os: null,
          version: null,
          warnings: [`ether_unavailable: ${message}`],
          errorCode: 'ether_unavailable',
          errorMessage: message,
          skippedReason: null,
          ...(params.config?.sandbox?.ether?.required === true ? { requiredFailure: true } : {})
        };
      }
      if (sandboxSummary.requiredFailure === true) {
        throw new PreFlightHaltError(
          sandboxSummary.errorMessage ||
            sandboxSummary.skippedReason ||
            'Ether sandbox is required by sandbox.ether.required=true but unavailable.',
          ETHER_REQUIRED_HALT_TYPE,
          {
            issueNumber:
              rawIssue !== null && rawIssue !== undefined ? String(rawIssue) : undefined
          }
        );
      }
    }
    const withSandbox = (result: PreFlightCheckResult): PreFlightCheckResult =>
      sandboxSummary ? { ...result, sandbox: sandboxSummary } : result;

    // Context auto-inference if issue is null/undefined
    if (rawIssue === null || rawIssue === undefined || String(rawIssue).trim() === '') {
      let inferred = IssueNumber.inferFromPath(cwd);
      if (!inferred && this.worktreeManager && this.worktreeManager.resolveBaseBranch) {
        try {
          const currentBranch = await this.worktreeManager.resolveBaseBranch(cwd);
          inferred = IssueNumber.inferFromBranch(currentBranch);
        } catch {
          // Non-fatal
        }
      }

      if (inferred) {
        rawIssue = inferred;
        if (this.stateRepo) {
          try {
            const snapshot = await this.stateRepo.load();
            if (snapshot && !snapshot.issue) {
              const sm = StateMachine.fromSnapshot(snapshot);
              sm.setIssue(inferred);
              await this.stateRepo.save(sm.toSnapshot());
            }
          } catch {
            // Non-fatal persistence
          }
        }
      }
    }

    if (rawIssue === null || rawIssue === undefined || String(rawIssue).trim() === '') {
      return withSandbox(
        PreFlightCheckEngine.evaluate({
          issueNumber: null
        })
      );
    }

    const issueId = String(rawIssue).trim();
    const issueNum = Number(issueId);

    let issueState: string | null = null;

    // 1. Fetch GitHub Issue Status
    if (this.githubGateway && Number.isInteger(issueNum) && issueNum > 0) {
      try {
        const issueData = await this.githubGateway.fetchIssue(issueNum, {
          cwd,
          repo: params.trackerRepo
        });
        if (issueData && issueData.state) {
          issueState = issueData.state.toUpperCase();
        }
      } catch {
        // Network or offline fallback
      }
    }

    // Evaluate closed issue immediately
    if (issueState === 'CLOSED') {
      const haltMsg = `Task #${issueId} is already closed.`;
      throw new PreFlightHaltError(haltMsg, 'CLOSED', { issueNumber: issueId });
    }

    // 2. Check for Existing Pull Requests (Merged or Open)
    if (this.githubGateway && this.githubGateway.findPullRequest) {
      try {
        // Search PR by issue number or head branch prefix
        let pr = await this.githubGateway.findPullRequest({
          issueNumber: issueId,
          cwd,
          repo: params.trackerRepo
        });

        if (!pr) {
          pr = await this.githubGateway.findPullRequest({
            headBranch: `task/${issueId}`,
            cwd,
            repo: params.trackerRepo
          });
        }
        if (!pr) {
          pr = await this.githubGateway.findPullRequest({
            headBranch: `fix/${issueId}`,
            cwd,
            repo: params.trackerRepo
          });
        }

        if (pr) {
          if (pr.merged || pr.state === 'MERGED') {
            if (issueState === 'CLOSED') {
              const closedBase = pr.baseRefName || 'main';
              throw new PreFlightHaltError(
                `PR for task #${issueId} is already merged into ${closedBase}.`,
                'MERGED',
                { issueNumber: issueId, baseBranch: closedBase, prNumber: pr.number }
              );
            }

            // #226: a branch name is a naming convention, not a delivery claim.
            const assertsDelivery = prAssertsIssueDelivery(pr, issueId);

            if (assertsDelivery) {
              const base = pr.baseRefName || 'main';
              throw new PreFlightHaltError(
                `PR #${pr.number} for task #${issueId} merged into ${base} and asserts delivery ` +
                `(closing keyword for #${issueId}), but the issue is still open.`,
                'MERGED',
                { issueNumber: issueId, baseBranch: base, prNumber: pr.number }
              );
            }

            const how = branchNameReferencesIssue(pr.headRefName, issueId)
              ? `was developed on branch '${pr.headRefName}'`
              : 'references the issue number';
            console.warn(
              `[codeloop] Warning: merged PR #${pr.number} ('${pr.title}') ${how} but does not ` +
              `assert delivery of #${issueId} (no "Closes/Fixes/Resolves #${issueId}" in its body).\n` +
              `[codeloop]          Issue #${issueId} is still OPEN, so its work is treated as outstanding.\n` +
              `[codeloop]          If that PR already delivered it, close the issue; otherwise continue.`
            );
            pr = null;
          }

          if (pr && pr.state === 'OPEN') {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            let prReviewComments: any[] = [];
            let prHasChangesRequested = false;

            if (this.githubGateway.fetchPullRequestComments && pr.number) {
              try {
                const comments = await this.githubGateway.fetchPullRequestComments(pr.number, {
                  cwd,
                  repo: params.trackerRepo
                });
                prReviewComments = comments || [];
                prHasChangesRequested = prReviewComments.some(
                  (c) => (c.state || '').toUpperCase() === 'CHANGES_REQUESTED'
                );
              } catch {
                // Non-fatal
              }
            }

            return withSandbox(
              PreFlightCheckEngine.evaluate({
                issueNumber: issueId,
                issueState,
                prState: 'OPEN',
                prNumber: pr.number,
                prBaseBranch: pr.baseRefName,
                prHeadBranch: pr.headRefName,
                mergeStateStatus: pr.mergeStateStatus,
                mergeable: pr.mergeable,
                prReviewComments,
                prHasChangesRequested
              })
            );
          }
        }
      } catch (err: unknown) {
        if (err instanceof PreFlightHaltError) {
          throw err;
        }
        // Non-fatal error during PR inspection
      }
    }

    // 3. Check for Existing Local / Remote Git Branches
    let existingBranch: string | null = null;
    if (this.worktreeManager && this.worktreeManager.listBranches) {
      try {
        const branches = await this.worktreeManager.listBranches({ workspaceDir: cwd });
        const packageName =
          typeof params.workspacePackageName === 'string'
            ? params.workspacePackageName.trim()
            : '';
        const escapedPackage = packageName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const branchPattern = packageName
          ? new RegExp(
              `^(?:task|fix)/${issueId}-${escapedPackage}(?:-[a-z0-9_-]+)?$`,
              'i'
            )
          : new RegExp(`^(?:task|fix)/${issueId}(?:-[a-z0-9_-]+)?$`, 'i');
        const matched = branches.find((b) => branchPattern.test(b));
        if (matched) {
          existingBranch = matched;
        }
      } catch {
        // Non-fatal
      }
    }

    // 4. Run PreFlightCheckEngine evaluation
    const result = PreFlightCheckEngine.evaluate({
      issueNumber: issueId,
      issueState,
      existingBranch
    });

    if (result.isHalt) {
      throw new PreFlightHaltError(result.message, result.haltReason || 'GENERAL', {
        issueNumber: issueId
      });
    }

    return withSandbox(result);
  }
}
