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
  CiCritiqueState,
  CiCritiqueStatus,
  CiPollJobStatus,
  CiPollState,
  TriageEntry,
  TriageEvidence,
  TriageEvidenceSerialized,
  NOTE_CI_NO_EVIDENCE_COMPLETED,
  NOTE_AWAIT_CI_GATE_TITLE,
  NOTE_PAUSED_TRIAGE_GATE,
  NOTE_CI_CRITIQUE_UNAVAILABLE_WARNING,
  NOTE_CI_CRITIQUE_FAILED_TITLE,
  NOTE_CI_CRITIQUE_SKIPPED_TITLE,
  NOTE_CI_CRITIQUE_CANCELLED_TITLE,
  SUMMARY_STAGE_AWAIT_CI,
  SUMMARY_STATUS_COMPLETED,
  SUMMARY_STATUS_FAILED,
  DEFAULT_CI_INTERVAL_SECONDS,
  DEFAULT_CI_GRACE_SECONDS,
  DEFAULT_CI_TIMEOUT_SECONDS,
  DEFAULT_CI_POLL_LEASE_SECONDS,
  formatCiTimeoutWarning,
  formatCiPrTerminalReason,
  formatCiEntryGateDescription,
  formatCiCritiqueOutcomeDescription,
  formatCiCritiqueWarningSummary,
  normaliseCiChecks,
  hasPendingCiBucket,
  isFailureCiBucket,
  critiqueCheckStatusFor,
  isCritiqueCheckName,
  ciPollJobId,
  CI_POLL_OUTCOME_PENDING,
  CI_POLL_OUTCOME_PASSED,
  CI_POLL_OUTCOME_CI_FAILED,
  CI_POLL_OUTCOME_ACTIONABLE_FEEDBACK,
  CI_POLL_OUTCOME_CRITIQUE_UNAVAILABLE,
  CI_POLL_OUTCOME_CRITIQUE_FAILED,
  CI_POLL_OUTCOME_CRITIQUE_SKIPPED,
  CI_POLL_OUTCOME_CRITIQUE_CANCELLED,
  CI_POLL_OUTCOME_TIMED_OUT,
  CI_POLL_OUTCOME_PR_MISSING,
  CI_POLL_OUTCOME_PR_MERGED,
  CI_POLL_OUTCOME_PR_CLOSED,
  CI_POLL_OUTCOME_NONE
} from '../domain';
import type { CodeLoopConfig, GitHubGateway, GitHubPullRequestData } from '../ports';
import { ciCheckEvidenceKey, partitionCritiqueEvidence } from './triage-feedback';
import { detectTriageEvidence } from './get-next-action/review-context';
import type {
  CiOutcomeView,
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
  /** Machine-readable CI/Critique outcome (issue #601, additive). */
  readonly ciOutcome?: CiOutcomeView;
}

export interface CiSettings {
  readonly requiredOnly: boolean;
  readonly intervalMs: number;
  readonly graceMs: number;
  readonly timeoutMs: number;
}

export function resolveCiSettings(config: CodeLoopConfig): CiSettings {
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
    critique: CiCritiqueState | null;
    poll: CiPollState | null;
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
    lastError: overrides.lastError !== undefined ? overrides.lastError : watch.lastError,
    critique:
      overrides.critique !== undefined ? overrides.critique : watch.critique,
    poll: overrides.poll !== undefined ? overrides.poll : watch.poll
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
  const commentEvidence = actionable.filter((evidence) => evidence.source === 'pr-comment');
  const commentCount = commentEvidence.length;
  const noteCount = actionable.filter((evidence) => evidence.source === 'operator-note').length;
  const commentSummaries = commentEvidence
    .map((evidence) => evidence.summary.replace(/\s+/g, ' ').trim())
    .filter((summary) => summary.length > 0);
  const evidenceSummary = `Actionable triage evidence: failed checks: ${
    failedNames.length > 0 ? failedNames.join(', ') : 'none'
  }; PR comments: ${commentCount}${
    commentSummaries.length > 0 ? ` [${commentSummaries.join(' | ')}]` : ''
  }; operator notes: ${noteCount}.`;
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

function makeCritiqueState(
  status: CiCritiqueStatus,
  partial: Partial<Omit<CiCritiqueState, 'status'>> = {}
): CiCritiqueState {
  return Object.freeze({
    status,
    outcome: partial.outcome ?? null,
    checkName: partial.checkName ?? null,
    runUrl: partial.runUrl ?? null,
    actionableCount: partial.actionableCount ?? 0,
    skippedCount: partial.skippedCount ?? 0,
    detail: partial.detail ?? null,
    evaluatedAt: partial.evaluatedAt ?? null
  });
}

function assemblePollState(params: {
  readonly existing: CiPollState | null;
  readonly watchStartedAt: string;
  readonly issue: number | null;
  readonly headSha: string | null;
  readonly terminal: boolean;
  readonly outcome: string;
  readonly nowIso: string;
  readonly nowMs: number;
  readonly leaseTtlMs: number;
  readonly recordPoll: boolean;
  readonly stopReason: string | null;
  readonly detail: string | null;
  readonly failedChecks: readonly string[];
}): CiPollState | null {
  const terminalStatus: CiPollJobStatus =
    params.outcome === CI_POLL_OUTCOME_TIMED_OUT ? 'timed_out' : 'completed';
  const status: CiPollJobStatus = params.terminal ? terminalStatus : 'running';
  if (!params.recordPoll) {
    if (!params.existing) {
      return null;
    }
    return Object.freeze({
      ...params.existing,
      status,
      outcome: params.outcome,
      detail: params.detail,
      stopReason: params.terminal ? params.stopReason : null,
      finishedAt: params.terminal
        ? (params.existing.finishedAt ?? params.nowIso)
        : null,
      failedChecks: Object.freeze([...params.failedChecks])
    });
  }
  const jobId =
    params.existing?.jobId ?? ciPollJobId(params.issue ?? 0, params.headSha);
  return Object.freeze({
    jobId,
    status,
    outcome: params.outcome,
    startedAt: params.existing?.startedAt ?? params.watchStartedAt,
    heartbeatAt: params.nowIso,
    leaseExpiresAt: new Date(params.nowMs + params.leaseTtlMs).toISOString(),
    lastPollAt: params.nowIso,
    finishedAt: params.terminal
      ? (params.existing?.finishedAt ?? params.nowIso)
      : null,
    stopReason: params.terminal ? params.stopReason : null,
    attempts: (params.existing?.attempts ?? 0) + 1,
    detail: params.detail,
    failedChecks: Object.freeze([...params.failedChecks])
  });
}

/** Projects the additive machine-readable CI outcome carried by `next --json`. */
export function buildCiOutcomeView(
  watch: CiWatch | null,
  fallbackOutcome?: string | null
): CiOutcomeView | undefined {
  if (!watch) {
    return undefined;
  }
  const poll = watch.poll;
  const critique = watch.critique;
  const failedChecks =
    poll?.failedChecks ??
    watch.checks
      .filter(
        (check) => isFailureCiBucket(check.bucket) && !isCritiqueCheckName(check.name)
      )
      .map((check) => check.name);
  return {
    status: watch.status,
    outcome: poll?.outcome ?? fallbackOutcome ?? critique?.outcome ?? null,
    pollJobId: poll?.jobId ?? null,
    pollStatus: poll?.status ?? null,
    critiqueStatus: critique?.status ?? null,
    critiqueOutcome: critique?.outcome ?? null,
    failedChecks: [...failedChecks],
    actionableCritiqueCount: critique?.actionableCount ?? 0,
    skippedCritiqueCount: critique?.skippedCount ?? 0
  };
}

export interface AwaitCiObservation {
  readonly watch: CiWatch;
  readonly prResolution: 'open' | 'missing' | 'terminal' | 'error';
  readonly prState?: 'MERGED' | 'CLOSED';
  readonly prNumber: number | null;
  readonly headSha: string | null;
  readonly failedChecks: readonly CiCheckStatus[];
  readonly actionableEvidence: readonly TriageEvidence[];
  readonly persistedEvidence: readonly TriageEvidence[];
  readonly critiqueActionableCount: number;
  readonly critiqueSkippedCount: number;
  readonly outcome: string;
  readonly terminal: boolean;
  readonly stopReason: string | null;
  readonly warning?: string;
  readonly retryAfterSeconds?: number;
  readonly evidenceEvaluated: boolean;
  readonly pr?: GitHubPullRequestData;
  readonly fetchAttempted?: boolean;
  readonly fetchError?: string | null;
}

export interface ObserveAwaitCiOptions {
  readonly recordPoll?: boolean;
  readonly includeEvidence?: boolean;
  readonly leaseTtlMs?: number;
}

/**
 * Observes the open PR's checks and Critique findings without mutating the
 * PR or advancing the lifecycle. `pollCiTick` is the only caller that passes
 * `recordPoll: true`; `next`/recheck only refresh poll outcome fields.
 */
export async function observeAwaitCi(
  runner: Pick<GetNextActionRunner, 'githubGateway'>,
  ctx: StageDirectiveContext,
  nowMs: number = Date.now(),
  options: ObserveAwaitCiOptions = {}
): Promise<AwaitCiObservation> {
  const sm = ctx.sm;
  const cwd = ctx.cwd;
  const nowIso = new Date(nowMs).toISOString();
  const settings = resolveCiSettings(ctx.config);
  const recordPoll = options.recordPoll === true;
  const includeEvidence = options.includeEvidence !== false;
  const leaseTtlMs =
    options.leaseTtlMs ??
    Math.max(settings.intervalMs * 3, DEFAULT_CI_POLL_LEASE_SECONDS * 1000);
  const issue = ctx.activeIssue ?? sm.issue;
  const existingEvidence = sm.triageEvidence;

  const finalize = (params: {
    readonly watch: CiWatch;
    readonly prResolution: 'open' | 'missing' | 'terminal' | 'error';
    readonly prState?: 'MERGED' | 'CLOSED';
    readonly prNumber: number | null;
    readonly headSha: string | null;
    readonly failedChecks: readonly CiCheckStatus[];
    readonly actionableEvidence: readonly TriageEvidence[];
    readonly persistedEvidence: readonly TriageEvidence[];
    readonly critique: CiCritiqueState;
    readonly critiqueActionableCount: number;
    readonly critiqueSkippedCount: number;
    readonly outcome: string;
    readonly terminal: boolean;
    readonly stopReason: string | null;
    readonly warning?: string;
    readonly retryAfterSeconds?: number;
    readonly evidenceEvaluated: boolean;
    readonly pr?: GitHubPullRequestData;
    readonly fetchAttempted?: boolean;
    readonly fetchError?: string | null;
  }): AwaitCiObservation => {
    const detail =
      params.warning ??
      params.critique.detail ??
      (params.outcome.length > 0 ? `outcome=${params.outcome}` : null);
    const poll = assemblePollState({
      existing: params.watch.poll,
      watchStartedAt: params.watch.startedAt,
      issue,
      headSha: params.headSha,
      terminal: params.terminal,
      outcome: params.outcome,
      nowIso,
      nowMs,
      leaseTtlMs,
      recordPoll,
      stopReason: params.stopReason,
      detail,
      failedChecks: params.failedChecks.map((check) => check.name)
    });
    const watch = cloneWatch(params.watch, {
      critique: params.critique,
      poll
    });
    return {
      watch,
      prResolution: params.prResolution,
      ...(params.prState ? { prState: params.prState } : {}),
      prNumber: params.prNumber,
      headSha: params.headSha,
      failedChecks: params.failedChecks,
      actionableEvidence: params.actionableEvidence,
      persistedEvidence: params.persistedEvidence,
      critiqueActionableCount: params.critiqueActionableCount,
      critiqueSkippedCount: params.critiqueSkippedCount,
      outcome: params.outcome,
      terminal: params.terminal,
      stopReason: params.stopReason,
      ...(params.warning ? { warning: params.warning } : {}),
      ...(params.retryAfterSeconds !== undefined
        ? { retryAfterSeconds: params.retryAfterSeconds }
        : {}),
      evidenceEvaluated: params.evidenceEvaluated,
      ...(params.pr ? { pr: params.pr } : {}),
      ...(params.fetchAttempted !== undefined
        ? { fetchAttempted: params.fetchAttempted }
        : {}),
      ...(params.fetchError !== undefined ? { fetchError: params.fetchError } : {})
    };
  };

  const resolved = await resolvePullRequest(runner.githubGateway, sm, issue, cwd);

  if (resolved.kind === 'error') {
    let watch = ensureWatch(sm.ciWatch, sm.ciWatch?.headSha ?? null, nowIso);
    watch = cloneWatch(watch, { fetchedAt: nowIso, lastError: resolved.message });
    const elapsed = elapsedMs(watch.startedAt, nowMs);
    const pending = hasPendingCiBucket(watch.checks);
    const empty = watch.checks.length === 0;
    if (elapsed >= settings.timeoutMs && (pending || empty)) {
      const timed = terminalWatch(watch, 'timed_out', nowIso, true);
      const timedCritique = makeCritiqueState('timed_out', {
        outcome: 'critique_timed_out',
        detail: 'CI watch timed out before the Critique check completed',
        evaluatedAt: nowIso
      });
      return finalize({
        watch: timed,
        prResolution: 'error',
        prNumber: sm.pullRequest?.number ?? null,
        headSha: timed.headSha,
        failedChecks: [],
        actionableEvidence: [],
        persistedEvidence: existingEvidence,
        critique: timedCritique,
        critiqueActionableCount: 0,
        critiqueSkippedCount: 0,
        outcome: CI_POLL_OUTCOME_TIMED_OUT,
        terminal: true,
        stopReason: 'timeout',
        warning: formatCiTimeoutWarning('timed_out', timed.lastError),
        evidenceEvaluated: false
      });
    }
    return finalize({
      watch,
      prResolution: 'error',
      prNumber: sm.pullRequest?.number ?? null,
      headSha: watch.headSha,
      failedChecks: [],
      actionableEvidence: [],
      persistedEvidence: existingEvidence,
      critique: makeCritiqueState('pending', {
        outcome: 'critique_pending',
        detail: 'PR resolution failed; Critique not evaluated yet',
        evaluatedAt: nowIso
      }),
      critiqueActionableCount: 0,
      critiqueSkippedCount: 0,
      outcome: CI_POLL_OUTCOME_PENDING,
      terminal: false,
      stopReason: null,
      warning: `CI watch could not resolve the pull request: ${resolved.message}`,
      retryAfterSeconds: computeRetrySeconds(watch, nowMs, settings),
      evidenceEvaluated: false
    });
  }

  if (resolved.kind === 'missing') {
    const existing = sm.ciWatch ?? freshWatch(null, nowIso);
    const watch = terminalWatch(existing, 'pr_missing', nowIso, false);
    const critique = makeCritiqueState('unavailable', {
      outcome: 'critique_unavailable',
      detail: 'No delivery pull request exists to inspect Critique findings',
      evaluatedAt: nowIso
    });
    return finalize({
      watch,
      prResolution: 'missing',
      prNumber: null,
      headSha: watch.headSha,
      failedChecks: [],
      actionableEvidence: [],
      persistedEvidence: existingEvidence,
      critique,
      critiqueActionableCount: 0,
      critiqueSkippedCount: 0,
      outcome: CI_POLL_OUTCOME_PR_MISSING,
      terminal: true,
      stopReason: 'pr_terminal',
      evidenceEvaluated: false
    });
  }

  if (resolved.kind === 'terminal') {
    const existing =
      sm.ciWatch ?? freshWatch(resolved.pr.headRefOid ?? null, nowIso);
    const status: CiWatchStatus =
      resolved.state === 'MERGED' ? 'pr_merged' : 'pr_closed';
    const watch = terminalWatch(existing, status, nowIso, false);
    const critique = makeCritiqueState('unavailable', {
      outcome: 'critique_unavailable',
      detail: `Delivery pull request is ${resolved.state}; Critique findings are no longer actionable`,
      evaluatedAt: nowIso
    });
    return finalize({
      watch,
      prResolution: 'terminal',
      prState: resolved.state,
      prNumber: resolved.pr.number ?? null,
      headSha: watch.headSha,
      failedChecks: [],
      actionableEvidence: [],
      persistedEvidence: existingEvidence,
      critique,
      critiqueActionableCount: 0,
      critiqueSkippedCount: 0,
      outcome:
        resolved.state === 'MERGED'
          ? CI_POLL_OUTCOME_PR_MERGED
          : CI_POLL_OUTCOME_PR_CLOSED,
      terminal: true,
      stopReason: 'pr_terminal',
      pr: resolved.pr,
      evidenceEvaluated: false
    });
  }

  const pr = resolved.pr;
  const issueNumber = issue ?? sm.issue;
  const headSha = pr.headRefOid ?? sm.ciWatch?.headSha ?? null;
  let watch = ensureWatch(sm.ciWatch, headSha, nowIso);
  const fetchAttempted = isFetchDue(watch, nowMs, settings.intervalMs);
  if (fetchAttempted) {
    watch = await fetchIntoWatch(runner.githubGateway, watch, pr.number, cwd, nowIso, settings);
  }
  const fetchError = fetchAttempted ? watch.lastError : null;

  const elapsed = elapsedMs(watch.startedAt, nowMs);
  const pending = hasPendingCiBucket(watch.checks);
  const empty = watch.checks.length === 0;
  const timedOutByClock = elapsed >= settings.timeoutMs && (pending || empty);

  if (timedOutByClock) {
    const timed = terminalWatch(watch, 'timed_out', nowIso, true);
    const critique =
      watch.critique?.status === 'completed'
        ? watch.critique
        : makeCritiqueState('timed_out', {
            outcome: 'critique_timed_out',
            checkName: watch.critique?.checkName ?? null,
            runUrl: watch.critique?.runUrl ?? null,
            detail: 'CI watch timed out before the Critique check completed',
            evaluatedAt: nowIso
          });
    return finalize({
      watch: timed,
      prResolution: 'open',
      prNumber: pr.number ?? null,
      headSha,
      failedChecks: [],
      actionableEvidence: [],
      persistedEvidence: existingEvidence,
      critique,
      critiqueActionableCount: 0,
      critiqueSkippedCount: 0,
      outcome: CI_POLL_OUTCOME_TIMED_OUT,
      terminal: true,
      stopReason: 'timeout',
      warning: formatCiTimeoutWarning('timed_out', timed.lastError),
      pr,
      fetchAttempted,
      fetchError,
      evidenceEvaluated: false
    });
  }

  if (pending) {
    return finalize({
      watch,
      prResolution: 'open',
      prNumber: pr.number ?? null,
      headSha,
      failedChecks: [],
      actionableEvidence: [],
      persistedEvidence: existingEvidence,
      critique: makeCritiqueState('pending', {
        outcome: 'critique_pending',
        detail: 'CI checks are still pending; Critique not evaluated yet',
        evaluatedAt: nowIso
      }),
      critiqueActionableCount: 0,
      critiqueSkippedCount: 0,
      outcome: CI_POLL_OUTCOME_PENDING,
      terminal: false,
      stopReason: null,
      retryAfterSeconds: computeRetrySeconds(watch, nowMs, settings),
      pr,
      fetchAttempted,
      fetchError,
      evidenceEvaluated: false
    });
  }

  if (empty) {
    if (watch.lastError === null && elapsed >= settings.graceMs) {
      const none = terminalWatch(watch, 'none', nowIso, false);
      const critique = makeCritiqueState('unavailable', {
        outcome: 'critique_unavailable',
        detail: 'No CI checks and no Critique check are present',
        evaluatedAt: nowIso
      });
      return finalize({
        watch: none,
        prResolution: 'open',
        prNumber: pr.number ?? null,
        headSha,
        failedChecks: [],
        actionableEvidence: [],
        persistedEvidence: existingEvidence,
        critique,
        critiqueActionableCount: 0,
        critiqueSkippedCount: 0,
        outcome: CI_POLL_OUTCOME_NONE,
        terminal: true,
        stopReason: 'no_checks',
        pr,
        fetchAttempted,
        fetchError,
        evidenceEvaluated: false
      });
    }
    const timeToGrace =
      watch.lastError === null ? Math.max(0, settings.graceMs - elapsed) : undefined;
    return finalize({
      watch,
      prResolution: 'open',
      prNumber: pr.number ?? null,
      headSha,
      failedChecks: [],
      actionableEvidence: [],
      persistedEvidence: existingEvidence,
      critique: makeCritiqueState('pending', {
        outcome: 'critique_pending',
        detail: 'Waiting for CI checks to appear',
        evaluatedAt: nowIso
      }),
      critiqueActionableCount: 0,
      critiqueSkippedCount: 0,
      outcome: CI_POLL_OUTCOME_PENDING,
      terminal: false,
      stopReason: null,
      ...(watch.lastError
        ? { warning: `CI check fetch failed: ${watch.lastError}` }
        : {}),
      retryAfterSeconds: computeRetrySeconds(watch, nowMs, settings, timeToGrace),
      pr,
      fetchAttempted,
      fetchError,
      evidenceEvaluated: false
    });
  }

  // All checks are terminal: primary checks decide pass/fail; Critique is
  // classified separately and never counted as a primary CI failure.
  const primaryChecks = watch.checks.filter((check) => !isCritiqueCheckName(check.name));
  const failedPrimary = primaryChecks.filter((check) => isFailureCiBucket(check.bucket));
  const primaryStatus: CiWatchStatus = failedPrimary.length > 0 ? 'failed' : 'passed';
  watch = cloneWatch(watch, {
    status: primaryStatus,
    completedAt: nowIso,
    timedOut: false
  });

  const critiqueInfo = critiqueCheckStatusFor(watch.checks);
  const ciEvidence = buildCiEvidence(
    failedPrimary,
    watch.headSha ?? '',
    issueNumber ?? 0,
    pr.number ?? null,
    nowIso
  );

  const canInspectComments =
    includeEvidence &&
    Boolean(issueNumber) &&
    (critiqueInfo.status === 'completed' || critiqueInfo.status === 'unavailable');

  const detection = canInspectComments
    ? await detectTriageEvidence(
        runner,
        issueNumber as number,
        cwd,
        sm.triageDisposition,
        [...sm.triageEvidence, ...ciEvidence],
        { fetchChecks: false }
      )
    : null;

  const partitionedEvidence = partitionCritiqueEvidence(detection?.evidence ?? []);
  const ciActionable = ciEvidence.filter((evidence) => !declinedCovers(sm, evidence.key));
  const commentActionable = partitionedEvidence.actionable.filter(
    (evidence) => evidence.source !== 'ci-check' && !declinedCovers(sm, evidence.key)
  );
  const actionableEvidence = mergeTriageEvidence(ciActionable, commentActionable);

  const existingFiltered = partitionCritiqueEvidence(sm.triageEvidence).actionable;
  const detectedActionable = partitionCritiqueEvidence(detection?.detected ?? []).actionable;
  const persistedEvidence = mergeTriageEvidence(
    existingFiltered,
    ciEvidence,
    detectedActionable
  );

  const critiqueActionableCount = partitionedEvidence.actionable.filter((evidence) => {
    if (evidence.source !== 'pr-comment') return false;
    const meta = evidence.meta as Record<string, unknown>;
    return meta.critiqueSource === true;
  }).length;
  const critiqueSkippedCount = partitionedEvidence.skipped.length;

  let critique: CiCritiqueState;
  if (critiqueInfo.status === 'completed') {
    critique = makeCritiqueState('completed', {
      outcome:
        critiqueActionableCount > 0 ? 'critique_warnings' : 'critique_clean',
      checkName: critiqueInfo.checkName,
      runUrl: critiqueInfo.runUrl,
      actionableCount: critiqueActionableCount,
      skippedCount: critiqueSkippedCount,
      detail: critiqueInfo.detail,
      evaluatedAt: nowIso
    });
  } else if (critiqueInfo.status === 'failed') {
    critique = makeCritiqueState('failed', {
      outcome: 'critique_failed',
      checkName: critiqueInfo.checkName,
      runUrl: critiqueInfo.runUrl,
      detail: critiqueInfo.detail,
      evaluatedAt: nowIso
    });
  } else if (critiqueInfo.status === 'skipped') {
    critique = makeCritiqueState('skipped', {
      outcome: 'critique_skipped',
      checkName: critiqueInfo.checkName,
      runUrl: critiqueInfo.runUrl,
      detail: critiqueInfo.detail,
      evaluatedAt: nowIso
    });
  } else if (critiqueInfo.status === 'cancelled') {
    critique = makeCritiqueState('cancelled', {
      outcome: 'critique_cancelled',
      checkName: critiqueInfo.checkName,
      runUrl: critiqueInfo.runUrl,
      detail: critiqueInfo.detail,
      evaluatedAt: nowIso
    });
  } else if (critiqueInfo.status === 'pending') {
    critique = makeCritiqueState('pending', {
      outcome: 'critique_pending',
      checkName: critiqueInfo.checkName,
      runUrl: critiqueInfo.runUrl,
      detail: critiqueInfo.detail,
      evaluatedAt: nowIso
    });
  } else {
    critique = makeCritiqueState('unavailable', {
      outcome: 'critique_unavailable',
      checkName: critiqueInfo.checkName,
      runUrl: critiqueInfo.runUrl,
      detail: critiqueInfo.detail,
      evaluatedAt: nowIso
    });
  }

  let outcome: string;
  let stopReason: string | null;
  if (failedPrimary.length > 0) {
    outcome = CI_POLL_OUTCOME_CI_FAILED;
    stopReason = 'ci_failed';
  } else if (critiqueInfo.status === 'failed') {
    outcome = CI_POLL_OUTCOME_CRITIQUE_FAILED;
    stopReason = 'critique_non_success';
  } else if (critiqueInfo.status === 'skipped') {
    outcome = CI_POLL_OUTCOME_CRITIQUE_SKIPPED;
    stopReason = 'critique_non_success';
  } else if (critiqueInfo.status === 'cancelled') {
    outcome = CI_POLL_OUTCOME_CRITIQUE_CANCELLED;
    stopReason = 'critique_non_success';
  } else if (actionableEvidence.length > 0) {
    outcome = CI_POLL_OUTCOME_ACTIONABLE_FEEDBACK;
    stopReason = 'actionable_feedback';
  } else if (critiqueInfo.status === 'unavailable') {
    outcome = CI_POLL_OUTCOME_CRITIQUE_UNAVAILABLE;
    stopReason = 'critique_unavailable';
  } else if (critiqueInfo.status === 'pending') {
    outcome = CI_POLL_OUTCOME_PENDING;
    stopReason = null;
  } else {
    outcome = CI_POLL_OUTCOME_PASSED;
    stopReason = 'checks_passed';
  }
  const terminal = outcome !== CI_POLL_OUTCOME_PENDING;
  const warning =
    critiqueInfo.status === 'unavailable'
      ? NOTE_CI_CRITIQUE_UNAVAILABLE_WARNING
      : undefined;

  return finalize({
    watch,
    prResolution: 'open',
    prNumber: pr.number ?? null,
    headSha,
    failedChecks: failedPrimary,
    actionableEvidence,
    persistedEvidence,
    critique,
    critiqueActionableCount,
    critiqueSkippedCount,
    outcome,
    terminal,
    stopReason,
    ...(warning ? { warning } : {}),
    ...(terminal
      ? {}
      : { retryAfterSeconds: computeRetrySeconds(watch, nowMs, settings) }),
    pr,
    fetchAttempted,
    fetchError,
    evidenceEvaluated: true
  });
}

export async function evaluateAwaitCiGate(
  runner: Pick<GetNextActionRunner, 'planGenerator' | 'githubGateway'>,
  ctx: StageDirectiveContext,
  nowMs: number = Date.now()
): Promise<AwaitCiOutcome> {
  const sm = ctx.sm;
  const settings = resolveCiSettings(ctx.config);
  const observation = await observeAwaitCi(runner, ctx, nowMs, { recordPoll: false });
  const watch = observation.watch;
  const ciOutcome = buildCiOutcomeView(watch, observation.outcome);
  sm.setCiWatch(watch);
  if (observation.evidenceEvaluated) {
    sm.setTriageEvidence(observation.persistedEvidence);
  }
  const attach = (outcome: AwaitCiOutcome): AwaitCiOutcome => ({
    ...outcome,
    ...(ciOutcome ? { ciOutcome } : {})
  });

  if (observation.prResolution === 'error') {
    if (observation.outcome === CI_POLL_OUTCOME_TIMED_OUT) {
      return attach(
        await completeGate(runner, ctx, watch, 'CI watch timed out', {
          warning:
            observation.warning ??
            formatCiTimeoutWarning('timed_out', watch.lastError)
        })
      );
    }
    return attach({
      kind: 'wait',
      retryAfterSeconds:
        observation.retryAfterSeconds ?? computeRetrySeconds(watch, nowMs, settings),
      ...(observation.warning ? { warning: observation.warning } : {})
    });
  }

  if (observation.prResolution === 'missing') {
    const reason = formatCiPrTerminalReason('MISSING');
    return attach(
      await completeGate(runner, ctx, watch, 'Delivery pull request is missing', {
        reason
      })
    );
  }

  if (observation.prResolution === 'terminal') {
    if (observation.prState === 'MERGED' && observation.pr) {
      updateRecordedPrMerged(sm, observation.pr);
    }
    const reason = formatCiPrTerminalReason(observation.prState ?? 'CLOSED');
    return attach(await completeGate(runner, ctx, watch, reason, { reason }));
  }

  if (observation.outcome === CI_POLL_OUTCOME_TIMED_OUT) {
    return attach(
      await completeGate(runner, ctx, watch, 'CI watch timed out', {
        warning: formatCiTimeoutWarning('timed_out', watch.lastError)
      })
    );
  }

  if (observation.outcome === CI_POLL_OUTCOME_PENDING) {
    return attach({
      kind: 'wait',
      retryAfterSeconds:
        observation.retryAfterSeconds ?? computeRetrySeconds(watch, nowMs, settings),
      ...(observation.warning ? { warning: observation.warning } : {})
    });
  }

  if (observation.outcome === CI_POLL_OUTCOME_NONE) {
    return attach(
      await completeGate(runner, ctx, watch, NOTE_CI_NO_EVIDENCE_COMPLETED, {
        ...(observation.warning ? { warning: observation.warning } : {})
      })
    );
  }

  const critique = watch.critique;
  const actionable = observation.actionableEvidence;
  const isCritiqueNonSuccess =
    critique !== null &&
    (critique.status === 'failed' ||
      critique.status === 'skipped' ||
      critique.status === 'cancelled');
  if (isCritiqueNonSuccess && actionable.length === 0) {
    const title =
      critique!.status === 'failed'
        ? NOTE_CI_CRITIQUE_FAILED_TITLE
        : critique!.status === 'skipped'
          ? NOTE_CI_CRITIQUE_SKIPPED_TITLE
          : NOTE_CI_CRITIQUE_CANCELLED_TITLE;
    const description = formatCiCritiqueOutcomeDescription(
      critique!.status,
      critique!.outcome,
      critique!.detail
    );
    const humanSummary = `Waiting on you to decide TRIAGE entry for the non-successful Critique run. ${description}`;
    sm.pauseAtGate(GATE_AWAIT_CI);
    updateSummaryForCi(runner, ctx, watch, false);
    return attach({
      kind: 'human_gate',
      title,
      description,
      humanSummary,
      changed: true
    });
  }

  if (actionable.length === 0) {
    const unavailableWarning =
      watch.critique?.status === 'unavailable'
        ? (observation.warning ?? NOTE_CI_CRITIQUE_UNAVAILABLE_WARNING)
        : undefined;
    return attach(
      await completeGate(runner, ctx, watch, NOTE_CI_NO_EVIDENCE_COMPLETED, {
        ...(unavailableWarning ? { warning: unavailableWarning } : {})
      })
    );
  }

  sm.setTriagePayload(actionable.map((evidence) => evidence.summary).join('\n'));
  const critiqueSummary =
    watch.critique && watch.critique.status === 'completed'
      ? formatCiCritiqueWarningSummary(
          watch.critique.actionableCount,
          watch.critique.skippedCount
        )
      : '';

  if (sm.mode === MODE_YOLO) {
    sm.setTriageEntry(
      new TriageEntry({
        decision: 'accepted',
        evidenceKeys: actionable.map((evidence) => evidence.key),
        recordedAt: new Date(nowMs).toISOString()
      })
    );
    if (sm.currentStage === STAGE_AWAIT_CI) {
      sm.transition(STAGE_TRIAGE, {
        note: NOTE_PAUSED_TRIAGE_GATE,
        prNumber: observation.prNumber,
        commentsCount: actionable.filter((evidence) => evidence.source === 'pr-comment')
          .length
      });
    }
    sm.pauseAtGate(GATE_TRIAGE);
    updateSummaryForCi(runner, ctx, watch, false);
    return attach({
      kind: 'triage',
      prNumber: observation.prNumber,
      headSha: watch.headSha,
      changed: true
    });
  }

  const gate = buildGateOutcome(sm, actionable);
  updateSummaryForCi(runner, ctx, watch, false);
  return attach({
    ...gate,
    prNumber: observation.prNumber,
    ...(critiqueSummary
      ? {
          description: `${gate.description} ${critiqueSummary}`,
          humanSummary: `${gate.humanSummary} ${critiqueSummary}`
        }
      : {})
  });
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

  const nowIso = new Date(nowMs).toISOString();
  const observation = await observeAwaitCi(runner, ctx, nowMs, { recordPoll: false });
  const watch = observation.watch;

  if (observation.prResolution === 'error' || observation.prResolution === 'missing') {
    return null;
  }
  if (observation.prResolution === 'terminal') {
    if (observation.prState === 'MERGED' && observation.pr) {
      updateRecordedPrMerged(sm, observation.pr);
    }
    const status: CiWatchStatus =
      observation.prState === 'MERGED' ? 'pr_merged' : 'pr_closed';
    const terminal = terminalWatch(existing, status, nowIso, false);
    sm.setCiWatch(terminal);
    return { kind: 'unchanged', changed: true };
  }
  if (observation.fetchAttempted && observation.fetchError) {
    // Offline/failure: keep the recorded watch unchanged.
    return null;
  }

  if (hasPendingCiBucket(watch.checks) || watch.checks.length === 0) {
    const changed = JSON.stringify(existing.toJSON()) !== JSON.stringify(watch.toJSON());
    if (changed) {
      sm.setCiWatch(watch);
    }
    return changed ? { kind: 'unchanged', changed: true } : null;
  }

  sm.setCiWatch(watch);
  if (observation.evidenceEvaluated) {
    sm.setTriageEvidence(observation.persistedEvidence);
  }
  const actionable = observation.actionableEvidence;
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
      prNumber: observation.prNumber,
      commentsCount: actionable.filter((evidence) => evidence.source === 'pr-comment').length
    });
    sm.pauseAtGate(GATE_TRIAGE);
    updateSummaryForCi(runner, ctx, watch, false);
    return {
      kind: 'triage',
      prNumber: observation.prNumber,
      headSha: watch.headSha,
      changed: true
    };
  }

  const gate = buildGateOutcome(sm, actionable);
  updateSummaryForCi(runner, ctx, watch, false);
  return { ...gate, prNumber: observation.prNumber };
}
