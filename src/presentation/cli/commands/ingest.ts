import * as fs from 'fs';
import * as path from 'path';
import {
  EXIT_CODE_FAILURE,
  EXIT_CODE_SUCCESS,
  type IngestSourceStatus
} from '../../../domain';
import { ManageIngestUseCase } from '../../../application';
import { resolveCommandContext } from '../scope';
import type { CliCommandContext } from '../context';

export async function runIngestCommand(cliContext: CliCommandContext): Promise<number> {
  const { options, stateRepo, configRepo, planGenerator, issueValue, lifecycleWorkspaceDir } = cliContext;

  try {
    const ctx = await resolveCommandContext(stateRepo, issueValue);
    const useCase = new ManageIngestUseCase(ctx.repo, configRepo, planGenerator);
    const workspaceDir = lifecycleWorkspaceDir;
    const issue = ctx.issue ?? issueValue ?? null;

    if (!options.ingestSourceRequested) {
      if (options.ingestStatusRequested || options.digestFileRequested) {
        console.error(
          "✗ '--ingest-status' and '--digest-file' require '--ingest-source'. Nothing was changed."
        );
        return EXIT_CODE_FAILURE;
      }
      if (options.usageFileRequested) {
        console.error("✗ '--usage-file' requires '--ingest-source'. Nothing was changed.");
        return EXIT_CODE_FAILURE;
      }
      const list = await useCase.list({
        configPath: options.configPath,
        workspaceDir,
        issue
      });
      if (options.json) {
        console.log(
          JSON.stringify(
            {
              dryRun: true,
              issue: list.issue,
              currentStage: list.currentStage,
              sources: list.sources
            },
            null,
            2
          )
        );
        return EXIT_CODE_SUCCESS;
      }
      console.log('\n=== CodeLoop: Ingest Sources ===');
      console.log(`Current Stage : ${list.currentStage ?? '(none)'}`);
      console.log(`Issue         : ${list.issue !== null ? `#${list.issue}` : 'None'}`);
      if (list.sources.length === 0) {
        console.log('Sources       : (none configured)');
      } else {
        console.log('');
        for (const source of list.sources) {
          const detail =
            source.status === 'COMPLETED'
              ? (source.digestPath ?? '-')
              : (source.error ?? '-');
          console.log(`  - ${source.name} (${source.type}) ${source.status} — ${detail}`);
        }
      }
      console.log('');
      return EXIT_CODE_SUCCESS;
    }

    if (!options.ingestStatusRequested || options.ingestStatus === null || options.ingestStatus.trim().length === 0) {
      console.error("✗ 'ingest' with '--ingest-source' requires '--ingest-status <COMPLETED|FAILED|SKIPPED>'. Nothing was changed.");
      return EXIT_CODE_FAILURE;
    }

    const status = options.ingestStatus.trim() as IngestSourceStatus;
    if (options.digestFileRequested && status !== 'COMPLETED') {
      console.error("✗ '--digest-file' is only valid with '--ingest-status COMPLETED'. Nothing was changed.");
      return EXIT_CODE_FAILURE;
    }

    let digestText: string | null = null;
    if (options.digestFile !== null) {
      try {
        digestText =
          options.digestFile === '-'
            ? fs.readFileSync(0, 'utf8')
            : fs.readFileSync(path.resolve(options.digestFile), 'utf8');
      } catch (err: unknown) {
        console.error(
          `✗ Could not read ingest digest file: ${err instanceof Error ? err.message : String(err)}`
        );
        return EXIT_CODE_FAILURE;
      }
    }

    let usage: unknown = undefined;
    if (options.usageFileRequested && options.usageFile !== null) {
      try {
        const raw =
          options.usageFile === '-'
            ? fs.readFileSync(0, 'utf8')
            : fs.readFileSync(path.resolve(options.usageFile), 'utf8');
        usage = JSON.parse(raw);
      } catch (err: unknown) {
        console.error(
          `✗ Could not parse token usage payload: ${err instanceof Error ? err.message : String(err)}`
        );
        return EXIT_CODE_FAILURE;
      }
    }

    const result = await useCase.record({
      sourceName: options.ingestSource as string,
      status,
      digestText,
      reason: options.reason,
      usage,
      title: options.title,
      issue,
      dryRun: options.dryRun === true,
      configPath: options.configPath,
      workspaceDir
    });

    if (!result.success) {
      if (options.json) {
        console.log(JSON.stringify(result, null, 2));
      }
      console.error(`✗ Ingest failed: ${result.message}`);
      return EXIT_CODE_FAILURE;
    }

    if (options.json) {
      console.log(
        JSON.stringify(
          {
            dryRun: result.dryRun,
            recorded: result.recorded,
            persisted: result.persisted,
            issue: result.issue,
            source: result.source,
            sources: result.sources,
            digestPath: result.digestPath,
            error: result.error,
            recordedEntries: result.recordedEntries,
            tokenLedger: result.tokenLedger,
            tokenSavings: result.tokenSavings,
            ...(result.wouldWrite ? { wouldWrite: result.wouldWrite } : {}),
            message: result.message
          },
          null,
          2
        )
      );
      return EXIT_CODE_SUCCESS;
    }

    if (result.dryRun) {
      console.log('\n=== CodeLoop: Ingest ===');
      console.log(`[dry-run] ${result.message}`);
      console.log('Nothing was written.');
      if (result.wouldWrite && result.wouldWrite.length > 0) {
        result.wouldWrite.forEach((entry) => console.log(`  would write: ${entry}`));
      }
      console.log('');
      return EXIT_CODE_SUCCESS;
    }

    console.log('\n=== CodeLoop: Ingest ===');
    console.log(`✓ ${result.message}`);
    if (result.digestPath) {
      console.log(`Digest Path   : ${result.digestPath}`);
    }
    if (result.error) {
      console.log(`Error         : ${result.error}`);
    }
    if (result.recordedEntries.length > 0) {
      console.log(
        `Token Usage   : recorded ${result.recordedEntries.length} INGEST entry(ies) (cumulative ${result.tokenSavings.observedTokens} tokens)`
      );
    }
    console.log('');
    return EXIT_CODE_SUCCESS;
  } catch (err: unknown) {
    console.error(`✗ Ingest failed: ${err instanceof Error ? err.message : String(err)}`);
    return EXIT_CODE_FAILURE;
  }
}
