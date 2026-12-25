import {
  DEFAULT_CB_MAX_CONCURRENT_SUBAGENTS,
  DEFAULT_INGEST_CLI_TIMEOUT_SECONDS,
  DEFAULT_INGEST_MAX_OUTPUT_BYTES,
  INGEST_TERMINAL_STATUSES,
  ROLE_INGESTER,
  STAGE_DISCOVERY,
  STAGE_INGEST,
  SecretRedactor,
  ingestSourceRoleName,
  parseReadOnlyIngestCommand,
  reconcileIngestSourceRecords,
  substituteIngestPrompt,
  summariseIngestSources,
  truncate,
  type IngestCliSourceConfig,
  type IngestSourceConfig,
  type IngestSourceRecord
} from '../../domain';
import type { DirectiveResult, GetNextActionRunner, StageDirectiveContext, SubagentInvocationItem } from './types';
import { saveContext } from './discovery-context';
import { routePayloadFields } from './invocation-route';

const INGEST_ERROR_MAX_CHARS = 500;

function ingestNextStage(sm: StageDirectiveContext['sm']): string {
  for (let index = sm.history.length - 1; index >= 0; index -= 1) {
    const entry = sm.history[index];
    if (entry.stage !== STAGE_INGEST) continue;
    const candidate = entry.metadata?.ingestNextStage;
    if (candidate === 'PLAN' || candidate === STAGE_DISCOVERY || candidate === 'INTERVIEW') {
      return candidate;
    }
  }
  return STAGE_DISCOVERY;
}

function recordsEqual(
  left: readonly IngestSourceRecord[],
  right: readonly IngestSourceRecord[]
): boolean {
  if (left.length !== right.length) return false;
  return JSON.stringify(left) === JSON.stringify(right);
}

function boundedRedactedReason(message: string): string {
  const redacted = SecretRedactor.redact(message);
  return truncate(redacted, { max: INGEST_ERROR_MAX_CHARS });
}

async function recordFailedSource(
  runner: GetNextActionRunner,
  ctx: StageDirectiveContext,
  source: IngestSourceConfig,
  reason: string
): Promise<void> {
  ctx.sm.recordIngestSource({
    name: source.name,
    type: source.type,
    status: 'FAILED',
    digestPath: null,
    error: boundedRedactedReason(reason),
    updatedAt: new Date().toISOString()
  });
  await saveContext(
    runner,
    ctx.sm,
    ctx.writesEnabled,
    `checkpoint: ingest source ${source.name} FAILED`,
    ctx.wouldWrite
  );
}

function resolveDigestPreview(
  runner: GetNextActionRunner,
  ctx: StageDirectiveContext,
  source: IngestSourceConfig
): string | undefined {
  if (!runner.planGenerator || typeof runner.planGenerator.resolveIngestDigestPath !== 'function') {
    return undefined;
  }
  try {
    const resolved = runner.planGenerator.resolveIngestDigestPath({
      projectRoot: ctx.cwd,
      issue: ctx.sm.issue ?? ctx.activeIssue,
      planPath: ctx.sm.planPath,
      planDir: ctx.sm.planDir,
      sourceName: source.name
    });
    return resolved?.path;
  } catch {
    return undefined;
  }
}

export async function buildIngestDirective(
  runner: GetNextActionRunner,
  ctx: StageDirectiveContext
): Promise<DirectiveResult> {
  const { sm, config, cwd, activeIssue, baseBranch, taskBranch, worktreePath } = ctx;
  const sources = config.ingest?.sources ?? [];
  const nextStage = ingestNextStage(sm);

  const reconciled = reconcileIngestSourceRecords(sources, sm.ingestSources);
  if (!recordsEqual(sm.ingestSources, reconciled)) {
    sm.setIngestSources(reconciled);
    await saveContext(
      runner,
      sm,
      ctx.writesEnabled,
      'checkpoint: ingestSources (reconciled)',
      ctx.wouldWrite
    );
  }

  const records = sm.ingestSources;
  const terminal = records.filter((record) =>
    (INGEST_TERMINAL_STATUSES as readonly string[]).includes(record.status)
  );
  const allTerminal = records.length > 0 && terminal.length === records.length;

  if (sources.length === 0 || allTerminal) {
    const summary = summariseIngestSources(records);
    const advanceCommand =
      activeIssue !== null && activeIssue !== undefined
        ? `codeloop transition ${nextStage} --issue ${activeIssue}`
        : `codeloop transition ${nextStage}`;
    const summaryText = summary.length > 0 ? ` Sources: ${summary}.` : '';
    return {
      currentStage: STAGE_INGEST,
      nextStage,
      actionType: 'advance',
      title: `Ingest Complete — Advance to ${nextStage}`,
      description: `All configured ingest sources are terminal.${summaryText} Advance with \`${advanceCommand}\`.`,
      baseBranch,
      taskBranch,
      worktreePath,
      humanSummary: `All configured ingest sources are terminal.${summaryText} Advance with \`${advanceCommand}\`.`
    };
  }

  const retryable = records.filter(
    (record) => !(INGEST_TERMINAL_STATUSES as readonly string[]).includes(record.status)
  );
  const maxConcurrent = Math.max(
    1,
    config.circuitBreakers?.maxConcurrentSubagents ?? DEFAULT_CB_MAX_CONCURRENT_SUBAGENTS
  );
  const batch = retryable.slice(0, maxConcurrent);
  const remainingCount = retryable.length - batch.length;
  const sourceByName = new Map<string, IngestSourceConfig>();
  for (const source of sources) {
    sourceByName.set(source.name, source);
  }

  const failedNames: string[] = [];
  const results = await Promise.all(
    batch.map(async (record): Promise<SubagentInvocationItem | null> => {
      const source = sourceByName.get(record.name);
      if (!source) return null;
      const descriptor = runner.resolveSubagentUseCase.execute({
        role: ingestSourceRoleName(source),
        customConfig: config,
        workspaceDir: cwd
      });
      const instruction = substituteIngestPrompt(source.prompt, {
        issue: sm.issue ?? activeIssue,
        title: undefined
      });
      const digestPathPreview = resolveDigestPreview(runner, ctx, source);

      if (source.type === 'mcp') {
        const prompt = runner.resolveSubagentUseCase.buildIngestTaskPrompt({
          sourceName: source.name,
          sourceType: 'mcp',
          instruction,
          server: source.server,
          resources: source.resources,
          issueNumber: sm.issue ?? activeIssue,
          repo: null,
          title: null,
          digestPathPreview
        });
        return {
          TypeName: 'self',
          Role: ingestSourceRoleName(source),
          Model: descriptor.model,
          Workspace: 'inherit',
          Prompt: prompt,
          ...routePayloadFields(descriptor)
        };
      }

      const cliSource = source as IngestCliSourceConfig;
      if (!runner.commandExecutor) {
        failedNames.push(source.name);
        await recordFailedSource(runner, ctx, source, 'no command executor available');
        return null;
      }
      const parsed = parseReadOnlyIngestCommand(cliSource.command);
      if (!parsed.ok) {
        failedNames.push(source.name);
        await recordFailedSource(runner, ctx, source, parsed.reason);
        return null;
      }

      let stdout: string;
      try {
        const result = await runner.commandExecutor.execute(parsed.argv[0], {
          args: [...parsed.argv.slice(1)],
          cwd,
          timeoutMs: (cliSource.timeoutSeconds ?? DEFAULT_INGEST_CLI_TIMEOUT_SECONDS) * 1000
        });
        if (result.timedOut) {
          failedNames.push(source.name);
          await recordFailedSource(runner, ctx, source, 'timed out');
          return null;
        }
        if (result.exitCode !== 0) {
          failedNames.push(source.name);
          const stderr = result.stderr && result.stderr.trim().length > 0 ? `: ${result.stderr.trim()}` : '';
          await recordFailedSource(
            runner,
            ctx,
            source,
            `command exited with code ${result.exitCode}${stderr}`
          );
          return null;
        }
        if (!result.stdout || result.stdout.length === 0) {
          failedNames.push(source.name);
          await recordFailedSource(runner, ctx, source, 'empty output');
          return null;
        }
        stdout = result.stdout;
      } catch (err: unknown) {
        failedNames.push(source.name);
        const message = err instanceof Error ? err.message : String(err);
        await recordFailedSource(runner, ctx, source, message);
        return null;
      }

      const maxOutput = cliSource.maxOutputBytes ?? DEFAULT_INGEST_MAX_OUTPUT_BYTES;
      const bounded = stdout.length > maxOutput ? stdout.slice(0, maxOutput) : stdout;
      const redacted = SecretRedactor.redact(bounded);
      const prompt = runner.resolveSubagentUseCase.buildIngestTaskPrompt({
        sourceName: source.name,
        sourceType: 'cli',
        instruction,
        output: redacted,
        issueNumber: sm.issue ?? activeIssue,
        repo: null,
        title: null,
        digestPathPreview
      });
      return {
        TypeName: 'self',
        Role: ingestSourceRoleName(source),
        Model: descriptor.model,
        Workspace: 'inherit',
        Prompt: prompt,
        ...routePayloadFields(descriptor)
      };
    })
  );

  const emitted = results.filter((item): item is SubagentInvocationItem => item !== null);

  if (emitted.length === 0) {
    const failed = failedNames.length > 0 ? failedNames.join(', ') : batch.map((r) => r.name).join(', ');
    const skipHint = `codeloop ingest --ingest-source ${failedNames[0] ?? '<name>'} --ingest-status SKIPPED --reason "<why>"`;
    return {
      currentStage: STAGE_INGEST,
      nextStage,
      actionType: 'human_gate',
      title: 'Ingest Sources Failed',
      description: `Ingest operator dispatch failed for source(s): ${failed}. Retry with \`codeloop next\` or skip with \`${skipHint}\`.`,
      humanSummary: `Ingest sources failed (${failed}). Retry with \`codeloop next\` or skip a source with \`${skipHint}\`.`,
      baseBranch,
      taskBranch,
      worktreePath
    };
  }

  const batchNames = batch.map((record) => record.name).join(', ');
  const remainingText =
    remainingCount > 0 ? ` ${remainingCount} more source(s) will dispatch on later \`codeloop next\` calls.` : '';
  const failedText =
    failedNames.length > 0 ? ` Failed CLI source(s): ${failedNames.join(', ')}.` : '';
  const description = `Invoke isolated ingest operators for: ${batchNames}.${remainingText}${failedText}`;
  return {
    currentStage: STAGE_INGEST,
    nextStage,
    actionType: 'subagent',
    role: ROLE_INGESTER,
    title: 'Invoke Ingest Operators',
    description,
    baseBranch,
    taskBranch,
    worktreePath,
    invocationPayload: { Subagents: emitted },
    humanSummary: `Invoke ${emitted.length} isolated ingest operator(s) for: ${batchNames}.${remainingText}${failedText}`
  };
}
