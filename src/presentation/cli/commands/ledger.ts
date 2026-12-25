import * as fs from 'fs';
import * as path from 'path';
import { DEFAULT_SWARM_EVENTS_FILE, EXIT_CODE_FAILURE, EXIT_CODE_SUCCESS } from '../../../domain';
import { FileEventLedger } from '../../../infrastructure';
import type { CliCommandContext } from '../context';

/**
 * `codeloop verify [--issue <id>]` (issue #595): re-walk the hash chain and
 * exit non-zero naming the first bad `seq`. Never resolves a command context
 * or parses a checkpoint snapshot — a tampered ledger must be reported by
 * verify itself.
 */
export async function runVerifyCommand(cliContext: CliCommandContext): Promise<number> {
  const { stateRepo, issueValue } = cliContext;
  try {
    let ledgerPaths: string[];
    if (issueValue !== undefined) {
      const scoped = stateRepo.forIssue
        ? stateRepo.forIssue(issueValue)
        : stateRepo;
      ledgerPaths = [
        scoped.getLedgerFilePath
          ? scoped.getLedgerFilePath()
          : new FileEventLedger({ stateFilePath: scoped.getStateFilePath() }).getLedgerPath()
      ];
    } else {
      ledgerPaths = stateRepo.listLedgerFiles ? stateRepo.listLedgerFiles() : [];
    }

    // Issue #612: include the configured swarm event ledger whenever it exists.
    const configuredEventsFile =
      cliContext.config?.phase?.execution?.eventsFile ?? DEFAULT_SWARM_EVENTS_FILE;
    const swarmEventsPath = path.resolve(
      cliContext.lifecycleWorkspaceDir,
      configuredEventsFile
    );
    if (fs.existsSync(swarmEventsPath)) {
      ledgerPaths = [...ledgerPaths, swarmEventsPath];
    }
    ledgerPaths = [...new Set(ledgerPaths)];

    if (ledgerPaths.length === 0) {
      console.log('No event ledgers found.');
      return EXIT_CODE_SUCCESS;
    }

    let failed = false;
    let reported = 0;
    for (const ledgerPath of ledgerPaths) {
      const ledger = new FileEventLedger({ ledgerPath });
      if (!ledger.exists()) {
        continue;
      }
      reported += 1;
      const result = ledger.verify();
      if (result.ok) {
        console.log(`✓ Ledger ${ledgerPath}: ${result.eventCount} event(s) valid`);
      } else {
        failed = true;
        console.error(
          `✗ ${result.error?.message ?? `Ledger chain invalid at seq ${result.seq ?? 1}`}`
        );
      }
    }
    if (reported === 0) {
      console.log('No event ledgers found.');
    }
    return failed ? EXIT_CODE_FAILURE : EXIT_CODE_SUCCESS;
  } catch (err: unknown) {
    console.error(`✗ Verify failed: ${err instanceof Error ? err.message : String(err)}`);
    return EXIT_CODE_FAILURE;
  }
}

/**
 * `codeloop rebuild-state [--issue <id>] [--dry-run]` (issue #595): rebuild
 * the checkpoint cache from the authoritative ledger, printing the derived
 * stage and pausedAtGate.
 */
export async function runRebuildStateCommand(cliContext: CliCommandContext): Promise<number> {
  const { stateRepo, issueValue, options } = cliContext;
  try {
    const repo = issueValue !== undefined && stateRepo.forIssue
      ? stateRepo.forIssue(issueValue)
      : stateRepo;
    const ledgerPath = repo.getLedgerFilePath
      ? repo.getLedgerFilePath()
      : new FileEventLedger({ stateFilePath: repo.getStateFilePath() }).getLedgerPath();
    const ledger = new FileEventLedger({ ledgerPath });

    if (!ledger.exists()) {
      console.error(`✗ No event ledger found at ${ledgerPath}. Nothing was rebuilt.`);
      return EXIT_CODE_FAILURE;
    }

    if (options.dryRun) {
      const verification = ledger.verify();
      if (!verification.ok) {
        console.error(
          `✗ ${verification.error?.message ?? `Ledger chain invalid at seq ${verification.seq ?? 1}`}`
        );
        return EXIT_CODE_FAILURE;
      }
      const snapshot = ledger.deriveSnapshot();
      console.log(`[dry-run] Would rebuild ${repo.getStateFilePath()} from ${ledgerPath}.`);
      console.log(`[dry-run] Stage: ${snapshot?.currentStage ?? '(none)'}`);
      console.log(`[dry-run] Paused At Gate: ${snapshot?.pausedAtGate ?? '(none)'}`);
      console.log('[dry-run] Nothing was written.');
      return EXIT_CODE_SUCCESS;
    }

    const snapshot = repo.rebuildStateFromLedger
      ? repo.rebuildStateFromLedger()
      : (() => {
          const verification = ledger.verify();
          if (!verification.ok) {
            throw new Error(
              verification.error?.message ??
                `Ledger chain invalid at seq ${verification.seq ?? 1}`
            );
          }
          return ledger.deriveSnapshot();
        })();

    if (snapshot === null) {
      console.log(
        `✓ Rebuilt ${repo.getStateFilePath()} from ledger: no active state (ledger ends with RESET).`
      );
      return EXIT_CODE_SUCCESS;
    }
    console.log(`✓ Rebuilt ${repo.getStateFilePath()} from ledger.`);
    console.log(`  Stage         : ${snapshot.currentStage}`);
    console.log(`  Paused At Gate: ${snapshot.pausedAtGate ?? '(none)'}`);
    return EXIT_CODE_SUCCESS;
  } catch (err: unknown) {
    console.error(`✗ Rebuild state failed: ${err instanceof Error ? err.message : String(err)}`);
    return EXIT_CODE_FAILURE;
  }
}
