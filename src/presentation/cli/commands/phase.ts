/**
 * codeloop - `codeloop phase` command family (issue #593)
 *
 * Thin presentation adapter: wires ports/adapters and renders human or JSON
 * output. Mechanical orchestration lives in the application use cases; the
 * per-issue lifecycle is delegated through the shared next-action factory.
 */

import {
  PhaseOrchestrationError,
  STATE_MUTATING_COMMANDS,
  ValidationError,
  MilestoneReleaseError,
  SecretRedactor,
  PhaseDefinition
} from '../../../domain';
import {
  InitPhaseUseCase,
  PhasePromptUseCase,
  PhaseStatusUseCase,
  PhaseNextUseCase,
  PhaseMergeUseCase,
  PhaseSyncUseCase,
  PhaseReleaseUseCase,
  PhaseMergeReleaseUseCase,
  PhaseVerifyReleaseUseCase,
  PhasePostReleaseUseCase,
  PhaseRecordCheckUseCase,
  PhaseResetUseCase,
  PhaseResumeUseCase,
  loadDefinitionOrThrow,
  SyncUseCase,
  type PhaseMechanicalResult,
  type PhaseNextResult,
  type PhaseStatusResult,
  type PhaseInitResult,
  type PhasePromptResult
} from '../../../application';
import {
  FilePhaseDefinitionRepository,
  FilePhaseCheckpointRepository,
  GitPhaseGateway,
  writePhasePromptOutput
} from '../../../infrastructure';
import type { CliCommandContext } from '../context';
import type { PhaseIssueDirectiveReader } from '../../../application';
import { createPhaseIssueDirectiveReader } from '../next-action-factory';
import { executeSwarmAndRender } from './swarm';
import type { SwarmExecutionMode as PhaseRunMode } from '../../../domain';

const PHASE_USAGE = [
  'Usage: codeloop phase <subcommand> [args] [--dry-run] [--json]',
  '',
  'Subcommands:',
  '  init <definition>                  Validate definition/live context and create the collector + phase checkpoint',
  '  status <phaseId> [--json]          Read-only phase status (step, issues, PR/checks, release, smoke, stop)',
  '  next <phaseId> [--json] [--dry-run] Next actionable phase directive (resumable, idempotent)',
  '  prompt <definition> [--out <path>] Render the deterministic orchestrator prompt',
  '  run <phaseId> [--mode serial|swarm|hybrid] Execute ordered issues through the swarm coordinator (default mode from config)',
  '  sync <phaseId>                     Fast-forward collector, run codeloop sync, verify closure, update umbrella',
  '  merge <phaseId>                    Merge the active issue PR with the configured method',
  '  release <phaseId>                  Prepare the milestone release PR with the expected SemVer label',
  '  merge-release <phaseId>            Merge the release PR with the configured method',
  '  verify-release <phaseId>           Verify target version, tag policy and configured verification command',
  '  post-release <phaseId>             Run pending configured post-release command checks',
  '  record-check <phaseId> <checkId> <passed|failed|skipped|blocked> [--reason <text>]',
  '  reset <phaseId>                    Delete only this phase checkpoint (explicit recovery)',
  '  resume <phaseId>                   Clear a persisted phase stop'
].join('\n');

function workspaceDirOf(cliContext: CliCommandContext): string {
  return cliContext.lifecycleWorkspaceDir;
}

function printWouldWrite(wouldWrite: readonly string[]): void {
  for (const line of wouldWrite) {
    console.log(`[dry-run] Would write: ${line}`);
  }
}

function renderMechanical(result: PhaseMechanicalResult): void {
  if (result.dryRun) console.log(`[dry-run] ${result.message}`);
  else console.log(`✓ ${result.message}`);
  if (result.awaitingTag && result.retryAfterSeconds !== undefined) {
    console.log(`  Awaiting tag; retry in ${result.retryAfterSeconds}s.`);
  }
  printWouldWrite(result.wouldWrite);
}

function renderInit(result: PhaseInitResult): void {
  const prefix = result.dryRun ? '[dry-run] ' : '';
  const milestone = result.context.milestone;
  const lines: string[] = [
    `${prefix}Phase '${result.definition.id}' initialized (${result.definition.title})`,
    `  Definition: ${result.definitionPath}`,
    `  Collector: ${result.definition.collectorBranch} (base: ${result.definition.baseBranch})`,
    `  Milestone: ${milestone.title}${milestone.number ? ` (#${milestone.number})` : ''}`,
    `  Umbrella issue: #${result.definition.umbrellaIssue}`,
    `  Ordered issues: ${result.definition.issues.map((i) => `#${i.number}(${i.mode})`).join(', ')}`,
    `  Checkpoint: ${result.checkpointPath}`
  ];
  if (result.gitAction) lines.push(`  Collector branch action: ${result.gitAction}`);
  if (result.created) lines.push(`  ${prefix}Created phase checkpoint.`);
  else lines.push('  Existing phase checkpoint kept unchanged (idempotent init).');
  for (const line of result.wouldWrite) {
    lines.push(`[dry-run] Would write: ${line}`);
  }
  console.log(
    SecretRedactor.redact(lines.join('\n'), {
      extraPatterns: result.definition.reporting.redactPatterns
    })
  );
}

function renderStatus(result: PhaseStatusResult): void {
  console.log(`Phase ${result.phaseId}: ${result.title}`);
  console.log(`  Step: ${result.step} (issue index ${result.currentIssueIndex})`);
  console.log(`  Collector: ${result.collectorBranch} -> base: ${result.baseBranch}`);
  console.log(`  Milestone: ${result.milestone.title ?? ''}${result.milestone.number ? ` (#${result.milestone.number})` : ''}`);
  console.log(`  Umbrella: #${result.umbrellaIssue}`);
  for (const issue of result.issues) {
    console.log(
      `  Issue #${issue.issue}: ${issue.status}${issue.prNumber ? ` PR #${issue.prNumber}` : ''}${issue.mergeCommit ? ` merge ${issue.mergeCommit}` : ''} checks=${issue.checksResult ?? 'none'} triage=${issue.triageRounds} review=${issue.reviewRounds}`
    );
  }
  console.log(`  Release: ${result.release.status} label=${result.release.label ?? 'none'} target=${result.release.targetVersion ?? 'none'} tag=${result.release.tagName ?? 'none'} verified=${result.release.verifiedVersion ?? 'none'}`);
  console.log(`  Post-release: ${result.postRelease.status} (${result.postRelease.checks.map((c) => `${c.id}=${c.status}`).join(', ') || 'none'})`);
  if (result.stop) {
    console.log(`  Stop: ${result.stop.code} — ${result.stop.reason}${result.stop.humanGate ? ' (human gate)' : ''}`);
  } else {
    console.log('  Stop: none');
  }
  console.log(`  Next: ${result.nextAction.actionType} — ${result.nextAction.title}${result.nextAction.nextCommand ? ` (${result.nextAction.nextCommand})` : ''}`);
}

function renderNext(result: PhaseNextResult): void {
  const prefix = result.dryRun ? '[dry-run] ' : '';
  console.log(`${prefix}Phase ${result.phaseId} — step ${result.step} — ${result.actionType}`);
  console.log(`  ${result.title}`);
  console.log(`  ${result.description}`);
  console.log(`  ${result.humanSummary}`);
  if (result.nextCommand) console.log(`  Next command: ${result.nextCommand}`);
  if (result.retryAfterSeconds !== undefined) console.log(`  Retry after: ${result.retryAfterSeconds}s`);
  if (result.stop) {
    console.log(`  Stop: ${result.stop.code} — ${result.stop.reason}${result.stop.humanGate ? ' (human gate)' : ''}`);
  }
  if (result.branchInfoCommand) console.log(`  Branch check: ${result.branchInfoCommand}`);
  if (result.expectedCollectorBase) console.log(`  Expected collector base: ${result.expectedCollectorBase}`);
  if (result.humanGate) {
    console.log(`  Checklist: ${result.humanGate.checklist.join('; ')}`);
  }
  if (result.issueDirective) {
    console.log(
      `  Issue directive: ${result.issueDirective.actionType} (stage ${result.issueDirective.currentStage} -> ${result.issueDirective.nextStage})`
    );
  }
  printWouldWrite(result.wouldWrite);
}

function renderPrompt(result: PhasePromptResult, outPath: string | null): void {
  if (result.dryRun) {
    if (outPath) {
      const would = result.wouldWrite.length > 0
        ? result.wouldWrite
        : [`write prompt to ${outPath}`];
      for (const line of would) console.log(`[dry-run] Would write: ${line}`);
      return;
    }
    process.stdout.write(result.prompt);
    return;
  }
  if (outPath) {
    const written = writePhasePromptOutput(outPath, result.prompt);
    console.log(`Wrote phase prompt to ${written}`);
    return;
  }
  process.stdout.write(result.prompt);
}

function printError(err: unknown, definition?: PhaseDefinition): void {
  const message = err instanceof Error ? err.message : String(err);
  const safe = definition
    ? SecretRedactor.redact(message, { extraPatterns: definition.reporting.redactPatterns })
    : SecretRedactor.redact(message);
  console.error(safe);
}

export async function runPhaseCommand(cliContext: CliCommandContext): Promise<number> {
  const { options } = cliContext;
  const subcommand = options.phaseSubcommand;
  const args = options.phaseArgs ?? [];
  const workspaceDir = workspaceDirOf(cliContext);
  const dryRun = options.dryRun === true;

  if (subcommand === null || subcommand.length === 0) {
    console.error(PHASE_USAGE);
    return 1;
  }
  const subIndex = (STATE_MUTATING_COMMANDS as readonly (string | null)[]).includes('phase');
  void subIndex;

  const definitionRepository = new FilePhaseDefinitionRepository();
  const checkpointRepository = new FilePhaseCheckpointRepository({ workspaceDir });
  const gitGateway = new GitPhaseGateway(cliContext.commandExecutor);
  const githubGateway = cliContext.githubGateway;
  let issueReader: PhaseIssueDirectiveReader | null = null;
  const getIssueReader = (): PhaseIssueDirectiveReader => {
    if (!issueReader) {
      issueReader = createPhaseIssueDirectiveReader(cliContext, cliContext.stateRepo);
    }
    return issueReader;
  };

  try {
    if (subcommand === 'init') {
        const argument = args[0];
        if (!argument) {
          console.error(`✗ 'phase init' requires a phase definition path or id.\n${PHASE_USAGE}`);
          return 1;
        }
        const result = await new InitPhaseUseCase({
          definitionRepository,
          checkpointRepository,
          gitGateway,
          githubGateway
        }).execute({ argument, workspaceDir, dryRun });
        if (options.json) {
          console.log(JSON.stringify(result, null, 2));
          return 0;
        }
        renderInit(result);
        return 0;
      }
      else if (subcommand === 'status') {
        const phaseId = args[0];
        if (!phaseId) {
          console.error(`✗ 'phase status' requires a phase id.`);
          return 1;
        }
        const result = await new PhaseStatusUseCase({
          definitionRepository,
          checkpointRepository
        }).execute({ phaseId, workspaceDir });
        if (options.json) {
          console.log(JSON.stringify(result, null, 2));
          return 0;
        }
        renderStatus(result);
        return 0;
      }
      else if (subcommand === 'next') {
        const phaseId = args[0];
        if (!phaseId) {
          console.error(`✗ 'phase next' requires a phase id.`);
          return 1;
        }
        const result = await new PhaseNextUseCase({
          definitionRepository,
          checkpointRepository,
          gitGateway,
          githubGateway,
          issueReader: getIssueReader()
        }).execute({ phaseId, workspaceDir, dryRun });
        if (options.json) {
          console.log(JSON.stringify(result, null, 2));
          return 0;
        }
        renderNext(result);
        return 0;
      }
      else if (subcommand === 'prompt') {
        const argument = args[0];
        if (!argument) {
          console.error(`✗ 'phase prompt' requires a phase definition path or id.`);
          return 1;
        }
        const result = await new PhasePromptUseCase({
          definitionRepository,
          checkpointRepository
        }).execute({
          argument,
          workspaceDir,
          dryRun,
          outPath: options.outPath
        });
        renderPrompt(result, options.outPath);
        return 0;
      }
      else if (subcommand === 'run') {
        const phaseId = args[0];
        if (!phaseId) {
          console.error(`✗ 'phase run' requires a phase id.`);
          return 1;
        }
        const { definition } = await loadDefinitionOrThrow(
          definitionRepository,
          phaseId,
          workspaceDir
        );
        return await executeSwarmAndRender(cliContext, {
          milestone:
            definition.milestone.title ?? String(definition.milestone.number ?? ''),
          phaseId: definition.id,
          queueOrder: definition.issues.map((issue) => issue.number),
          collectorBranch: definition.collectorBranch,
          baseBranch: definition.baseBranch,
          ...(options.mode ? { mode: options.mode as PhaseRunMode } : {})
        });
      }
      else if (subcommand === 'merge') {
        const phaseId = args[0];
        if (!phaseId) {
          console.error(`✗ 'phase merge' requires a phase id.`);
          return 1;
        }
        const result = await new PhaseMergeUseCase({
          definitionRepository,
          checkpointRepository,
          githubGateway,
          issueReader: getIssueReader()
        }).execute({ phaseId, workspaceDir, dryRun });
        renderMechanical(result);
        return 0;
      }
      else if (subcommand === 'sync') {
        const phaseId = args[0];
        if (!phaseId) {
          console.error(`✗ 'phase sync' requires a phase id.`);
          return 1;
        }
        const result = await new PhaseSyncUseCase({
          definitionRepository,
          checkpointRepository,
          gitGateway,
          githubGateway,
          syncRunner: new SyncUseCase(
            cliContext.commandExecutor,
            githubGateway,
            cliContext.stateRepo,
            cliContext.worktreeManager
          )
        }).execute({ phaseId, workspaceDir, dryRun });
        renderMechanical(result);
        return 0;
      }
      else if (subcommand === 'release') {
        const phaseId = args[0];
        if (!phaseId) {
          console.error(`✗ 'phase release' requires a phase id.`);
          return 1;
        }
        const result = await new PhaseReleaseUseCase({
          definitionRepository,
          checkpointRepository,
          gitGateway,
          githubGateway,
          commandExecutor: cliContext.commandExecutor,
          worktreeManager: cliContext.worktreeManager,
          configRepo: cliContext.configRepo
        }).execute({ phaseId, workspaceDir, dryRun, configPath: options.configPath });
        renderMechanical(result);
        return 0;
      }
      else if (subcommand === 'merge-release') {
        const phaseId = args[0];
        if (!phaseId) {
          console.error(`✗ 'phase merge-release' requires a phase id.`);
          return 1;
        }
        const result = await new PhaseMergeReleaseUseCase({
          definitionRepository,
          checkpointRepository,
          githubGateway
        }).execute({ phaseId, workspaceDir, dryRun });
        renderMechanical(result);
        return 0;
      }
      else if (subcommand === 'verify-release') {
        const phaseId = args[0];
        if (!phaseId) {
          console.error(`✗ 'phase verify-release' requires a phase id.`);
          return 1;
        }
        const result = await new PhaseVerifyReleaseUseCase({
          definitionRepository,
          checkpointRepository,
          gitGateway,
          commandExecutor: cliContext.commandExecutor,
          githubGateway
        }).execute({ phaseId, workspaceDir, dryRun });
        renderMechanical(result);
        return 0;
      }
      else if (subcommand === 'post-release') {
        const phaseId = args[0];
        if (!phaseId) {
          console.error(`✗ 'phase post-release' requires a phase id.`);
          return 1;
        }
        const result = await new PhasePostReleaseUseCase({
          definitionRepository,
          checkpointRepository,
          gitGateway,
          commandExecutor: cliContext.commandExecutor,
          githubGateway
        }).execute({ phaseId, workspaceDir, dryRun });
        renderMechanical(result);
        return 0;
      }
      else if (subcommand === 'record-check') {
        const [phaseId, checkId, status] = args;
        if (!phaseId || !checkId || !status) {
          console.error(
            `✗ 'phase record-check' requires <phaseId> <checkId> <passed|failed|skipped|blocked>.`
          );
          return 1;
        }
        const result = await new PhaseRecordCheckUseCase({
          definitionRepository,
          checkpointRepository
        }).execute({
          phaseId,
          checkId,
          status,
          reason: options.reason,
          workspaceDir,
          dryRun
        });
        renderMechanical(result);
        return 0;
      }
      else if (subcommand === 'reset') {
        const phaseId = args[0];
        if (!phaseId) {
          console.error(`✗ 'phase reset' requires a phase id.`);
          return 1;
        }
        const result = await new PhaseResetUseCase({
          definitionRepository,
          checkpointRepository
        }).execute({ phaseId, dryRun });
        if (result.dryRun) {
          console.log(`[dry-run] Would delete phase checkpoint ${result.path}`);
          printWouldWrite(result.wouldWrite);
        } else {
          console.log(`✓ Deleted phase checkpoint ${result.path}`);
        }
        return 0;
      }
      else if (subcommand === 'resume') {
        const phaseId = args[0];
        if (!phaseId) {
          console.error(`✗ 'phase resume' requires a phase id.`);
          return 1;
        }
        const result = await new PhaseResumeUseCase({
          definitionRepository,
          checkpointRepository
        }).execute({ phaseId, workspaceDir, dryRun });
        renderMechanical(result);
        return 0;
      }
      else {
        console.error(`✗ Unknown phase subcommand '${subcommand}'.\n${PHASE_USAGE}`);
        return 1;
      }
  } catch (err: unknown) {
    if (
      err instanceof PhaseOrchestrationError ||
      err instanceof ValidationError ||
      err instanceof MilestoneReleaseError
    ) {
      printError(err);
      return 1;
    }
    printError(err);
    return 1;
  }
}
