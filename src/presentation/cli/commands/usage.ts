import * as fs from 'fs';
import * as path from 'path';
import {
  CircuitBreakerTrippedError,
  EXIT_CODE_CIRCUIT_BREAKER_PAUSE,
  EXIT_CODE_FAILURE,
  EXIT_CODE_SUCCESS,
  GATE_CIRCUIT_BREAKER
} from '../../../domain';
import { RecordTokenUsageUseCase } from '../../../application';
import { resolveCommandContext } from '../scope';
import { RESUME_COMMAND } from '../parsing';
import type { CliCommandContext } from '../context';

function emitUsageJson(
  result: Awaited<ReturnType<RecordTokenUsageUseCase['execute']>>
): void {
  const payload = {
    dryRun: result.dryRun,
    recorded: result.recorded,
    persisted: result.persisted,
    issue: result.issue,
    recordedEntries: result.dryRun ? result.wouldRecord : result.recordedEntries,
    tokenLedger: result.tokenLedger,
    tokenSavings: result.tokenSavings,
    cumulativeTokens: result.cumulativeTokens,
    ...(result.projectedCumulative !== undefined
      ? { projectedCumulative: result.projectedCumulative }
      : {}),
    tokenBudgetThreshold: result.threshold,
    tripped: result.tripped,
    actionOnTrip: result.actionOnTrip,
    pausedAtGate: result.pausedAtGate,
    warning: result.warning,
    message: result.message
  };
  console.log(JSON.stringify(payload, null, 2));
}

export async function runUsageCommand(cliContext: CliCommandContext): Promise<number> {
  const { options, stateRepo, configRepo, planGenerator, issueValue, lifecycleWorkspaceDir } = cliContext;

  if (!options.usageFileRequested || options.usageFile === null) {
    console.error(`✗ 'usage' requires --usage-file <path|->.`);
    return EXIT_CODE_FAILURE;
  }

  let parsed: unknown;
  try {
    const raw =
      options.usageFile === '-'
        ? fs.readFileSync(0, 'utf8')
        : fs.readFileSync(path.resolve(options.usageFile), 'utf8');
    parsed = JSON.parse(raw);
  } catch (err: unknown) {
    console.error(
      `✗ Could not parse token usage payload: ${err instanceof Error ? err.message : String(err)}`
    );
    return EXIT_CODE_FAILURE;
  }

  try {
    const ctx = await resolveCommandContext(stateRepo, issueValue);
    const useCase = new RecordTokenUsageUseCase(ctx.repo, configRepo, planGenerator);
    const result = await useCase.execute({
      usage: parsed,
      issue: ctx.issue ?? issueValue ?? null,
      dryRun: options.dryRun === true,
      configPath: options.configPath,
      workspaceDir: lifecycleWorkspaceDir
    });

    if (!result.success) {
      if (options.json) {
        emitUsageJson(result);
      }
      console.error(`✗ Usage failed: ${result.message}`);
      return EXIT_CODE_FAILURE;
    }

    if (result.warning) {
      console.error(result.warning);
    }

    if (options.json) {
      emitUsageJson(result);
    } else if (result.dryRun) {
      console.log(`\n=== CodeLoop: Token Usage ===`);
      console.log(`[dry-run] Would record ${result.wouldRecord.length} token usage record(s).`);
      console.log('Nothing was written.');
      console.log(`Projected Tokens: ${result.projectedCumulative ?? result.cumulativeTokens}`);
      const projectedSavings = result.wouldSavings ?? result.tokenSavings;
      console.log(
        `Context-Isolation Savings: ${projectedSavings.contextIsolationSavedTokens} tokens (estimated saved: $${projectedSavings.estimatedSavedUsd.toFixed(6)})`
      );
      console.log('');
    } else {
      console.log(`\n=== CodeLoop: Token Usage ===`);
      console.log(`✓ Recorded ${result.recordedEntries.length} token usage record(s)`);
      console.log(
        `Cumulative Tokens: ${result.cumulativeTokens} (estimated cost: $${result.tokenSavings.estimatedCostUsd.toFixed(6)})`
      );
      console.log(
        `Context-Isolation Savings: ${result.tokenSavings.contextIsolationSavedTokens} tokens (estimated saved: $${result.tokenSavings.estimatedSavedUsd.toFixed(6)})`
      );
      console.log(`Token Budget: ${result.threshold}${result.tripped ? ' — tripped' : ''}`);
      console.log('');
    }

    if (result.tripped && result.pausedAtGate === GATE_CIRCUIT_BREAKER) {
      if (!options.json) {
        console.error(`✗ ${result.message}`);
        console.error(`Resume with \`${RESUME_COMMAND}\` once the blocking condition clears.`);
      }
      return EXIT_CODE_CIRCUIT_BREAKER_PAUSE;
    }

    return EXIT_CODE_SUCCESS;
  } catch (err: unknown) {
    if (err instanceof CircuitBreakerTrippedError) {
      console.error(`✗ Usage failed: ${err.message}`);
      return EXIT_CODE_FAILURE;
    }
    console.error(`✗ Usage failed: ${err instanceof Error ? err.message : String(err)}`);
    return EXIT_CODE_FAILURE;
  }
}
