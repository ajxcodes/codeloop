/**
 * codeloop - Swarm worker launcher (issue #612)
 *
 * Presentation adapter that provisions one isolated worktree + per-issue task
 * checkpoint per launched issue. Worktree provisioning is serialized with an
 * internal promise mutex so concurrent launches cannot race `.gitignore` or git
 * worktree metadata.
 */

import { StateMachine } from '../../domain';
import type { SwarmWorkerLauncherPort, SwarmWorkerRequest, SwarmWorkerDispatchResult } from '../../application';
import type { CliCommandContext } from './context';
import { createPhaseIssueDirectiveReader } from './next-action-factory';

export function createSwarmWorkerLauncher(
  cliContext: CliCommandContext
): SwarmWorkerLauncherPort {
  let provisioning: Promise<unknown> = Promise.resolve();

  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = provisioning.then(fn, fn);
    provisioning = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  };

  return {
    async launch(request: SwarmWorkerRequest): Promise<SwarmWorkerDispatchResult> {
      return serialize(async () => {
        const workspaceDir = request.workspaceDir;
        const repo =
          typeof cliContext.stateRepo.forIssue === 'function'
            ? cliContext.stateRepo.forIssue(request.issue)
            : cliContext.stateRepo;
        const snapshot = await Promise.resolve(repo.load());
        const baseBranch =
          request.baseBranch ??
          request.collectorBranch ??
          cliContext.config.git?.baseBranch ??
          (await cliContext.worktreeManager.resolveBaseBranch(workspaceDir));
        const worktree = await cliContext.worktreeManager.createWorktree({
          taskId: request.issue,
          baseBranch,
          title: request.title,
          workspaceDir
        });

        if (snapshot === null) {
          const sm = StateMachine.createInitial({
            issue: request.issue,
            milestoneTitle: request.milestoneTitle,
            baseBranch,
            worktree
          });
          await Promise.resolve(repo.save(sm.toSnapshot()));
        } else if (snapshot.worktree === null || snapshot.worktree === undefined) {
          const sm = StateMachine.fromSnapshot(snapshot);
          sm.setWorktree(worktree);
          if (!sm.baseBranch) sm.setBaseBranch(baseBranch);
          if (!sm.milestoneTitle) sm.setMilestoneTitle(request.milestoneTitle);
          await Promise.resolve(repo.save(sm.toSnapshot()));
        }

        const taskCheckpointPath =
          typeof repo.getStateFilePath === 'function'
            ? repo.getStateFilePath()
            : request.taskCheckpointPath;
        const reader = createPhaseIssueDirectiveReader(cliContext, cliContext.stateRepo);
        const directive = await reader.getDirective(request.issue, {
          dryRun: false,
          workspaceDir
        });

        return {
          issue: request.issue,
          workerId: `swarm-worker-${request.issue}-${request.attempt}`,
          worktreePath: worktree.worktreePath,
          taskCheckpointPath,
          workerCheckpointPath: request.workerCheckpointPath,
          directive
        };
      });
    }
  };
}
