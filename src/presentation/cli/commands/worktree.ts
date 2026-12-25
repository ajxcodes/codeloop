import { ManageWorktreeUseCase } from '../../../application';
import { WORKTREE_SUBCOMMANDS, EXIT_CODE_FAILURE, EXIT_CODE_SUCCESS, parseIssueToken, DEFAULT_STATE_DIR, DEFAULT_STATE_FILE } from '../../../domain';
import { FileStateRepository } from '../../../infrastructure';
import * as path from 'path';
import * as fs from 'fs';
import type { CliCommandContext } from '../context';

export async function runWorktreeCommand(cliContext: CliCommandContext): Promise<number> {
  const { worktreeManager, stateRepo, options, issueValue } = cliContext;

  const manageWorktreeUseCase = new ManageWorktreeUseCase(worktreeManager, stateRepo);
  const sub = options.worktreeSubcommand || 'list';
  // Issue #556: ONE vocabulary. The parser validates against the domain
  // registry, so the accepted set and the error text cannot drift from it.
  if (!WORKTREE_SUBCOMMANDS.includes(sub)) {
    const usage = WORKTREE_SUBCOMMANDS
      .map((candidate) => (candidate === 'remove' || candidate === 'rm' ? `${candidate} <task-id>` : candidate))
      .join(', ');
    console.error(`Unknown worktree subcommand: '${sub}'. Valid subcommands: ${usage}\n`);
    return EXIT_CODE_FAILURE;
  }

  if (sub === 'list') {
    const res = await manageWorktreeUseCase.list({
      includeExternal: options.all
    });
    const list = res.data || [];
    // #339 (item 5): the header used to claim every row was "Active" while
    // git itself reported the registration `prunable`, and the table had no
    // Status column to tell the two apart.
    console.log('\n=== CodeLoop: Isolated Git Worktrees ===');
    if (list.length === 0) {
      console.log('No isolated worktrees found.\n');
    } else {
      console.log('---------------------------------------------------------------------------------------------');
      console.log('Task ID      Branch                         Status    Worktree Directory');
      console.log('---------------------------------------------------------------------------------------------');
      for (const wt of list) {
        const idPad = wt.taskId.padEnd(12);
        const bPad = wt.branch.padEnd(30);
        const status = wt.prunable ? 'prunable' : 'active';
        console.log(`${idPad} ${bPad} ${status.padEnd(8)} ${wt.worktreePath}`);
      }
      console.log('---------------------------------------------------------------------------------------------\n');
    }
    return EXIT_CODE_SUCCESS;
  }

  if (sub === 'clean' || sub === 'prune') {
    console.log(
      options.dryRun
        ? 'Simulating orphaned git worktree and lock pruning...'
        : 'Pruning orphaned git worktrees and locks...'
    );
    const res = await manageWorktreeUseCase.clean({
      subagents: options.subagents,
      all: options.all,
      dryRun: options.dryRun
    });
    console.log(`${options.dryRun ? '[dry-run] ' : '✓ '}${res.message}\n`);
    return EXIT_CODE_SUCCESS;
  }

  if (sub === 'remove' || sub === 'rm') {
    if (!options.worktreeTarget) {
      console.error('Error: Please specify task ID or worktree path to remove. Example: codeloop worktree remove 87');
      return EXIT_CODE_FAILURE;
    }

    // Issue #282: resolve FIRST (the resolver validates the target and
    // proves it stays inside `<root>/.worktrees`) and never print a success
    // line for something that was not removed. Any refusal — absolute
    // path, `..`, separator, symlink, missing, unregistered — lands in the
    // catch and exits non-zero with the reason on stderr.
    const workspaceDir = cliContext.lifecycleWorkspaceDir;
    try {
      const targetPath = await worktreeManager.resolveTaskWorktreePath(
        workspaceDir,
        options.worktreeTarget
      );
      console.log(
        `${options.dryRun ? '[dry-run] Would remove' : 'Removing'} worktree at ${targetPath}...`
      );

      // Descriptor scope uses the SAME issue grammar as every other
      // command (#250): an explicit `--issue` wins, else a purely numeric
      // target scopes the task checkpoint; anything else leaves it absent
      // and the path-matched scan decides.
      const parsedTarget = parseIssueToken(options.worktreeTarget);
      const targetIssue =
        issueValue ?? (parsedTarget.kind === 'valid' ? parsedTarget.issue : null);

      // Issue #266 (absorbs #287): descriptor clearing must target the
      // REPOSITORY's checkpoint, not the caller's worktree-local one. When
      // `worktree remove` runs from inside `.worktrees/<id>`, the caller's
      // state root IS the directory this command deletes first.
      const removalRoot =
        cliContext.workspaceScope.mode === 'package'
          ? cliContext.stateRoot
          : worktreeManager.resolveRepositoryRoot
            ? await worktreeManager.resolveRepositoryRoot(workspaceDir)
            : cliContext.stateRoot;
      const removalStateRepo = new FileStateRepository({
        workspaceDir: removalRoot,
        // Bind the ROOT checkpoint as the PRIMARY candidate and do NOT pass
        // `issue:`: that keeps the legacy root `.agyloop/state.json` on the
        // watchlist (the dual-checkpoint case pinned by cli-worktree-remove
        // T-P9). `clearDescriptor` adds `.agyloop/tasks/<id>.json` from its
        // own `issue` parameter and from the path-matched `listAllStates()`
        // sweep.
        stateFilePath: path.join(removalRoot, DEFAULT_STATE_DIR, DEFAULT_STATE_FILE)
      });
      const removalUseCase = new ManageWorktreeUseCase(worktreeManager, removalStateRepo);

      // `--prune-stale` is the supported repair for a descriptor whose
      // directory is gone (#282 review iteration 2). The plain command must
      // keep refusing a missing path (AC-2), so this opt-in is the only
      // path that clears a descriptor without a live worktree — and it
      // touches the checkpoint only, never the filesystem.
      if (options.pruneStale) {
        if (fs.existsSync(targetPath)) {
          console.error(
            `✗ Worktree directory still exists at ${targetPath}; run without --prune-stale to remove it normally.`
          );
          return EXIT_CODE_FAILURE;
        }

        const pruned = await removalUseCase.clearStaleDescriptor({
          worktreePath: targetPath,
          issue: targetIssue,
          dryRun: options.dryRun
        });

        if (!pruned.success) {
          console.error(`✗ ${pruned.message}`);
          return EXIT_CODE_FAILURE;
        }

        console.log(`${options.dryRun ? '[dry-run] ' : '✓ '}${pruned.message}\n`);
        return EXIT_CODE_SUCCESS;
      }

      const res = await removalUseCase.teardown({
        worktreePath: targetPath,
        workspaceDir: cliContext.workspaceScope.workspaceDir,
        taskId: options.worktreeTarget,
        issue: targetIssue,
        dryRun: options.dryRun
      });

      // Belt-and-braces over the manager's own post-condition: never print
      // `✓` for a path that still exists. On a DRY RUN the directory is
      // EXPECTED to still exist — that is the whole point — so the check is
      // inverted (#248, R5).
      if (options.dryRun) {
        if (!fs.existsSync(targetPath)) {
          console.error(`✗ A dry run removed the worktree at ${targetPath}; nothing may be deleted.`);
          return EXIT_CODE_FAILURE;
        }
        console.log(`[dry-run] ${res.message}\n`);
        return EXIT_CODE_SUCCESS;
      }
      if (fs.existsSync(targetPath)) {
        console.error(`✗ Worktree still exists after removal: ${targetPath}`);
        return EXIT_CODE_FAILURE;
      }

      console.log(`✓ ${res.message}\n`);
      return EXIT_CODE_SUCCESS;
    } catch (err: unknown) {
      console.error(`✗ ${err instanceof Error ? err.message : String(err)}`);
      return EXIT_CODE_FAILURE;
    }
  }
  // Every member of WORKTREE_SUBCOMMANDS is handled above; this keeps the
  // case terminal if the registry grows without a dispatch branch.
  return EXIT_CODE_FAILURE;
}
