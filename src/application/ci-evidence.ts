/**
 * codeloop - CI failing-check evidence (issue #578)
 *
 * Application-layer helpers that turn failing checks on the PR's current head
 * SHA into TRIAGE evidence, fetch failed logs only when TRIAGE is dispatched,
 * redact them before distillation, and attach a bounded digest (or a name+URL
 * fallback) to the existing frozen `TriageEvidence` meta record.
 *
 * Strictly domain/ports/application imports: no filesystem or child_process.
 */

import {
  DEFAULT_CI_DIGEST_MAX_BYTES,
  DEFAULT_CI_LOG_MAX_BYTES,
  ROLE_INGESTER,
  SecretRedactor,
  StateMachine,
  TIER_FLASH,
  TriageEvidence,
  formatCiDigestFallbackSummary,
  isFailingCiConclusion,
  truncate
} from '../domain';
import type { ModelTierName } from '../domain';
import type {
  CiLogDistillerPort,
  CodeLoopConfig,
  GitHubGateway,
  VcsFailedCheck
} from '../ports';
import { ciCheckEvidenceKey } from './triage-feedback';

export interface CiCheckFetchCache {
  get(prNumber: number, headSha: string): readonly VcsFailedCheck[] | undefined;
  set(prNumber: number, headSha: string, checks: readonly VcsFailedCheck[]): void;
}

export function createCiCheckFetchCache(): CiCheckFetchCache {
  const entries = new Map<string, readonly VcsFailedCheck[]>();
  return {
    get(prNumber: number, headSha: string): readonly VcsFailedCheck[] | undefined {
      return entries.get(`${prNumber}:${headSha}`);
    },
    set(prNumber: number, headSha: string, checks: readonly VcsFailedCheck[]): void {
      entries.set(`${prNumber}:${headSha}`, checks);
    }
  };
}

function asBoundedString(value: unknown, max: number): string {
  return typeof value === 'string' ? truncate(value.trim(), { max, trim: true }) : '';
}

function deriveRunIdFromUrl(url: string | null): number | null {
  if (!url) return null;
  for (const pattern of [/\/actions\/runs\/(\d+)/, /\/runs\/(\d+)/, /\/job\/(\d+)/]) {
    const match = url.match(pattern);
    if (match) {
      const parsed = Number(match[1]);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }
  return null;
}

/**
 * Defensive normalisation independent of the adapter: accepts only completed
 * failing conclusions matching `currentHeadSha`, derives a colon-free id, and
 * dedupes by id.
 */
export function normaliseFailedChecks(raw: unknown, currentHeadSha: string): VcsFailedCheck[] {
  if (!Array.isArray(raw)) return [];
  const current = typeof currentHeadSha === 'string' ? currentHeadSha.trim() : '';
  const seen = new Set<string>();
  const checks: VcsFailedCheck[] = [];

  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const e = entry as Record<string, unknown>;
    const rawStatus = typeof e.status === 'string' ? e.status.trim().toLowerCase() : '';
    const stateRaw = typeof e.state === 'string' ? e.state.trim().toLowerCase() : '';
    let conclusion =
      typeof e.conclusion === 'string' ? e.conclusion.trim().toLowerCase() : '';
    if (!conclusion) {
      if (stateRaw === 'failure' || stateRaw === 'error') conclusion = 'failure';
      else if (stateRaw === 'timed_out' || stateRaw === 'action_required') conclusion = stateRaw;
    }
    let status = rawStatus;
    if (!status) {
      status =
        stateRaw === 'completed' ||
        stateRaw === 'failure' ||
        stateRaw === 'error' ||
        stateRaw === 'timed_out' ||
        stateRaw === 'action_required'
          ? 'completed'
          : stateRaw;
    }
    if (!isFailingCiConclusion(status, conclusion)) continue;

    const entryHeadSha = typeof e.headSha === 'string' ? e.headSha.trim() : '';
    if (entryHeadSha && current && entryHeadSha !== current) continue;
    const headSha = entryHeadSha || current;
    if (!headSha) continue;

    const nameRaw = typeof e.name === 'string' ? e.name.trim() : '';
    const name = asBoundedString(nameRaw || '(unnamed)', 200) || '(unnamed)';

    let idRaw: string;
    let checkRunId: number | undefined;
    if (typeof e.id === 'number' && Number.isFinite(e.id)) {
      checkRunId = e.id;
      idRaw = String(e.id);
    } else if (typeof e.checkRunId === 'number' && Number.isFinite(e.checkRunId)) {
      checkRunId = e.checkRunId;
      idRaw = String(e.checkRunId);
    } else if (typeof e.id === 'string' && e.id.trim().length > 0) {
      idRaw = e.id.trim();
      if (/^\d+$/.test(idRaw)) checkRunId = Number(idRaw);
    } else if (typeof e.checkRunId === 'string' && e.checkRunId.trim().length > 0) {
      idRaw = e.checkRunId.trim();
      if (/^\d+$/.test(idRaw)) checkRunId = Number(idRaw);
    } else {
      idRaw = nameRaw || '(unnamed)';
    }
    const sanitizedId = idRaw.replace(/[:\s]+/g, '-');
    const id = asBoundedString(sanitizedId || 'check', 120) || 'check';
    if (seen.has(id)) continue;
    seen.add(id);

    const urlRaw =
      typeof e.url === 'string'
        ? e.url.trim()
        : typeof e.link === 'string'
          ? e.link.trim()
          : '';
    const url = urlRaw ? asBoundedString(urlRaw, 500) : null;
    const runIdRaw =
      typeof e.runId === 'number' && Number.isFinite(e.runId) && e.runId > 0
        ? e.runId
        : deriveRunIdFromUrl(url);

    checks.push({
      id,
      ...(checkRunId !== undefined ? { checkRunId } : {}),
      runId: runIdRaw,
      name,
      url,
      status: 'completed',
      conclusion,
      headSha
    });
  }
  return checks;
}

export async function fetchFailedChecksCached(
  gateway: GitHubGateway | undefined,
  prNumber: number,
  headSha: string,
  cwd: string,
  cache: CiCheckFetchCache
): Promise<readonly VcsFailedCheck[]> {
  const cached = cache.get(prNumber, headSha);
  if (cached !== undefined) return cached;
  if (!gateway || typeof gateway.fetchFailedChecks !== 'function') {
    return [];
  }
  let raw: unknown;
  try {
    raw = await gateway.fetchFailedChecks(prNumber, { cwd });
  } catch {
    raw = [];
  }
  const checks = normaliseFailedChecks(raw, headSha);
  cache.set(prNumber, headSha, checks);
  return checks;
}

export function buildFailedCheckEvidence(
  checks: readonly VcsFailedCheck[],
  headSha: string,
  issue: number,
  prNumber: number | null,
  recordedAt: string
): TriageEvidence[] {
  return checks.map((check) => {
    const url = check.url ?? null;
    const checkRunId =
      check.checkRunId ?? (/^\d+$/.test(check.id) ? Number(check.id) : check.id);
    const summary = `ci check ${check.conclusion.toUpperCase()}: ${check.name}${
      url ? ` (${url})` : ''
    }`;
    return new TriageEvidence({
      source: 'ci-check',
      key: ciCheckEvidenceKey(check.id, headSha),
      summary,
      issue,
      prNumber,
      headSha,
      meta: {
        name: check.name,
        url,
        checkRunId,
        conclusion: check.conclusion,
        headSha
      },
      recordedAt
    });
  });
}

/** Bounds the raw log and redacts secret patterns before any model call. */
export function boundCiLogForDistillation(
  log: string,
  maxBytes: number = DEFAULT_CI_LOG_MAX_BYTES
): string {
  const raw = typeof log === 'string' ? log : '';
  const capped = truncate(raw, { max: maxBytes, trim: false });
  const bounded = capped.length > maxBytes ? capped.slice(0, maxBytes) : capped;
  return SecretRedactor.redact(bounded);
}

export function fallbackCiDigest(
  check: Pick<VcsFailedCheck, 'name' | 'url'>,
  reason?: string
): string {
  void reason;
  const summary = formatCiDigestFallbackSummary(check.name, check.url ?? null);
  const bounded = truncate(summary, { max: DEFAULT_CI_DIGEST_MAX_BYTES, trim: true });
  return bounded.length > DEFAULT_CI_DIGEST_MAX_BYTES
    ? bounded.slice(0, DEFAULT_CI_DIGEST_MAX_BYTES)
    : bounded;
}

export interface EnrichCiDeps {
  readonly githubGateway?: GitHubGateway;
  readonly ciLogDistiller?: CiLogDistillerPort;
  readonly configRepo?: {
    resolveModel(
      role: string,
      config: CodeLoopConfig
    ): { configured: string; tier: ModelTierName; apiModel: string };
  };
}

interface ResolvedIngesterRoute {
  readonly role: string;
  readonly model: string;
  readonly tier: ModelTierName;
}

function resolveIngesterRoute(deps: EnrichCiDeps, config: CodeLoopConfig): ResolvedIngesterRoute {
  const configuredIngester =
    config.models && typeof config.models[ROLE_INGESTER] === 'string'
      ? config.models[ROLE_INGESTER].trim()
      : '';
  if (deps.configRepo) {
    try {
      const resolveConfig = configuredIngester
        ? config
        : {
            ...config,
            models: { ...config.models, [ROLE_INGESTER]: TIER_FLASH }
          };
      const resolved = deps.configRepo.resolveModel(ROLE_INGESTER, resolveConfig);
      const tier = resolved.tier || TIER_FLASH;
      const model = resolved.apiModel || tier || TIER_FLASH;
      return { role: ROLE_INGESTER, model, tier };
    } catch {
      // Fall through to the default flash route.
    }
  }
  return { role: ROLE_INGESTER, model: TIER_FLASH, tier: TIER_FLASH };
}

function reconstructCheckFromEvidence(
  evidence: TriageEvidence,
  currentHeadSha: string | null
): VcsFailedCheck {
  const meta = evidence.meta;
  const rawId = meta.checkRunId ?? meta.id;
  let id = '';
  let checkRunId: number | undefined;
  if (typeof rawId === 'number' && Number.isFinite(rawId)) {
    checkRunId = rawId;
    id = String(rawId);
  } else if (typeof rawId === 'string' && rawId.trim().length > 0) {
    id = rawId.trim();
    if (/^\d+$/.test(id)) checkRunId = Number(id);
  }
  if (!id) {
    const fromKey = evidence.key.split(':')[1] ?? '';
    id = fromKey;
    if (/^\d+$/.test(id)) checkRunId = Number(id);
  }
  if (!id) id = 'check';

  const name =
    typeof meta.name === 'string' && meta.name.trim().length > 0
      ? meta.name.trim()
      : evidence.summary.split('\n')[0] || '(unnamed)';
  const rawUrl =
    typeof meta.url === 'string'
      ? meta.url.trim()
      : typeof meta.link === 'string'
        ? meta.link.trim()
        : '';
  const url = rawUrl.length > 0 ? rawUrl : null;
  const conclusionRaw =
    typeof meta.conclusion === 'string'
      ? meta.conclusion
      : typeof meta.bucket === 'string'
        ? meta.bucket
        : typeof meta.state === 'string'
          ? meta.state
          : 'failure';
  let conclusion = conclusionRaw.trim().toLowerCase() || 'failure';
  if (conclusion === 'fail' || conclusion === 'error') conclusion = 'failure';
  const headSha = evidence.headSha ?? (currentHeadSha ?? '');

  return {
    id,
    ...(checkRunId !== undefined ? { checkRunId } : {}),
    runId: deriveRunIdFromUrl(url),
    name,
    url,
    status: 'completed',
    conclusion,
    headSha
  };
}

/**
 * Distils failed-check logs for the `ci-check` evidence currently present in
 * the TRIAGE payload and attaches a compact digest (or name+URL fallback).
 *
 * Selects only evidence whose summary is in the actionable payload, skips any
 * item already carrying `meta.digest`, and never throws out of `next`.
 */
export async function enrichCiEvidenceForTriage(
  deps: EnrichCiDeps,
  ctx: { sm: StateMachine; config: CodeLoopConfig; cwd: string },
  options?: { currentHeadSha?: string | null }
): Promise<boolean> {
  try {
    const sm = ctx.sm;
    const payload = sm.triagePayload;
    if (!payload || payload.trim().length === 0) return false;

    const selected = sm.triageEvidence.filter(
      (evidence) => evidence.source === 'ci-check' && payload.includes(evidence.summary)
    );
    if (selected.length === 0) return false;

    const currentHeadSha = options?.currentHeadSha ?? null;
    const route = resolveIngesterRoute(deps, ctx.config);
    const updatedByKey = new Map<string, TriageEvidence>();
    let updatedPayload = payload;
    let changed = false;

    for (const evidence of selected) {
      try {
        if (currentHeadSha !== null && evidence.headSha !== currentHeadSha) {
          continue;
        }
        const existingDigest = evidence.meta.digest;
        if (typeof existingDigest === 'string' && existingDigest.trim().length > 0) {
          continue;
        }
        const check = reconstructCheckFromEvidence(evidence, currentHeadSha);

        let failureReason = '';
        let redactedLog: string | null = null;
        if (!deps.githubGateway || typeof deps.githubGateway.fetchCheckLog !== 'function') {
          failureReason = 'fetchCheckLog unavailable';
        } else {
          try {
            const fetched = await deps.githubGateway.fetchCheckLog(check, { cwd: ctx.cwd });
            if (fetched && typeof fetched.log === 'string' && fetched.log.trim().length > 0) {
              redactedLog = boundCiLogForDistillation(fetched.log);
            } else {
              failureReason = 'CI log unavailable';
            }
          } catch (err: unknown) {
            failureReason = `CI log fetch failed: ${
              err instanceof Error ? err.message : String(err)
            }`;
          }
        }

        let digest: string | null = null;
        if (redactedLog !== null) {
          if (!deps.ciLogDistiller) {
            failureReason = 'CI log distiller unavailable';
          } else {
            try {
              const result = await deps.ciLogDistiller.distil({
                role: route.role,
                model: route.model,
                tier: route.tier,
                check,
                log: redactedLog,
                maxDigestBytes: DEFAULT_CI_DIGEST_MAX_BYTES,
                cwd: ctx.cwd
              });
              if (
                result &&
                result.ok === true &&
                typeof result.digest === 'string' &&
                result.digest.trim().length > 0
              ) {
                const bounded = truncate(result.digest, {
                  max: DEFAULT_CI_DIGEST_MAX_BYTES,
                  trim: true
                });
                digest =
                  bounded.length > DEFAULT_CI_DIGEST_MAX_BYTES
                    ? bounded.slice(0, DEFAULT_CI_DIGEST_MAX_BYTES)
                    : bounded;
              } else {
                failureReason =
                  (result && typeof result.error === 'string' && result.error.trim()) ||
                  'CI log distillation failed';
              }
            } catch (err: unknown) {
              failureReason = `CI log distillation failed: ${
                err instanceof Error ? err.message : String(err)
              }`;
            }
          }
        }

        const digestSource = digest !== null ? 'distilled' : 'fallback';
        const finalDigest = digest ?? fallbackCiDigest(check, failureReason);
        const existingMetaUrl =
          evidence.meta.url ?? evidence.meta.link ?? null;
        const nextMeta: Record<string, unknown> = { ...evidence.meta };
        delete nextMeta.distillationFailure;
        Object.assign(nextMeta, {
          digest: finalDigest,
          digestSource,
          url: check.url ?? existingMetaUrl ?? null,
          checkRunId: check.checkRunId ?? check.id,
          name: check.name,
          conclusion: check.conclusion,
          headSha: check.headSha
        });
        if (digestSource === 'fallback') {
          nextMeta.distillationFailure = truncate(
            failureReason || 'CI log distillation failed',
            { max: 300, trim: true }
          );
        }

        const baseSummary = evidence.summary.split('\nDigest:')[0];
        const nextSummary = `${baseSummary}\nDigest: ${finalDigest}`;
        const updated = new TriageEvidence({
          source: evidence.source,
          key: evidence.key,
          summary: nextSummary,
          issue: evidence.issue,
          prNumber: evidence.prNumber,
          headSha: evidence.headSha,
          meta: nextMeta,
          recordedAt: evidence.recordedAt
        });
        updatedByKey.set(`${evidence.source}:${evidence.key}`, updated);
        updatedPayload = updatedPayload.split(evidence.summary).join(nextSummary);
        changed = true;
      } catch {
        // A single malformed evidence item must never block TRIAGE.
      }
    }

    if (!changed) return false;
    const updatedList = sm.triageEvidence.map(
      (evidence) => updatedByKey.get(`${evidence.source}:${evidence.key}`) ?? evidence
    );
    sm.setTriageEvidence(updatedList);
    sm.setTriagePayload(updatedPayload);
    return true;
  } catch {
    return false;
  }
}
