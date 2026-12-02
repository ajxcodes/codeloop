import { RunLifecycleParams, WorktreeProvisioningProvenance, ProvisionedWorktreeCleanup } from './types';
import { StateMachine, WorktreeDescriptor, WorktreeError, WorktreeCreationError, StateStorageError, StageName, ExecutionMode, MODE_YOLO, STAGE_PLAN, STAGE_APPROVAL, MODE_IMPLEMENT, STAGE_COMPLETED, MODE_STANDARD, isSamePath } from '../../domain';
import type { LifecycleModeRunner } from './types';

/**
 * Helper: resolves an isolated git worktree if enabled for the active task.
 *
 * `null` means "not requested" and NOTHING ELSE (issue #301). The callers that
 * may legitimately skip provisioning are the top guards below: a dry run, an
 * explicit `--no-worktree`, no worktree manager, or no issue. Every failure
 * after that point THROWS — the run never silently degrades to the root
 * workspace while a worktree sits on disk.
 */
export async function resolveWorktree(runner: LifecycleModeRunner,
  sm: StateMachine,
  params: RunLifecycleParams,
  rootWorkspace: string
): Promise<WorktreeDescriptor | null> {
  if (params.dryRun || !runner.worktreeManager || params.worktree === false) {
    return null;
  }

  const taskId = sm.issue || params.issue;
  if (taskId === null || taskId === undefined) {
    return null;
  }

  const manager = runner.worktreeManager;
  let baseBranch = params.baseRef || params.baseBranch;
  let branchPrefix: string | undefined = undefined;

  // Base-branch inference is NON-FATAL: a failed inference falls back to the
  // caller's explicit branch (or the manager's own default).
  if (runner.inferBaseBranchUseCase) {
    try {
      const inference = await runner.inferBaseBranchUseCase.execute({
        issueNumber: taskId,
        title: params.title,
        explicitBaseBranch: baseBranch,
        workspaceDir: rootWorkspace
      });
      baseBranch = inference.baseBranch;
      branchPrefix = inference.taskBranchPrefix;
    } catch {
      // Fallback if inference fails
    }
  }

  let descriptor: WorktreeDescriptor;
  try {
    descriptor = await manager.createWorktree({
      taskId,
      baseBranch,
      branchPrefix,
      title: params.title,
      workspaceDir: rootWorkspace
    });
  } catch (err: unknown) {
    // A pre-existing worktree error keeps its own operation/message; anything
    // else is wrapped so the caller always sees a worktree failure.
    if (err instanceof WorktreeError) {
      throw err;
    }
    const message = err instanceof Error ? err.message : String(err);
    throw new WorktreeCreationError(
      'createWorktree',
      `Failed to create the isolated worktree for issue #${taskId}: ${message}`,
      {},
      err
    );
  }

  sm.setWorktree(descriptor);
  if (baseBranch) {
    sm.setBaseBranch(baseBranch);
  }

  // #234/#226 + #301: the descriptor save is part of the provisioning
  // TRANSACTION. `createWorktree` -> `setWorktree` -> `save`; if the save
  // fails, the just-created worktree is torn down before the error is
  // rethrown, so an on-disk worktree can never outlive a `worktree: null`
  // checkpoint. Failing loudly is what stops the run from continuing from the
  // root workspace as if nothing was requested.
  // `dryRun` returns null at the top of this helper, so this save never fires
  // on a dry run.
  try {
    await runner.stateRepo.save(sm.toSnapshot());
  } catch (err: unknown) {
    let teardownError: unknown = null;
    try {
      await manager.removeWorktree({
        worktreePath: descriptor.worktreePath,
        workspaceDir: rootWorkspace,
        force: true,
        prune: true,
        tolerateMissing: true,
        allowExternal: true
      });
    } catch (teardownErr: unknown) {
      teardownError = teardownErr;
    }

    const base = err instanceof Error ? err.message : String(err);
    const teardown = teardownError
      ? ` Teardown also failed (${teardownError instanceof Error ? teardownError.message : String(teardownError)}); run \`codeloop worktree prune\`.`
      : ' The just-created worktree was torn down.';
    const suffix = `${teardown} The run did NOT continue from the root workspace.`;

    if (err instanceof StateStorageError) {
      throw new StateStorageError(err.filePath, err.operation, `${err.message}${suffix}`, err);
    }
    throw new StateStorageError(
      runner.stateRepo.getStateFilePath(),
      'save',
      `Failed to persist the worktree descriptor for issue #${taskId}: ${base}.${suffix}`,
      err
    );
  }

  return descriptor;
}

/**
 * The ONLY lifecycle legs that START IMPLEMENTATION — and therefore the only
 * ones allowed to create a worktree (issue #301).
 *
 * Every other stage honours the descriptor already on the checkpoint, or runs
 * from the workspace root. `mode=implement` provisions explicitly in
 * `executeImplementMode`; it never reaches this helper.
 */
export function shouldProvisionWorktree(runner: LifecycleModeRunner, stage: StageName, mode: ExecutionMode): boolean {
  if (mode === MODE_YOLO) {
    return stage === STAGE_PLAN || stage === STAGE_APPROVAL;
  }
  return stage === STAGE_APPROVAL;
}

/**
 * True when THIS invocation will provision (or adopt) a worktree, mirroring the
 * dispatch below one-for-one (issue #428):
 *
 *   - IMPLEMENT always calls `resolveWorktree` (`executeImplementMode`);
 *   - YOLO provisions at PLAN/APPROVAL, and a run starting at INITIALIZED/DISCOVERY
 *     plans first and then reaches one of them — a COMPLETED checkpoint never does;
 *   - STANDARD provisions only at APPROVAL (`shouldProvisionWorktree`), so a
 *     first-run `codeloop` that only plans into a plain directory is NOT refused;
 *   - PLAN and COMMIT never provision.
 *
 * `--dry-run`, `--no-worktree`, a finished STANDARD read, a run with no issue and an
 * adapter without the optional probe all return false and keep today's ordering.
 */
export function willProvisionWorktreeInThisRun(runner: LifecycleModeRunner,
  params: RunLifecycleParams,
  requestedMode: ExecutionMode,
  stage: StageName,
  issue: number | null,
  isFinishedStandardRun: boolean
): boolean {
  if (params.dryRun === true || params.worktree === false) return false;
  if (!runner.worktreeManager?.assertWorkspaceProvisionable) return false;
  if (issue === null || issue === undefined) return false;
  if (isFinishedStandardRun) return false;

  if (requestedMode === MODE_IMPLEMENT) return true;
  if (requestedMode === MODE_YOLO) return stage !== STAGE_COMPLETED;
  if (requestedMode === MODE_STANDARD) return stage === STAGE_APPROVAL;
  return false;
}

/**
 * Helper: detaches and removes an isolated worktree upon task completion.
 */
export async function teardownWorktree(runner: LifecycleModeRunner,
  worktree: WorktreeDescriptor | null | undefined,
  rootWorkspace: string
): Promise<void> {
  if (!worktree || !runner.worktreeManager) {
    return;
  }

  try {
    await runner.worktreeManager.removeWorktree({
      worktreePath: worktree.worktreePath,
      workspaceDir: rootWorkspace,
      force: true,
      prune: true,
      // Internal teardown (#282): a worktree deleted out of band must not
      // fail the run, and an adopted worktree may live outside `.worktrees`.
      tolerateMissing: true,
      allowExternal: true
    });
  } catch {
    // Non-fatal
  }
}

/**
 * Captures "did this invocation create it?" evidence BEFORE provisioning
 * (issue #420).
 *
 * #426: provenance comes ONLY from `probeProvisioningState`, which distinguishes
 * a failed read (`null`) from a successful empty read (`[]`). A manager without
 * that method — every adapter whose `listWorktrees`/`listBranches` answer `[]`
 * on a failed `git` read — cannot prove anything, so it yields `null` and the
 * cleanup then declines to touch what it cannot prove it created.
 */
export async function captureWorktreeProvisioningProvenance(runner: LifecycleModeRunner,
  workspace: string
): Promise<WorktreeProvisioningProvenance> {
  const unknown: WorktreeProvisioningProvenance = {
    existingWorktreePaths: null,
    existingBranches: null
  };
  const manager = runner.worktreeManager;
  // #426: a reader that cannot tell a failed read from an empty registry is not
  // provenance. Unknown is the only safe answer, and it removes nothing.
  if (!manager || typeof manager.probeProvisioningState !== 'function') {
    return unknown;
  }
  try {
    const probe = await manager.probeProvisioningState({ workspaceDir: workspace });
    return {
      existingWorktreePaths: probe.worktreePaths,
      existingBranches: probe.localBranches
    };
  } catch {
    return unknown;
  }
}

/**
 * Removes a worktree THIS invocation created and deletes its branch only when
 * the branch is provably new (issue #420).
 *
 * The fail-safe direction is always "leave it": unknown provenance, an adopted
 * or non-canonical worktree, and a failed removal all return
 * `removed === false`, so the caller keeps the descriptor and the surviving
 * worktree stays discoverable through `codeloop status` / `codeloop next`.
 *
 * #426: provenance is PROVEN, not inferred: a reader that answers `[]` on a
 * failed `git` read is not consulted, and every path that keeps something it
 * may have created emits one warning.
 */
export async function discardProvisionedWorktree(runner: LifecycleModeRunner,
  worktree: WorktreeDescriptor,
  provenance: WorktreeProvisioningProvenance,
  workspace: string
): Promise<ProvisionedWorktreeCleanup> {
  const warnings: string[] = [];
  const manager = runner.worktreeManager;
  if (!manager) {
    return { removed: false, warnings };
  }

  // Unknown provenance is never "new" (AC5 of #420, AC1/AC3 of #426).
  const existingWorktreePaths = provenance.existingWorktreePaths;
  if (existingWorktreePaths === null) {
    warnings.push(
      `The worktree at ${worktree.worktreePath} was left in place: this run could not prove whether it created it (the pre-provisioning probe did not answer). Run \`codeloop worktree list\` and remove it with \`codeloop worktree remove ${worktree.taskId}\` if it is not needed.`
    );
    return { removed: false, warnings };
  }

  // A worktree already registered before provisioning was adopted, not
  // created here — never remove it (#282, #287).
  if (existingWorktreePaths.some((existing) => isSamePath(existing, worktree.worktreePath))) {
    return { removed: false, warnings };
  }

  // Only the canonical container is ours to remove; an external or custom
  // path is treated as adopted.
  let canonicalPath: string;
  try {
    canonicalPath = await manager.resolveTaskWorktreePath(workspace, worktree.taskId);
  } catch {
    return { removed: false, warnings };
  }
  if (!isSamePath(canonicalPath, worktree.worktreePath)) {
    return { removed: false, warnings };
  }

  try {
    await manager.removeWorktree({
      worktreePath: worktree.worktreePath,
      workspaceDir: workspace,
      force: true,
      prune: true,
      // Internal teardown (#282): a target deleted out of band must not turn
      // a refusal into a cleanup failure. `allowExternal` is deliberately NOT
      // set: this cleanup only ever targets the canonical path proven above.
      tolerateMissing: true
    });
  } catch (err: unknown) {
    const reason = err instanceof Error ? err.message : String(err);
    warnings.push(
      `The worktree created for issue #${worktree.taskId} at ${worktree.worktreePath} could not be removed (${reason}); run \`codeloop worktree prune\`.`
    );
    return { removed: false, warnings };
  }

  const branch = worktree.branch;
  const existingBranches = provenance.existingBranches;
  const deleteBranch = manager.deleteBranch;

  if (existingBranches === null) {
    // #426 AC5: the branch probe did not answer, so the branch is not provably
    // new. The worktree went; the branch stays and is named.
    warnings.push(
      `The worktree was removed, but branch '${branch}' was left in place: the pre-provisioning branch probe did not answer, so this run cannot prove it created it; run \`git branch -D ${branch}\` if it should be deleted.`
    );
  } else if (!existingBranches.includes(branch)) {
    if (typeof deleteBranch !== 'function') {
      // #426 AC4: the port cannot delete branches; say so instead of keeping
      // the branch in silence.
      warnings.push(
        `The worktree was removed, but this manager cannot delete branch '${branch}'; run \`git branch -D ${branch}\`.`
      );
    } else {
      try {
        await deleteBranch.call(manager, { branchName: branch, workspaceDir: workspace });
      } catch (err: unknown) {
        const reason = err instanceof Error ? err.message : String(err);
        warnings.push(
          `The worktree was removed, but branch '${branch}' could not be deleted (${reason}); run \`git branch -D ${branch}\`.`
        );
      }
    }
  }

  return { removed: true, warnings };
}
