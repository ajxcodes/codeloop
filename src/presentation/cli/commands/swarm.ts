/**
 * codeloop - `codeloop swarm <milestone>` command (issue #612)
 *
 * Thin presentation adapter: wires the coordinator with real infrastructure
 * adapters and renders one JSON document or concise human output.
 */

import {
  EXIT_CODE_FAILURE,
  EXIT_CODE_SUCCESS,
  SecretRedactor,
  SwarmOrchestrationError,
  ValidationError
} from '../../../domain';
import {
  SwarmCoordinatorUseCase,
  type SwarmRunParams,
  type SwarmRunResult
} from '../../../application';
import { FileSwarmArtifactsFactory } from '../../../infrastructure';
import type { CliCommandContext } from '../context';
import { createSwarmWorkerLauncher } from '../swarm-worker';

export const SWARM_USAGE = [
  'Usage: codeloop swarm <milestone> [--mode serial|swarm|hybrid] [--dry-run] [--json]',
  '',
  'Options:',
  '  --mode <mode>   serial | swarm | hybrid (default: swarm for the swarm command)',
  '  --dry-run       Compute the schedule and wouldWrite list without writing or launching',
  '  --json          Emit one ANSI-free JSON document',
  '  --config <path> Custom configuration file',
  '  --workspace <dir> Target repository root'
].join('\n');

function printSwarmError(err: unknown): void {
  const message = err instanceof Error ? err.message : String(err);
  console.error(SecretRedactor.redact(message));
}

export function renderSwarmResult(result: SwarmRunResult): void {
  const prefix = result.dryRun ? '[dry-run] ' : '';
  const lines: string[] = [
    `${prefix}Swarm run ${result.runKey} — milestone '${result.milestone.title}' (${result.milestone.number ?? 'n/a'})`,
    `  Mode: ${result.mode} — effective capacity: ${result.capacity}`,
    `  Queue: ${result.queueOrder.map((n) => `#${n}`).join(', ') || '(none)'}`
  ];
  for (const entry of result.dispatched) {
    lines.push(
      `  ${prefix}Dispatched #${entry.issue} (attempt ${entry.attempt}, lease ${entry.leaseId})`,
      `    Worktree: ${entry.worktreePath ?? '(none)'}`,
      `    Task checkpoint: ${entry.taskCheckpointPath}`,
      `    Worker checkpoint: ${entry.workerCheckpointPath}`
    );
  }
  lines.push(
    `  Active: ${result.active.map((n) => `#${n}`).join(', ') || '(none)'}`,
    `  Completed: ${result.completed.map((n) => `#${n}`).join(', ') || '(none)'}`,
    `  Blocked: ${result.blocked.map((b) => `#${b.issue}(${b.reasons.join('+')})`).join(', ') || '(none)'}`,
    `  Budget: ${result.budget.spentTokens}/${result.budget.tokenBudget} token(s)${result.budget.exceeded ? ' — EXCEEDED' : ''}`,
    `  Events file: ${result.eventsFile}`
  );
  if (result.stop) {
    lines.push(
      `  Stop: ${result.stop.code} — ${result.stop.reason}${result.stop.humanGate ? ' (human gate)' : ''}`
    );
  }
  if (result.dryRun && result.wouldDispatch.length > 0) {
    lines.push(`  Would dispatch: ${result.wouldDispatch.map((n) => `#${n}`).join(', ')}`);
  }
  for (const line of result.wouldWrite) {
    lines.push(`[dry-run] Would write: ${line}`);
  }
  console.log(SecretRedactor.redact(lines.join('\n')));
}

export async function executeSwarmAndRender(
  cliContext: CliCommandContext,
  params: Omit<SwarmRunParams, 'workspaceDir' | 'configPath' | 'dryRun'>
): Promise<number> {
  try {
    const useCase = new SwarmCoordinatorUseCase({
      configRepo: cliContext.configRepo,
      githubGateway: cliContext.githubGateway,
      stateRepo: cliContext.stateRepo,
      workerLauncher: createSwarmWorkerLauncher(cliContext),
      artifactsFactory: new FileSwarmArtifactsFactory()
    });
    const result = await useCase.execute({
      ...params,
      workspaceDir: cliContext.lifecycleWorkspaceDir,
      configPath: cliContext.options.configPath,
      dryRun: cliContext.options.dryRun === true
    });
    if (cliContext.options.json) {
      console.log(JSON.stringify(result, null, 2));
      return EXIT_CODE_SUCCESS;
    }
    renderSwarmResult(result);
    return EXIT_CODE_SUCCESS;
  } catch (err: unknown) {
    if (err instanceof SwarmOrchestrationError || err instanceof ValidationError) {
      printSwarmError(err);
      return EXIT_CODE_FAILURE;
    }
    printSwarmError(err);
    return EXIT_CODE_FAILURE;
  }
}

export async function runSwarmCommand(cliContext: CliCommandContext): Promise<number> {
  const milestone = (cliContext.options.swarmMilestone ?? '').trim();
  if (milestone.length === 0) {
    console.error(`✗ 'swarm' requires a milestone title or number.\n${SWARM_USAGE}`);
    return EXIT_CODE_FAILURE;
  }
  return executeSwarmAndRender(cliContext, {
    milestone,
    mode: (cliContext.options.mode as SwarmRunParams['mode']) ?? 'swarm'
  });
}
