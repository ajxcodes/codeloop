import { resolveCommandContext } from '../scope';
import { SyncUseCase } from '../../../application';
import { EXIT_CODE_SUCCESS, EXIT_CODE_FAILURE } from '../../../domain';
import type { CliCommandContext } from '../context';

export async function runSyncCommand(cliContext: CliCommandContext): Promise<number> {
  const { stateRepo, issueValue, commandExecutor, githubGateway, worktreeManager, options } = cliContext;

  console.log(`\n🔄 CodeLoop: Synchronizing Remote Collector Branch & Merged PRs`);
  try {
    // The scope resolution lives INSIDE the try (issue #250, review N2): an
    // unreadable NAMED checkpoint must be REPORTED as a sync failure, not
    // thrown out of `runCli` as a raw stack. Before #250 the checkpoint was
    // read inside `SyncUseCase.execute` — which catches its own errors and
    // returns `Sync failed: …` — so that contract is restored here.
    const ctx = await resolveCommandContext(stateRepo, issueValue);
    const syncUseCase = new SyncUseCase(
      commandExecutor,
      githubGateway,
      ctx.repo,
      worktreeManager
    );
    const res = await syncUseCase.execute({
      workspaceDir: process.cwd(),
      dryRun: options.dryRun,
      // Issue #514: the long fetch/pull/scan steps report progress so the
      // command never looks hung.
      onProgress: (message) => console.log(message)
    });
    if (res.success) {
      // The dry-run message already carries `[dry-run] `; a `✓` here would
      // claim the fetch happened (#248).
      console.log(`${res.dryRun ? '' : '✓ '}${res.message}\n`);
      // Issue #240/Defect 3: every decision is auditable. A PR that was NOT
      // closed says why, instead of the run silently doing less than the
      // operator expects.
      for (const log of res.logs ?? []) {
        console.log(`  · ${log}`);
      }
      for (const warning of res.warnings ?? []) {
        console.error(`⚠ ${warning}`);
      }
      return EXIT_CODE_SUCCESS;
    } else {
      console.error(`✗ ${res.message}\n`);
      // An incomplete run must still show WHICH issues were skipped or
      // closed: the operator cannot audit the run otherwise (#328).
      for (const log of res.logs ?? []) {
        console.log(`  · ${log}`);
      }
      for (const warning of res.warnings ?? []) {
        console.error(`⚠ ${warning}`);
      }
      return EXIT_CODE_FAILURE;
    }
  } catch (err: unknown) {
    console.error(`✗ Sync failed: ${err instanceof Error ? err.message : String(err)}\n`);
    return EXIT_CODE_FAILURE;
  }
}
