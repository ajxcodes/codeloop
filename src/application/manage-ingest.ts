/**
 * codeloop - ManageIngestUseCase (issue #609)
 *
 * Files per-source inbound ingest results into the task checkpoint and plan
 * vault, and optionally appends INGEST token-usage entries to the existing
 * TaskTokenLedger (#604). Validation is complete before the first mutation:
 * every refusal or dry-run writes nothing.
 */

import {
  INGEST_SOURCE_STATUSES,
  ROLE_INGESTER,
  STAGE_INGEST,
  SecretRedactor,
  StageTokenUsage,
  StageTokenUsageSerialized,
  StateMachine,
  TokenSavingsSummary,
  ValidationError,
  reconcileIngestSourceRecords,
  truncate,
  type IngestSourceConfig,
  type IngestSourceRecord,
  type IngestSourceStatus
} from '../domain';
import type { ConfigRepository, PlanGeneratorPort, StateRepository } from '../ports';

const INGEST_REASON_MAX_CHARS = 500;

export interface ManageIngestListParams {
  readonly configPath?: string | null;
  readonly workspaceDir?: string;
  readonly issue?: number | string | null;
}

export interface ManageIngestListResult {
  readonly sources: readonly IngestSourceRecord[];
  readonly currentStage: string | null;
  readonly issue: number | null;
}

export interface ManageIngestRecordParams {
  readonly sourceName: string;
  readonly status: IngestSourceStatus;
  readonly digestText?: string | null;
  readonly reason?: string | null;
  readonly usage?: unknown;
  readonly title?: string | null;
  readonly issue?: number | string | null;
  readonly dryRun?: boolean;
  readonly configPath?: string | null;
  readonly workspaceDir?: string;
}

export interface ManageIngestRecordResult {
  readonly success: boolean;
  readonly dryRun: boolean;
  readonly recorded: boolean;
  readonly persisted: boolean;
  readonly issue: number | null;
  readonly source: IngestSourceRecord | null;
  readonly sources: readonly IngestSourceRecord[];
  readonly digestPath: string | null;
  readonly error: string | null;
  readonly recordedEntries: readonly StageTokenUsageSerialized[];
  readonly tokenLedger: readonly StageTokenUsageSerialized[];
  readonly tokenSavings: TokenSavingsSummary;
  readonly wouldWrite?: readonly string[];
  readonly message: string;
}

export class ManageIngestUseCase {
  private readonly stateRepo: StateRepository;
  private readonly configRepo: ConfigRepository;
  private readonly planGenerator?: PlanGeneratorPort;

  constructor(
    stateRepo: StateRepository,
    configRepo: ConfigRepository,
    planGenerator?: PlanGeneratorPort
  ) {
    this.stateRepo = stateRepo;
    this.configRepo = configRepo;
    this.planGenerator = planGenerator;
  }

  public async list(params: ManageIngestListParams = {}): Promise<ManageIngestListResult> {
    const workspaceDir = params.workspaceDir || process.cwd();
    const config = await this.configRepo.loadConfig({
      customPath: params.configPath,
      cwd: workspaceDir
    });
    const snapshot = await this.stateRepo.load();
    const sm = snapshot ? StateMachine.fromSnapshot(snapshot) : null;
    const configured = config.ingest?.sources ?? [];
    const existing = sm ? sm.ingestSources : [];
    const sources = reconcileIngestSourceRecords(configured, existing);
    const issueCandidate = sm?.issue ?? params.issue;
    const issue =
      issueCandidate !== null &&
      issueCandidate !== undefined &&
      String(issueCandidate).trim().length > 0 &&
      Number.isFinite(Number(issueCandidate))
        ? Number(issueCandidate)
        : null;
    return {
      sources,
      currentStage: sm ? sm.currentStage : null,
      issue
    };
  }

  public async record(params: ManageIngestRecordParams): Promise<ManageIngestRecordResult> {
    const workspaceDir = params.workspaceDir || process.cwd();
    const config = await this.configRepo.loadConfig({
      customPath: params.configPath,
      cwd: workspaceDir
    });
    const snapshot = await this.stateRepo.load();
    const dryRun = params.dryRun === true;
    const baseFailure = (message: string, smForIssue?: StateMachine): ManageIngestRecordResult => ({
      success: false,
      dryRun,
      recorded: false,
      persisted: false,
      issue: smForIssue?.issue ?? null,
      source: null,
      sources: smForIssue ? smForIssue.ingestSources : [],
      digestPath: null,
      error: null,
      recordedEntries: [],
      tokenLedger: [],
      tokenSavings: new StateMachine().tokenSavings,
      message
    });

    if (snapshot === null) {
      return baseFailure(
        `No pipeline checkpoint exists at ${this.stateRepo.getStateFilePath()} — ingest records results on a running pipeline; nothing was written.`
      );
    }

    const sm = StateMachine.fromSnapshot(snapshot);
    if (params.issue !== undefined && params.issue !== null && params.issue !== '') {
      if (sm.issue === null) {
        sm.setIssue(params.issue);
      }
    }

    if (sm.currentStage !== STAGE_INGEST) {
      return baseFailure(
        `Ingest results can only be filed at stage INGEST (current stage: ${sm.currentStage}). Nothing was written.`,
        sm
      );
    }

    const configured: readonly IngestSourceConfig[] = config.ingest?.sources ?? [];
    const source = configured.find((candidate) => candidate.name === params.sourceName);
    if (!source) {
      const known = configured.map((candidate) => candidate.name).join(', ') || '(none)';
      return baseFailure(
        `Unknown ingest source '${params.sourceName}'. Configured sources: ${known}. Nothing was written.`,
        sm
      );
    }

    const status = params.status;
    if (
      typeof status !== 'string' ||
      status === 'PENDING' ||
      !(INGEST_SOURCE_STATUSES as readonly string[]).includes(status)
    ) {
      return baseFailure(
        `Invalid ingest status '${String(status)}'. Expected COMPLETED, FAILED or SKIPPED. Nothing was written.`,
        sm
      );
    }

    const digestText = typeof params.digestText === 'string' ? params.digestText : '';
    const reasonText = typeof params.reason === 'string' ? params.reason.trim() : '';
    if (status === 'COMPLETED' && digestText.trim().length === 0) {
      return baseFailure(
        "Ingest status COMPLETED requires a non-empty digest (--digest-file). Nothing was written.",
        sm
      );
    }
    if (status === 'FAILED' && reasonText.length === 0) {
      return baseFailure(
        "Ingest status FAILED requires a non-empty --reason. Nothing was written.",
        sm
      );
    }

    const now = new Date().toISOString();
    let digestResolution: { readonly planDir: string; readonly path: string; readonly title: string } | null = null;
    if (status === 'COMPLETED') {
      if (
        !this.planGenerator ||
        typeof this.planGenerator.resolveIngestDigestPath !== 'function' ||
        typeof this.planGenerator.writeIngestDigest !== 'function'
      ) {
        return baseFailure(
          'No plan generator is available to resolve the ingest digest vault. Nothing was written.',
          sm
        );
      }
      try {
        digestResolution = this.planGenerator.resolveIngestDigestPath({
          projectRoot: workspaceDir,
          issue: sm.issue ?? params.issue,
          planPath: sm.planPath,
          planDir: sm.planDir,
          sourceName: source.name,
          title: params.title ?? null
        });
      } catch {
        digestResolution = null;
      }
      if (!digestResolution) {
        return baseFailure(
          `Could not resolve an existing plan directory for ingest source '${source.name}'. Nothing was written.`,
          sm
        );
      }
    }

    // Validate optional usage completely BEFORE any mutation.
    let usageEntries: StageTokenUsage[] = [];
    if (params.usage !== undefined && params.usage !== null) {
      const validated = this.buildUsageEntries(params.usage, config, source);
      if (!validated.ok) {
        return baseFailure(`${validated.reason} Nothing was written.`, sm);
      }
      usageEntries = validated.entries;
    }

    const boundedError =
      status === 'FAILED' || status === 'SKIPPED'
        ? reasonText.length > 0
          ? truncate(SecretRedactor.redact(reasonText), { max: INGEST_REASON_MAX_CHARS })
          : null
        : null;

    if (dryRun) {
      const wouldWrite: string[] = [];
      if (status === 'COMPLETED' && digestResolution) {
        wouldWrite.push(`digest: ${digestResolution.path}`);
      }
      wouldWrite.push(`checkpoint: ingest source ${source.name} (${status})`);
      if (usageEntries.length > 0) {
        wouldWrite.push(`tokenLedger: ${usageEntries.length} INGEST entry(ies)`);
      }
      const previewRecord: IngestSourceRecord = Object.freeze({
        name: source.name,
        type: source.type,
        status,
        digestPath: status === 'COMPLETED' ? (digestResolution?.path ?? null) : null,
        error: boundedError,
        updatedAt: now
      });
      return {
        success: true,
        dryRun: true,
        recorded: false,
        persisted: false,
        issue: sm.issue,
        source: previewRecord,
        sources: sm.ingestSources,
        digestPath: previewRecord.digestPath,
        error: previewRecord.error,
        recordedEntries: [],
        tokenLedger: sm.tokenLedger.map((entry) => entry.toJSON()),
        tokenSavings: sm.tokenSavings,
        wouldWrite,
        message: `[dry-run] Would record ingest source '${source.name}' as ${status}. Nothing was written.`
      };
    }

    let record: IngestSourceRecord;
    if (status === 'COMPLETED') {
      if (!this.planGenerator || typeof this.planGenerator.writeIngestDigest !== 'function') {
        return baseFailure(
          'No plan generator is available to write the ingest digest. Nothing was written.',
          sm
        );
      }
      const redactedDigest = SecretRedactor.redact(digestText);
      const written = this.planGenerator.writeIngestDigest({
        projectRoot: workspaceDir,
        issue: sm.issue ?? params.issue,
        planPath: sm.planPath,
        planDir: sm.planDir,
        sourceName: source.name,
        title: params.title ?? digestResolution?.title ?? null,
        content: redactedDigest
      });
      if (!written) {
        return baseFailure(
          `Could not write ingest digest for source '${source.name}'. Nothing was written.`,
          sm
        );
      }
      record = Object.freeze({
        name: source.name,
        type: source.type,
        status,
        digestPath: written.path,
        error: null,
        updatedAt: now
      });
    } else {
      record = Object.freeze({
        name: source.name,
        type: source.type,
        status,
        digestPath: null,
        error: boundedError,
        updatedAt: now
      });
    }

    for (const entry of usageEntries) {
      sm.recordTokenUsage(entry);
    }
    sm.recordIngestSource(record);

    try {
      await this.stateRepo.save(sm.toSnapshot());
    } catch (err: unknown) {
      return baseFailure(
        `Failed to save ingest checkpoint: ${err instanceof Error ? err.message : String(err)}.`,
        sm
      );
    }

    this.updateSummaryBestEffort(sm, workspaceDir, usageEntries.length > 0);

    return {
      success: true,
      dryRun: false,
      recorded: true,
      persisted: true,
      issue: sm.issue,
      source: record,
      sources: sm.ingestSources,
      digestPath: record.digestPath,
      error: record.error,
      recordedEntries: usageEntries.map((entry) => entry.toJSON()),
      tokenLedger: sm.tokenLedger.map((entry) => entry.toJSON()),
      tokenSavings: sm.tokenSavings,
      message:
        status === 'COMPLETED'
          ? `Recorded ingest source '${source.name}' as COMPLETED (${record.digestPath}).`
          : `Recorded ingest source '${source.name}' as ${status}.`
    };
  }

  private buildUsageEntries(
    usage: unknown,
    config: Awaited<ReturnType<ConfigRepository['loadConfig']>>,
    source: IngestSourceConfig
  ):
    | { readonly ok: true; readonly entries: StageTokenUsage[] }
    | { readonly ok: false; readonly reason: string } {
    const records = Array.isArray(usage)
      ? usage
      : usage && typeof usage === 'object'
        ? [usage]
        : null;
    if (!records || records.length === 0) {
      return {
        ok: false,
        reason: 'Token usage payload must be one usage record or a non-empty array of records.'
      };
    }
    const resolved = this.configRepo.resolveModel(ROLE_INGESTER, config);
    const defaultProvider = `ingest:${source.type}:${source.name}`;
    const entries: StageTokenUsage[] = [];
    for (let index = 0; index < records.length; index += 1) {
      const raw = records[index];
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return { ok: false, reason: `Usage entry ${index} must be an object.` };
      }
      const record = raw as Record<string, unknown>;
      try {
        const entry = new StageTokenUsage({
          stage:
            typeof record.stage === 'string' && record.stage.trim().length > 0
              ? record.stage
              : STAGE_INGEST,
          provider:
            typeof record.provider === 'string' && record.provider.trim().length > 0
              ? record.provider
              : defaultProvider,
          model:
            typeof record.model === 'string' && record.model.trim().length > 0
              ? record.model
              : resolved.apiModel,
          tier:
            typeof record.tier === 'string' && record.tier.trim().length > 0
              ? record.tier
              : resolved.tier,
          inputTokens: record.inputTokens as number,
          outputTokens: record.outputTokens as number,
          cachedTokens:
            record.cachedTokens === undefined || record.cachedTokens === null
              ? 0
              : (record.cachedTokens as number),
          estimatedCostUsd:
            record.estimatedCostUsd === undefined || record.estimatedCostUsd === null
              ? undefined
              : (record.estimatedCostUsd as number)
        });
        entries.push(entry);
      } catch (err: unknown) {
        const reason =
          err instanceof ValidationError
            ? err.message
            : err instanceof Error
              ? err.message
              : String(err);
        return { ok: false, reason };
      }
    }
    return { ok: true, entries };
  }

  private updateSummaryBestEffort(sm: StateMachine, workspaceDir: string, includeTokens: boolean): void {
    if (!this.planGenerator) return;
    try {
      const resolveOptions = {
        projectRoot: workspaceDir,
        issue: sm.issue,
        planPath: sm.planPath,
        planDir: sm.planDir
      };
      let summaryPath: string | null = null;
      if (typeof this.planGenerator.resolveSummaryPath === 'function') {
        summaryPath = this.planGenerator.resolveSummaryPath(resolveOptions);
      } else {
        summaryPath = this.planGenerator.resolvePlanFile(resolveOptions)?.summaryPath ?? null;
      }
      if (!summaryPath) return;
      this.planGenerator.updateSummaryLog(summaryPath, {
        ingestSources: sm.ingestSources,
        ...(includeTokens
          ? {
              tokenLedger: sm.tokenLedger.map((entry) => entry.toJSON()),
              tokenSavings: sm.tokenSavings
            }
          : {})
      });
    } catch {
      // Best effort: the checkpoint write already succeeded.
    }
  }
}
