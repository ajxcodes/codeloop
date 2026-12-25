import { COMMAND_INIT, COMMAND_RESUME, COMMAND_HALT, COMMAND_GATE_REPORT, COMMAND_DEVIATION, COMMAND_REVIEW, COMMAND_SYNC, COMMAND_VERIFY, COMMAND_REBUILD_STATE, COMMAND_USAGE, COMMAND_INGEST, COMMAND_INTERVIEW, COMMAND_LEASE, COMMAND_AWAIT_CI, COMMAND_MIGRATE_ISSUE, COMMAND_OPENCODE, COMMAND_PHASE, COMMAND_MCP, COMMAND_ETHER, COMMAND_SWARM, EXIT_CODE_FAILURE } from '../../domain';
import type { CliCommandContext } from './context';
import { runInitCommand, runNextCommand, runResetCommand, runResumeCommand, runHaltCommand, runAbortCommand, runTransitionCommand, runDefaultCommand } from './commands/lifecycle';
import { runBranchInfoCommand, runStatusCommand, runConfigCommand, runModelsCommand } from './commands/inspection';
import { runWorktreeCommand } from './commands/worktree';
import { runCritiqueCommand, runTriageCommand } from './commands/triage';
import { runGateReportCommand, runDeviationCommand } from './commands/evidence';
import { runVerifyCommand, runRebuildStateCommand } from './commands/ledger';
import { runUsageCommand } from './commands/usage';
import { runIngestCommand } from './commands/ingest';
import { runInterviewCommand } from './commands/interview';
import { runReviewCommand } from './commands/review';
import { runPromptCommand, runReleaseCommand, runCommitCommand } from './commands/delivery';
import { runPlanCommand, runImplementCommand } from './commands/planning';
import { runSyncCommand } from './commands/sync';
import { runMigrateIssueCommand } from './commands/migration';
import { runYoloCommand } from './commands/yolo';
import { runOpencodeCommand } from './commands/opencode';
import { runPhaseCommand } from './commands/phase';
import { runSwarmCommand } from './commands/swarm';
import { runLeaseCommand } from './commands/lease';
import { runAwaitCiCommand } from './commands/await-ci';
import { runMcpCommand } from './commands/mcp';
import { runEtherCommand } from './commands/ether';

/**
 * The thin dispatcher: one branch per top-level subcommand (issue #547).
 *
 * Every arm used to hold its handler inline; each now delegates to the
 * extracted handler in `commands/` (behaviour identical — every arm already
 * returned). The quoted case labels stay here so the CLI contract tests see
 * the same vocabulary.
 */
export async function dispatch(ctx: CliCommandContext): Promise<number> {
  const { effectiveCommand } = ctx;

  switch (effectiveCommand) {
    case COMMAND_INIT: {
      return await runInitCommand(ctx);
    }

    case 'next': {
      return await runNextCommand(ctx);
    }

    case 'branch-info': {
      return await runBranchInfoCommand(ctx);
    }

    case 'status': {
      return await runStatusCommand(ctx);
    }

    case 'config': {
      return await runConfigCommand(ctx);
    }

    case 'models': {
      return await runModelsCommand(ctx);
    }

    case 'reset': {
      return await runResetCommand(ctx);
    }

    case COMMAND_RESUME: {
      return await runResumeCommand(ctx);
    }

    case COMMAND_HALT: {
      return await runHaltCommand(ctx);
    }

    case 'abort': {
      return await runAbortCommand(ctx);
    }

    case 'transition': {
      return await runTransitionCommand(ctx);
    }

    case 'worktree': {
      return await runWorktreeCommand(ctx);
    }

    case 'critique': {
      return await runCritiqueCommand(ctx);
    }

    case COMMAND_ETHER: {
      return await runEtherCommand(ctx);
    }

    case 'triage': {
      return await runTriageCommand(ctx);
    }

    case COMMAND_GATE_REPORT: {
      return await runGateReportCommand(ctx);
    }

    case COMMAND_DEVIATION: {
      return await runDeviationCommand(ctx);
    }

    case COMMAND_REVIEW: {
      return await runReviewCommand(ctx);
    }

    case 'prompt': {
      return await runPromptCommand(ctx);
    }

    case 'release': {
      return await runReleaseCommand(ctx);
    }

    case 'plan': {
      return await runPlanCommand(ctx);
    }

    case 'implement': {
      return await runImplementCommand(ctx);
    }

    case 'commit': {
      return await runCommitCommand(ctx);
    }

    case COMMAND_SYNC: {
      return await runSyncCommand(ctx);
    }

    case COMMAND_VERIFY: {
      return await runVerifyCommand(ctx);
    }

    case COMMAND_REBUILD_STATE: {
      return await runRebuildStateCommand(ctx);
    }

    case COMMAND_USAGE: {
      return await runUsageCommand(ctx);
    }

    case COMMAND_INGEST: {
      return await runIngestCommand(ctx);
    }

    case COMMAND_INTERVIEW: {
      return await runInterviewCommand(ctx);
    }

    case COMMAND_LEASE: {
      return await runLeaseCommand(ctx);
    }

    case COMMAND_AWAIT_CI: {
      return await runAwaitCiCommand(ctx);
    }

    case COMMAND_MIGRATE_ISSUE: {
      return await runMigrateIssueCommand(ctx);
    }

    case 'yolo': {
      return await runYoloCommand(ctx);
    }

    case 'gate':
    case 'gates':
      console.error('error: `gate`/`gates` subcommands have been removed. Use `codeloop next` to invoke the gate subagent.');
      return EXIT_CODE_FAILURE;

    case COMMAND_OPENCODE: {
      return await runOpencodeCommand(ctx);
    }

    case COMMAND_PHASE: {
      return await runPhaseCommand(ctx);
    }

    case COMMAND_SWARM: {
      return await runSwarmCommand(ctx);
    }

    case COMMAND_MCP: {
      return await runMcpCommand(ctx);
    }

    default: {
      return await runDefaultCommand(ctx);
    }

  }
}
