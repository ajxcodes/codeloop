/**
 * codeloop - ManageIssueMigrationUseCase (Application Layer)
 *
 * Coordinates private vs public issue tracking and migration hooks:
 * 1. Background Issue Management: updates/closes private tracker issues (ajxcodes/projects#ID)
 *    directly via GitHubGateway without leaking URLs in public commits or PRs.
 * 2. Migration Hooks: executes configured migration command (per_task or milestone_only).
 *
 * Strict Hexagonal Architecture: Depends exclusively on Domain and Ports. Zero direct I/O.
 */

import {
  MIGRATION_MODE_PER_TASK,
  MIGRATION_MODE_MILESTONE_ONLY,
  IssueMigrationError,
  formatMigrationBackLink
} from '../domain';
import { GitHubGateway, GitHubComment, CommandExecutorPort, ConfigRepository } from '../ports';

export interface IssueMigrationParams {
  readonly issueNumber?: number | string | null;
  readonly event: 'task_merged' | 'milestone_merged' | 'commit_executed';
  readonly workspaceDir?: string;
  readonly configPath?: string | null;
  readonly comment?: string | null;
  readonly closeIssue?: boolean;
}

export interface IssueMigrationResult {
  readonly executed: boolean;
  readonly hookTriggered: boolean;
  readonly issueUpdated: boolean;
  readonly message: string;
}

/** Parameters for closing a source issue after a successful migration (#557). */
export interface MigratedSourceClosureParams {
  readonly repo: string;
  readonly issueNumber: number;
  readonly destUrl: string;
  readonly existingComments?: readonly GitHubComment[];
  readonly sourceState?: string;
  readonly cwd?: string;
}

/** Which of the two source-write steps actually ran (#557). */
export interface MigratedSourceClosureResult {
  readonly commented: boolean;
  readonly closed: boolean;
}

export class ManageIssueMigrationUseCase {
  private readonly githubGateway?: GitHubGateway;
  private readonly commandExecutor?: CommandExecutorPort;
  private readonly configRepo?: ConfigRepository;

  constructor(
    githubGateway?: GitHubGateway,
    commandExecutor?: CommandExecutorPort,
    configRepo?: ConfigRepository
  ) {
    this.githubGateway = githubGateway;
    this.commandExecutor = commandExecutor;
    this.configRepo = configRepo;
  }

  public async execute(params: IssueMigrationParams): Promise<IssueMigrationResult> {
    const cwd = params.workspaceDir || process.cwd();
    const config = this.configRepo
      ? this.configRepo.loadConfig({ customPath: params.configPath, cwd })
      : undefined;

    const migrationConfig = config?.migration;
    const mode = migrationConfig?.mode || MIGRATION_MODE_MILESTONE_ONLY;
    const trackerRepo = migrationConfig?.trackerRepo;
    const hookCommand = migrationConfig?.hookCommand;

    let issueUpdated = false;
    let hookTriggered = false;

    // 1. Background Private Issue Management
    if (params.issueNumber && this.githubGateway) {
      const issueNum = Number(params.issueNumber);
      if (Number.isInteger(issueNum) && issueNum > 0) {
        if (params.comment && this.githubGateway.commentOnIssue) {
          try {
            await this.githubGateway.commentOnIssue(issueNum, params.comment, {
              cwd,
              repo: trackerRepo
            });
            issueUpdated = true;
          } catch {
            // Non-fatal background update
          }
        }

        if (params.closeIssue && this.githubGateway.closeIssue) {
          try {
            await this.githubGateway.closeIssue(issueNum, {
              cwd,
              repo: trackerRepo
            });
            issueUpdated = true;
          } catch {
            // Non-fatal
          }
        }
      }
    }

    // 2. Migration Hook Triggering
    const shouldRunHook =
      hookCommand &&
      ((mode === MIGRATION_MODE_PER_TASK && (params.event === 'task_merged' || params.event === 'commit_executed')) ||
        (mode === MIGRATION_MODE_MILESTONE_ONLY && params.event === 'milestone_merged'));

    if (shouldRunHook && this.commandExecutor) {
      try {
        const cmd = params.issueNumber
          ? `${hookCommand} ${params.issueNumber}`
          : hookCommand;
        await this.commandExecutor.execute(cmd, { cwd });
        hookTriggered = true;
      } catch {
        // Non-fatal
      }
    }

    return {
      executed: true,
      hookTriggered,
      issueUpdated,
      message: `Issue migration completed (hook: ${hookTriggered}, updated: ${issueUpdated}).`
    };
  }

  /**
   * Closes a migrated source issue with a `Migrated to <url>` back-link
   * (issue #557).
   *
   * Unlike {@link execute}'s non-fatal background updates, this THROWS on
   * failure: the migration must report a `partial` outcome naming the failed
   * step instead of silently leaving the source open. The back-link is posted
   * only when the supplied comments do not already contain it, and the issue
   * is closed only when it is not already `CLOSED`, so a resumed run writes
   * nothing twice.
   */
  public async closeMigratedIssue(
    params: MigratedSourceClosureParams
  ): Promise<MigratedSourceClosureResult> {
    const gateway = this.githubGateway;
    if (!gateway) {
      throw new IssueMigrationError(
        `the GitHub gateway cannot perform 'commentOnIssue': the migration would be a silent no-op`
      );
    }
    const commentOnIssue = gateway.commentOnIssue;
    const closeIssue = gateway.closeIssue;
    if (typeof commentOnIssue !== 'function') {
      throw new IssueMigrationError(
        `the GitHub gateway cannot perform 'commentOnIssue': the migration would be a silent no-op`
      );
    }
    if (typeof closeIssue !== 'function') {
      throw new IssueMigrationError(
        `the GitHub gateway cannot perform 'closeIssue': the migration would be a silent no-op`
      );
    }

    const backLink = formatMigrationBackLink(params.destUrl);
    const alreadyLinked = (params.existingComments ?? []).some((comment) =>
      (comment.body || '').includes(backLink)
    );

    let commented = false;
    if (!alreadyLinked) {
      await commentOnIssue.call(gateway, params.issueNumber, backLink, {
        cwd: params.cwd,
        repo: params.repo
      });
      commented = true;
    }

    let closed = false;
    if (params.sourceState !== 'CLOSED') {
      await closeIssue.call(gateway, params.issueNumber, { cwd: params.cwd, repo: params.repo });
      closed = true;
    }

    return { commented, closed };
  }
}
