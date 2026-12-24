/**
 * codeloop - AWAIT_CI wait and TRIAGE entry decision (issue #575)
 *
 * Application-level helpers for the post-PR CI wait stage:
 * - `evaluateAwaitCiGate` waits for PR checks (cached per interval), completes
 *   on pass / no checks / timeout / terminal PR, and decides whether TRIAGE
 *   evidence enters automatically (yolo) or through a human gate (standard).
 * - `recheckCompletedCi` re-checks a completed run whose watch timed out, is
 *   pending, failed, or was declined when new evidence may have arrived.
 *
 * Strict Hexagonal Architecture: only domain, ports and application imports.
 */

import {
  StateMachine,
  STAGE_AWAIT_CI,
  STAGE_COMPLETED,
  STAGE_TRIAGE,
  MODE_YOLO,
  GATE_AWAIT_CI,
  GATE_TRIAGE,
  CiWatch,
  CiWatchStatus,
  CiCheckStatus,
  TriageEntry,
  TriageEvidence,
  TriageEvidenceSerialized,
  NOTE_CI_NO_EVIDENCE_COMPLETED,
  NOTE_AWAIT_CI_GATE_TITLE,
  NOTE_PAUSED_TRIAGE_GATE,
  SUMMARY_STAGE_AWAIT_CI,
  SUMMARY_STATUS_COMPLETED,
  SUMMARY_STATUS_FAILED,
  DEFAULT_CI_INTERVAL_SECONDS,
  DEFAULT_CI_GRACE_SECONDS,
  DEFAULT_CI_TIMEOUT_SECONDS,
  formatCiTimeoutWarning,
  formatCiPrTerminalReason,
  formatCiEntryGateDescription,
  normaliseCiChecks,
  hasPendingCiBucket,
  isFailureCiBucket
} from '../domain';
import type { CodeLoopConfig, GitHubGateway, GitHubPullRequestData } from '../ports';
import { ciCheckEvidenceKey } from './triage-feedback';
import { detectTriageEvidence } from './get-next-action/review-context';
import type {
  GetNextActionRunner,
  StageDirectiveContext
} from './get-next-action/types';

export interface AwaitCiOutcome {
  readonly kind: 'wait' | 'completed' | 'triage' | 'human_gate' | 'unchanged';
  readonly retryAfterSeconds?: number;
  readonly warning?: string;
  readonly reason?: string;
  readonly title?: string;
  readonly description?: string;
  readonly humanSummary?: string;
  readonly prNumber?: number | null;
  readonly headSha?: string | null;
  readonly changed?: boolean;
}

interface CiSettings {
  readonly requiredOnly: boolean;
  readonly intervalMs: number;
  readonly graceMs: number;
  readonly timeoutMs: number;
}

function resolveSettings(config: CodeLoopConfig): CiSettings {
  const ci = config.ci;
  return {
    requiredOnly: ci?.requiredOnly === true,
    intervalMs:
      (typeof ci?.intervalSeconds === 'number' && ci.intervalSeconds > 0
        ? ci.intervalSeconds
        : DEFAULT_CI_INTERVAL_SECONDS) * 1000,
    graceMs:
      (typeof ci?.graceSeconds === 'number' && ci.graceSeconds > 0
        ? ci.graceSeconds
        : DEFAULT_CI_GRACE_SECONDS) * 1000,
    timeoutMs:
      (typeof ci?.timeoutSeconds === 'number' && ci.timeoutSeconds > 0
        ? ci.timeoutSeconds
        : DEFAULT_CI_TIMEOUT_SECONDS) * 1000
  };
}

function elapsedMs(startedAt: string, nowMs: number): number {
  const start = Date.parse(startedAt);
  if (Number.isNaN(start)) {
    return 0;
  }
  return Math.max(0, nowMs - start);
}

function cloneWatch(
  watch: CiWatch,
  overrides: Partial<{
    headSha: string | null;
    status: CiWatchStatus;
    checks: readonly CiCheckStatus[];
    startedAt: string;
    completedAt: string | null;
    timedOut: boolean;
    fetchedAt: string | null;
    lastError: string | null;
  }>
): CiWatch {
  return new CiWatch({
    headSha: overrides.headSha !== undefined ? overrides.headSha : watch.headSha,
    status: overrides.status !== undefined ? overrides.status : watch.status,
    checks: overrides.checks !== undefined ? overrides.checks : watch.checks,
    startedAt: overrides.startedAt !== undefined ? overrides.startedAt : watch.startedAt,
    completedAt:
      overrides.completedAt !== undefined ? overrides.completedAt : watch.completedAt,
    timedOut: overrides.timedOut !== undefined ? overrides.timedOut : watch.timedOut,
    fetchedAt: overrides.fetchedAt !== undefined ? overrides.fetchedAt : watch.fetchedAt,
    lastError: overrides.lastError !== undefined ? overrides.lastError : watch.lastError
  });
}

function freshWatch(headSha: string | null, nowIso: string): CiWatch {
  return new CiWatch({
    headSha,
    status: 'pending',
    checks: [],
    startedAt: nowIso,
    completedAt: null,
    timedOut: false,
    fetchedAt: null,
    lastError: null
  });
}

function ensureWatch(
  existing: CiWatch | null,
  headSha: string | null,
  nowIso: string
): CiWatch {
  if (!existing) {
    return freshWatch(headSha, nowIso);
  }
  if (existing.headSha !== headSha) {
    return freshWatch(headSha, nowIso);
  }
  return existing;
}

async function fetchIntoWatch(
  gateway: GitHubGateway | undefined,
  watch: CiWatch,
  prNumber: number | null,
  cwd: string,
  nowIso: string,
  settings: CiSettings
): Promise<CiWatch> {
  if (!gateway?.fetchCheckStatus || !prNumber || prNumber <= 0) {
    return cloneWatch(watch, {
      fetchedAt: nowIso,
      lastError: 'fetchCheckStatus unavailable'
    });
  }
  try {
    const raw = await gateway.fetchCheckStatus(prNumber, {
      cwd,
      requiredOnly: settings.requiredOnly
    });
    return cloneWatch(watch, {
      checks: normaliseCiChecks(raw),
      fetchedAt: nowIso,
      lastError: null
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return cloneWatch(watch, {
      fetchedAt: nowIso,
      lastError: `fetchCheckStatus failed: ${message}`
    });
  }
}

function isFetchDue(watch: CiWatch, nowMs: number, intervalMs: number): boolean {
  if (!watch.fetchedAt) {
    return true;
  }
  const fetchedAtMs = Date.parse(watch.fetchedAt);
  if (Number.isNaN(fetchedAtMs)) {
    return true;
  }
  return nowMs - fetchedAtMs >= intervalMs;
}

function computeRetrySeconds(
  watch: CiWatch,
  nowMs: number,
  settings: CiSettings,
  extraDeadlineMs?: number
): number {
  const elapsed = elapsedMs(watch.startedAt, nowMs);
  const timeToTimeout = Math.max(0, settings.timeoutMs - elapsed);
  let waitMs = Math.min(settings.intervalMs, timeToTimeout);
  if (extraDeadlineMs !== undefined) {
    waitMs = Math.min(waitMs, Math.max(0, extraDeadlineMs));
  }
  if (watch.fetchedAt) {
    const fetchedAtMs = Date.parse(watch.fetchedAt);
    if (!Number.isNaN(fetchedAtMs)) {
      const timeToNextFetch = Math.max(
        0,
        settings.intervalMs - Math.max(0, nowMs - fetchedAtMs)
      );
      waitMs = Math.min(waitMs, timeToNextFetch);
    }
  }
  return Math.max(1, Math.ceil(waitMs / 1000));
}

function terminalWatch(
  watch: CiWatch,
  status: CiWatchStatus,
  nowIso: string,
  timedOut: boolean
): CiWatch {
  return cloneWatch(watch, {
    status,
    completedAt: nowIso,
    timedOut
  });
}

type PrResolution =
  | { readonly kind: 'pr'; readonly pr: GitHubPullRequestData }
  | { readonly kind: 'missing' }
  | { readonly kind: 'terminal'; readonly state: 'MERGED' | 'CLOSED'; readonly pr: GitHubPullRequestData }
  | { readonly kind: 'error'; readonly message: string };

async function resolvePullRequest(
  gateway: GitHubGateway | undefined,
  sm: StateMachine,
  issue: number | null,
  cwd: string
): Promise<PrResolution> {
  const recorded = sm.pullRequest;
  if (recorded?.status === 'missing') {
    return { kind: 'missing' };
  }
  if (!gateway?.findPullRequest) {
    return { kind: 'error', message: 'findPullRequest unavailable' };
  }
  const issueNumber = issue ?? recorded?.number ?? null;
  if (!issueNumber) {
    return { kind: 'missing' };
  }
  try {
    const pr = await gateway.findPullRequest({ issueNumber, cwd });
    if (!pr) {
      return { kind: 'missing' };
    }
    const state = String(pr.state || '').toUpperCase();
    if (state === 'MERGED' || pr.merged === true) {
      return { kind: 'terminal', state: 'MERGED', pr };
    }
    if (state === 'CLOSED') {
      return { kind: 'terminal', state: 'CLOSED', pr };
    }
    return { kind: 'pr', pr };
  } catch (err: unknown) {
    return {
      kind: 'error',
      message: err instanceof Error ? err.message : String(err)
    };
  }
}

function updateRecordedPrMerged(sm: StateMachine, pr: GitHubPullRequestData): void {
  const existing = sm.pullRequest;
  sm.recordPullRequest({
    number: pr.number || existing?.number || null,
    url: existing?.url ?? (pr.url || null),
    status: 'merged'
  });
}

function checkIdFor(check: CiCheckStatus): string {
  const link = check.link ?? '';
  const runMatch = link.match(/\/runs\/(\d+)/);
  if (runMatch) return runMatch[1];
  const jobMatch = link.match(/\/job\/(\d+)/);
  if (jobMatch) return jobMatch[1];
  const normalized = String(check.name || 'check')
    .toLowerCase()
    .trim()
    .replace(/[:\s]+/g, '-');
  return normalized.length > 0 ? normalized : 'check';
}

function buildCiEvidence(
  failedChecks: readonly CiCheckStatus[],
  headSha: string,
  issue: number,
  prNumber: number | null,
  nowIso: string
): TriageEvidence[] {
  const normalizedHead = headSha.trim() || 'unknown';
  return failedChecks.map((check) => {
    const checkId = checkIdFor(check);
    return new TriageEvidence({
      source: 'ci-check',
      key: ciCheckEvidenceKey(checkId, normalizedHead),
      summary: `ci check ${check.bucket.toUpperCase()}: ${check.name}`,
      issue,
      prNumber: prNumber ?? undefined,
      headSha: normalizedHead,
      meta: {
        name: check.name,
        state: check.state,
        bucket: check.bucket,
        link: check.link,
        url: check.link ?? null,
        headSha: normalizedHead,
        conclusion: check.bucket === 'fail' ? 'failure' : check.bucket,
        checkRunId: checkId
      },
      recordedAt: nowIso
    });
  });
}

/**
 * Merges evidence records by `source:key`, preserving order and letting later
 * records win (fresh over persisted).
 */
export function mergeTriageEvidence(
  ...groups: readonly (readonly (TriageEvidence | TriageEvidenceSerialized)[] | null | undefined)[]
): TriageEvidence[] {
  const combined = new Map<string, TriageEvidence>();
  for (const group of groups) {
    for (const item of group ?? []) {
      const evidence = item instanceof TriageEvidence ? item : TriageEvidence.fromJSON(item);
      if (evidence) {
        combined.set(`${evidence.source}:${evidence.key}`, evidence);
      }
    }
  }
  return [...combined.values()];
}

function declinedCovers(sm: StateMachine, key: string): boolean {
  return sm.triageEntry?.decision === 'declined' && sm.triageEntry.covers(key);
}

function buildGateOutcome(
  sm: StateMachine,
  actionable: readonly TriageEvidence[]
): AwaitCiOutcome {
  const failedNames = actionable
    .filter((evidence) => evidence.source === 'ci-check')
    .map((evidence) => String(evidence.meta.name ?? evidence.summary));
  const commentCount = actionable.filter((evidence) => evidence.source === 'pr-comment').length;
  const noteCount = actionable.filter((evidence) => evidence.source === 'operator-note').length;
  const evidenceSummary = `Actionable triage evidence: failed checks: ${
    failedNames.length > 0 ? failedNames.join(', ') : 'none'
  }; PR comments: ${commentCount}; operator notes: ${noteCount}.`;
  const description = formatCiEntryGateDescription(
    evidenceSummary,
    'codeloop transition TRIAGE',
    'codeloop transition COMPLETED'
  );
  const humanSummary = `Waiting on you to decide TRIAGE entry. ${evidenceSummary} Run \`codeloop transition TRIAGE\` to enter TRIAGE or \`codeloop transition COMPLETED\` to complete without triage.`;
  sm.pauseAtGate(GATE_AWAIT_CI);
  return {
    kind: 'human_gate',
    title: NOTE_AWAIT_CI_GATE_TITLE,
    description,
    humanSummary,
    changed: true
  };
}

/** Writes the AWAIT_CI row and the CI Status metric to the Summary (issue #575). */
export function updateSummaryForCi(
  runner: Pick<GetNextActionRunner, 'planGenerator'>,
  ctx: Pick<StageDirectiveContext, 'sm' | 'cwd' | 'activeIssue'>,
  watch: CiWatch | null,
  finalize: boolean
): void {
  if (!runner.planGenerator) return;
  try {
    const issue = ctx.sm.issue ?? ctx.activeIssue;
    const resolved = runner.planGenerator.resolvePlanFile({
      projectRoot: ctx.cwd,
      issue,
      planDir: ctx.sm.planDir
    });
    if (!resolved?.summaryPath) return;
    const status =
      watch && (watch.status === 'failed' || watch.status === 'timed_out')
        ? SUMMARY_STATUS_FAILED
        : SUMMARY_STATUS_COMPLETED;
    runner.planGenerator.updateSummaryLog(resolved.summaryPath, {
      stage: SUMMARY_STAGE_AWAIT_CI,
      status,
      ciStatus: watch ? watch.status : null,
      ...(finalize ? { finalize: true } : {})
    });
  } catch {
    // Summary updates are best-effort observability.
  }
}

async function completeGate(
  runner: Pick<GetNextActionRunner, 'planGenerator'>,
  ctx: StageDirectiveContext,
  watch: CiWatch,
  note: string,
  extra: { warning?: string; reason?: string } = {}
): Promise<AwaitCiOutcome> {
  const sm = ctx.sm;
  sm.setCiWatch(watch);
  if (sm.currentStage === STAGE_AWAIT_CI) {
    sm.transition(STAGE_COMPLETED, {
      note,
      ciWatchStatus: watch.status
    });
  }
  updateSummaryForCi(runner, ctx, watch, true);
  return {
    kind: 'completed',
    ...(extra.warning ? { warning: extra.warning } : {}),
    ...(extra.reason ? { reason: extra.reason } : {}),
    changed: true
  };
}

async function evaluateTransientFailure(
  runner: Pick<GetNextActionRunner, 'planGenerator' | 'githubGateway'>,
  ctx: StageDirectiveContext,
  nowMs: number,
  message: string,
  settings: CiSettings
): Promise<AwaitCiOutcome> {
  const sm = ctx.sm;
  const nowIso = new Date(nowMs).toISOString();
  let watch = ensureWatch(sm.ciWatch, sm.ciWatch?.headSha ?? null, nowIso);
  watch = cloneWatch(watch, { fetchedAt: nowIso, lastError: message });
  sm.setCiWatch(watch);
  const elapsed = elapsedMs(watch.startedAt, nowMs);
  const pending = hasPendingCiBucket(watch.checks);
  const empty = watch.checks.length === 0;
  if (elapsed >= settings.timeoutMs && (pending || empty)) {
    const timed = terminalWatch(watch, 'timed_out', nowIso, true);
    return completeGate(runner, ctx, timed, 'CI watch timed out', {
      warning: formatCiTimeoutWarning('timed_out', timed.lastError)
    });
  }
  return {
    kind: 'wait',
    retryAfterSeconds: computeRetrySeconds(watch, nowMs, settings),
    warning: `CI watch could not resolve the pull request: ${message}`
  };
}

export async function evaluateAwaitCiGate(
  runner: Pick<GetNextActionRunner, 'planGenerator' | 'githubGateway'>,
  ctx: StageDirectiveContext,
  nowMs: number = Date.now()
): Promise<AwaitCiOutcome> {
  const sm = ctx.sm;
  const cwd = ctx.cwd;
  const nowIso = new Date(nowMs).toISOString();
  const settings = resolveSettings(ctx.config);
  const issue = ctx.activeIssue ?? sm.issue;

  const resolved = await resolvePullRequest(runner.githubGateway, sm, issue, cwd);

  if (resolved.kind === 'error') {
    return evaluateTransientFailure(runner, ctx, nowMs, resolved.message, settings);
  }

  if (resolved.kind === 'missing') {
    const existing = sm.ciWatch ?? freshWatch(null, nowIso);
    const watch = terminalWatch(existing, 'pr_missing', nowIso, false);
    return completeGate(runner, ctx, watch, 'Delivery pull request is missing', {
      reason: formatCiPrTerminalReason('MISSING')
    });
  }

  if (resolved.kind === 'terminal') {
    if (resolved.state === 'MERGED') {
      updateRecordedPrMerged(sm, resolved.pr);
    }
    const existing = sm.ciWatch ?? freshWatch(resolved.pr.headRefOid ?? null, nowIso);
    const status: CiWatchStatus =
      resolved.state === 'MERGED' ? 'pr_merged' : 'pr_closed';
    const watch = terminalWatch(existing, status, nowIso, false);
    return completeGate(runner, ctx, watch, formatCiPrTerminalReason(resolved.state), {
      reason: formatCiPrTerminalReason(resolved.state)
    });
  }

  const pr = resolved.pr;
  const issueNumber = issue ?? sm.issue;
  const headSha = pr.headRefOid ?? sm.ciWatch?.headSha ?? null;
  let watch = ensureWatch(sm.ciWatch, headSha, nowIso);
  if (isFetchDue(watch, nowMs, settings.intervalMs)) {
    watch = await fetchIntoWatch(
      runner.githubGateway,
      watch,
      pr.number,
      cwd,
      nowIso,
      settings
    );
  }
  sm.setCiWatch(watch);

  const elapsed = elapsedMs(watch.startedAt, nowMs);
  const pending = hasPendingCiBucket(watch.checks);
  if (pending) {
    if (elapsed >= settings.timeoutMs) {
      const timed = terminalWatch(watch, 'timed_out', nowIso, true);
      return completeGate(runner, ctx, timed, 'CI watch timed out', {
        warning: formatCiTimeoutWarning('timed_out', timed.lastError)
      });
    }
    return {
      kind: 'wait',
      retryAfterSeconds: computeRetrySeconds(watch, nowMs, settings)
    };
  }

  if (watch.checks.length === 0) {
    if (elapsed >= settings.timeoutMs) {
      const timed = terminalWatch(watch, 'timed_out', nowIso, true);
      return completeGate(runner, ctx, timed, 'CI watch timed out', {
        warning: formatCiTimeoutWarning('timed_out', timed.lastError)
      });
    }
    if (watch.lastError === null && elapsed >= settings.graceMs) {
      const none = terminalWatch(watch, 'none', nowIso, false);
      return completeGate(runner, ctx, none, NOTE_CI_NO_EVIDENCE_COMPLETED);
    }
    const timeToGrace =
      watch.lastError === null ? Math.max(0, settings.graceMs - elapsed) : undefined;
    return {
      kind: 'wait',
      retryAfterSeconds: computeRetrySeconds(watch, nowMs, settings, timeToGrace),
      ...(watch.lastError
        ? { warning: `CI check fetch failed: ${watch.lastError}` }
        : {})
    };
  }

  const failed = watch.checks.filter((check) => isFailureCiBucket(check.bucket));
  const passedStatus: CiWatchStatus = failed.length > 0 ? 'failed' : 'passed';
  watch = cloneWatch(watch, {
    status: passedStatus,
    completedAt: nowIso,
    timedOut: false
  });
  sm.setCiWatch(watch);

  const ciEvidence = buildCiEvidence(
    failed,
    watch.headSha ?? '',
    issueNumber ?? 0,
    pr.number ?? null,
    nowIso
  );
  const detection = issueNumber
    ? await detectTriageEvidence(
        runner,
        issueNumber,
        cwd,
        sm.triageDisposition,
        [...sm.triageEvidence, ...ciEvidence],
        { fetchChecks: false }
      )
    : null;
  const merged = mergeTriageEvidence(
    sm.triageEvidence,
    ciEvidence,
    detection?.detected ?? []
  );
  sm.setTriageEvidence(merged);
  const actionable = (detection?.evidence ?? []).filter(
    (evidence) => !declinedCovers(sm, evidence.key)
  );

  if (actionable.length === 0) {
    return completeGate(runner, ctx, watch, NOTE_CI_NO_EVIDENCE_COMPLETED);
  }

  sm.setTriagePayload(
    actionable.map((evidence) => evidence.summary).join('\n')
  );

  if (sm.mode === MODE_YOLO) {
    sm.setTriageEntry(
      new TriageEntry({
        decision: 'accepted',
        evidenceKeys: actionable.map((evidence) => evidence.key),
        recordedAt: nowIso
      })
    );
    if (sm.currentStage === STAGE_AWAIT_CI) {
      sm.transition(STAGE_TRIAGE, {
        note: NOTE_PAUSED_TRIAGE_GATE,
        prNumber: pr.number,
        commentsCount: actionable.filter((evidence) => evidence.source === 'pr-comment').length
      });
    }
    sm.pauseAtGate(GATE_TRIAGE);
    updateSummaryForCi(runner, ctx, watch, false);
    return { kind: 'triage', prNumber: pr.number, headSha: watch.headSha, changed: true };
  }

  const gate = buildGateOutcome(sm, actionable);
  updateSummaryForCi(runner, ctx, watch, false);
  return { ...gate, prNumber: pr.number };
}

/**
 * Re-checks a COMPLETED run whose CI watch timed out, remained pending, failed,
 * or was declined, applying the normal entry decision when new evidence lands.
 * Returns `null` when no re-check applies or nothing actionable appeared.
 */
export async function recheckCompletedCi(
  runner: Pick<GetNextActionRunner, 'planGenerator' | 'githubGateway'>,
  ctx: StageDirectiveContext,
  nowMs: number = Date.now()
): Promise<AwaitCiOutcome | null> {
  const sm = ctx.sm;
  if (sm.currentStage !== STAGE_COMPLETED) {
    return null;
  }
  const existing = sm.ciWatch;
  if (!existing) {
    return null;
  }
  const declined = sm.triageEntry?.decision === 'declined';
  const recheckable =
    existing.status === 'timed_out' ||
    existing.status === 'pending' ||
    existing.status === 'failed' ||
    declined;
  if (!recheckable) {
    return null;
  }

  const cwd = ctx.cwd;
  const nowIso = new Date(nowMs).toISOString();
  const settings = resolveSettings(ctx.config);
  const issue = ctx.activeIssue ?? sm.issue;
  const resolved = await resolvePullRequest(runner.githubGateway, sm, issue, cwd);
  if (resolved.kind === 'error' || resolved.kind === 'missing') {
    return null;
  }
  if (resolved.kind === 'terminal') {
    if (resolved.state === 'MERGED') {
      updateRecordedPrMerged(sm, resolved.pr);
    }
    const status: CiWatchStatus =
      resolved.state === 'MERGED' ? 'pr_merged' : 'pr_closed';
    const watch = terminalWatch(existing, status, nowIso, false);
    sm.setCiWatch(watch);
    return { kind: 'unchanged', changed: true };
  }

  const pr = resolved.pr;
  const issueNumber = issue ?? sm.issue;
  const headSha = pr.headRefOid ?? existing.headSha ?? null;
  let watch = ensureWatch(existing, headSha, nowIso);
  if (isFetchDue(watch, nowMs, settings.intervalMs)) {
    const fetched = await fetchIntoWatch(
      runner.githubGateway,
      watch,
      pr.number,
      cwd,
      nowIso,
      settings
    );
    if (fetched.lastError !== null) {
      // Offline/failure: keep the recorded watch unchanged.
      return null;
    }
    watch = fetched;
  }

  if (hasPendingCiBucket(watch.checks) || watch.checks.length === 0) {
    const changed = watch !== existing;
    if (changed) {
      sm.setCiWatch(watch);
    }
    return changed ? { kind: 'unchanged', changed: true } : null;
  }

  const failed = watch.checks.filter((check) => isFailureCiBucket(check.bucket));
  const status: CiWatchStatus = failed.length > 0 ? 'failed' : 'passed';
  watch = cloneWatch(watch, {
    status,
    completedAt: nowIso,
    timedOut: false
  });
  sm.setCiWatch(watch);

  const ciEvidence = buildCiEvidence(
    failed,
    watch.headSha ?? '',
    issueNumber ?? 0,
    pr.number ?? null,
    nowIso
  );
  const detection = issueNumber
    ? await detectTriageEvidence(
        runner,
        issueNumber,
        cwd,
        sm.triageDisposition,
        [...sm.triageEvidence, ...ciEvidence],
        { fetchChecks: false }
      )
    : null;
  sm.setTriageEvidence(
    mergeTriageEvidence(sm.triageEvidence, ciEvidence, detection?.detected ?? [])
  );
  const actionable = (detection?.evidence ?? []).filter(
    (evidence) => !declinedCovers(sm, evidence.key)
  );
  if (actionable.length === 0) {
    return { kind: 'unchanged', changed: true };
  }

  sm.setTriagePayload(actionable.map((evidence) => evidence.summary).join('\n'));

  if (sm.mode === MODE_YOLO) {
    sm.setTriageEntry(
      new TriageEntry({
        decision: 'accepted',
        evidenceKeys: actionable.map((evidence) => evidence.key),
        recordedAt: nowIso
      })
    );
    sm.transition(STAGE_TRIAGE, {
      note: NOTE_PAUSED_TRIAGE_GATE,
      prNumber: pr.number,
      commentsCount: actionable.filter((evidence) => evidence.source === 'pr-comment').length
    });
    sm.pauseAtGate(GATE_TRIAGE);
    updateSummaryForCi(runner, ctx, watch, false);
    return { kind: 'triage', prNumber: pr.number, headSha: watch.headSha, changed: true };
  }

  const gate = buildGateOutcome(sm, actionable);
  updateSummaryForCi(runner, ctx, watch, false);
  return { ...gate, prNumber: pr.number };
}
