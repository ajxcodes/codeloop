/**
 * codeloop - AWAIT_CI durable background polling engine (issue #601).
 *
 * `ensureAwaitCiPoller` starts/ensures one detached worker for the active
 * watch, `pollCiTick` performs one observation-only tick (incrementing
 * attempts/heartbeat and saving the checkpoint), and `runCiPollLoop` is the
 * long-lived worker loop guarded by a lock lease. None of these transition a
 * stage, pause a gate, or mutate the pull request.
 */

import {
  CiPollState,
  CiWatch,
  DEFAULT_CI_POLL_LEASE_SECONDS,
  StateMachine,
  STAGE_AWAIT_CI,
  ciPollJobId
} from '../domain';
import type {
  CiPollerPort,
  CodeLoopConfig,
  ConfigRepository,
  GitHubGateway,
  PlanGeneratorPort,
  StateRepository
} from '../ports';
import { observeAwaitCi, resolveCiSettings } from './await-ci';
import type { StageDirectiveContext } from './get-next-action/types';

const TERMINAL_POLL_STATUSES: readonly string[] = Object.freeze([
  'completed',
  'timed_out',
  'stopped'
]);

function isTerminalPollStatus(status: string | null | undefined): boolean {
  return typeof status === 'string' && TERMINAL_POLL_STATUSES.includes(status);
}

export interface EnsureAwaitCiPollerInput {
  readonly sm: StateMachine;
  readonly issue: number | null;
  readonly workspaceDir: string;
  readonly configPath?: string | null;
  readonly nowMs: number;
  readonly leaseTtlMs?: number;
  readonly intervalMs?: number;
}

export interface EnsureAwaitCiPollerResult {
  readonly ensured: boolean;
  readonly started: boolean;
  readonly alreadyRunning: boolean;
  readonly changed: boolean;
  readonly jobId: string | null;
  readonly error?: string;
}

/** Ensures one background poller exists for the active AWAIT_CI watch. */
export async function ensureAwaitCiPoller(
  poller: CiPollerPort | undefined,
  input: EnsureAwaitCiPollerInput
): Promise<EnsureAwaitCiPollerResult> {
  if (!poller) {
    return {
      ensured: false,
      started: false,
      alreadyRunning: false,
      changed: false,
      jobId: null
    };
  }
  const { sm, workspaceDir, nowMs } = input;
  const issue = input.issue ?? sm.issue;
  if (!issue || !Number.isInteger(issue) || issue <= 0) {
    return {
      ensured: false,
      started: false,
      alreadyRunning: false,
      changed: false,
      jobId: null
    };
  }
  if (sm.currentStage !== STAGE_AWAIT_CI) {
    return {
      ensured: false,
      started: false,
      alreadyRunning: false,
      changed: false,
      jobId: null
    };
  }
  const watch = sm.ciWatch;
  if (!watch || watch.status !== 'pending') {
    return {
      ensured: false,
      started: false,
      alreadyRunning: false,
      changed: false,
      jobId: watch?.poll?.jobId ?? null
    };
  }
  if (watch.poll && isTerminalPollStatus(watch.poll.status)) {
    return {
      ensured: false,
      started: false,
      alreadyRunning: false,
      changed: false,
      jobId: watch.poll.jobId
    };
  }

  const jobId = watch.poll?.jobId ?? ciPollJobId(issue, watch.headSha);
  const nowIso = new Date(nowMs).toISOString();
  const intervalMs =
    typeof input.intervalMs === 'number' && input.intervalMs > 0
      ? input.intervalMs
      : 30_000;
  const leaseTtlMs =
    input.leaseTtlMs ??
    Math.max(intervalMs * 3, DEFAULT_CI_POLL_LEASE_SECONDS * 1000);

  let result;
  try {
    result = await Promise.resolve(
      poller.ensurePoller({
        workspaceDir,
        issue,
        jobId,
        configPath: input.configPath ?? null,
        nowIso,
        leaseTtlMs
      })
    );
  } catch (err: unknown) {
    return {
      ensured: false,
      started: false,
      alreadyRunning: false,
      changed: false,
      jobId,
      error: err instanceof Error ? err.message : String(err)
    };
  }

  if (result.skippedForTest) {
    return {
      ensured: false,
      started: false,
      alreadyRunning: false,
      changed: false,
      jobId
    };
  }

  const existingPoll = watch.poll;
  const nextPoll: CiPollState = Object.freeze({
    jobId: existingPoll?.jobId ?? result.ownerJobId ?? jobId,
    status: 'running',
    outcome: 'pending',
    startedAt: existingPoll?.startedAt ?? watch.startedAt,
    heartbeatAt: nowIso,
    leaseExpiresAt: new Date(nowMs + leaseTtlMs).toISOString(),
    lastPollAt: existingPoll?.lastPollAt ?? null,
    finishedAt: null,
    stopReason: null,
    attempts: existingPoll?.attempts ?? 0,
    detail: existingPoll?.detail ?? null,
    failedChecks: []
  });
  const updated = new CiWatch({
    headSha: watch.headSha,
    status: watch.status,
    checks: watch.checks,
    startedAt: watch.startedAt,
    completedAt: watch.completedAt,
    timedOut: watch.timedOut,
    fetchedAt: watch.fetchedAt,
    lastError: watch.lastError,
    critique: watch.critique,
    poll: nextPoll
  });
  sm.setCiWatch(updated);

  return {
    ensured: true,
    started: result.started,
    alreadyRunning: result.alreadyRunning,
    changed: true,
    jobId: nextPoll.jobId
  };
}

export interface PollCiTickDeps {
  readonly stateRepo: StateRepository;
  readonly configRepo: ConfigRepository;
  readonly githubGateway?: GitHubGateway;
  readonly planGenerator?: PlanGeneratorPort;
}

export interface PollCiTickContext {
  readonly workspaceDir: string;
  readonly configPath?: string | null;
  readonly issue?: number | null;
  readonly nowMs?: number;
  readonly leaseTtlMs?: number;
  readonly config?: CodeLoopConfig;
}

export interface CiPollTickResult {
  readonly changed: boolean;
  readonly terminal: boolean;
  readonly outcome: string | null;
  readonly pollStatus: string | null;
  readonly pollOutcome: string | null;
  readonly critiqueStatus: string | null;
  readonly critiqueOutcome: string | null;
  readonly stopReason: string | null;
  readonly failedChecks: readonly string[];
  readonly actionableCount: number;
  readonly skippedCount: number;
  readonly retryAfterSeconds?: number;
  readonly warning?: string;
  readonly jobId: string | null;
  readonly attempts: number;
}

function notApplicableTick(): CiPollTickResult {
  return {
    changed: false,
    terminal: true,
    outcome: null,
    pollStatus: null,
    pollOutcome: null,
    critiqueStatus: null,
    critiqueOutcome: null,
    stopReason: 'not_applicable',
    failedChecks: [],
    actionableCount: 0,
    skippedCount: 0,
    jobId: null,
    attempts: 0
  };
}

function terminalTickFromWatch(watch: CiWatch): CiPollTickResult {
  const poll = watch.poll;
  const critique = watch.critique;
  return {
    changed: false,
    terminal: true,
    outcome: poll?.outcome ?? null,
    pollStatus: poll?.status ?? null,
    pollOutcome: poll?.outcome ?? null,
    critiqueStatus: critique?.status ?? null,
    critiqueOutcome: critique?.outcome ?? null,
    stopReason: poll?.stopReason ?? 'terminal',
    failedChecks: poll?.failedChecks ? [...poll.failedChecks] : [],
    actionableCount: critique?.actionableCount ?? 0,
    skippedCount: critique?.skippedCount ?? 0,
    jobId: poll?.jobId ?? null,
    attempts: poll?.attempts ?? 0
  };
}

/** Executes one observation-only AWAIT_CI poll tick and persists the watch. */
export async function pollCiTick(
  deps: PollCiTickDeps,
  ctx: PollCiTickContext
): Promise<CiPollTickResult> {
  const snapshot = await deps.stateRepo.load();
  if (!snapshot) {
    return notApplicableTick();
  }
  let sm: StateMachine;
  try {
    sm = StateMachine.fromSnapshot(snapshot);
  } catch {
    return notApplicableTick();
  }
  if (sm.currentStage !== STAGE_AWAIT_CI) {
    return notApplicableTick();
  }
  const issue = sm.issue ?? ctx.issue ?? null;
  if (!issue || !Number.isInteger(issue) || issue <= 0) {
    return notApplicableTick();
  }
  if (sm.ciWatch?.poll && isTerminalPollStatus(sm.ciWatch.poll.status)) {
    return terminalTickFromWatch(sm.ciWatch);
  }

  const config =
    ctx.config ??
    deps.configRepo.loadConfig({
      customPath: ctx.configPath ?? null,
      cwd: ctx.workspaceDir
    });
  const settings = resolveCiSettings(config);
  const nowMs = ctx.nowMs ?? Date.now();
  const leaseTtlMs =
    ctx.leaseTtlMs ??
    Math.max(settings.intervalMs * 3, DEFAULT_CI_POLL_LEASE_SECONDS * 1000);

  const stageCtx: StageDirectiveContext = {
    sm,
    config,
    cwd: ctx.workspaceDir,
    activeIssue: issue,
    baseBranch: sm.baseBranch || 'main',
    taskBranch: sm.worktree?.branch ?? null,
    worktreePath: sm.worktree?.worktreePath ?? null,
    writesEnabled: true,
    wouldWrite: []
  };

  const observation = await observeAwaitCi(
    { githubGateway: deps.githubGateway },
    stageCtx,
    nowMs,
    { recordPoll: true, leaseTtlMs }
  );
  sm.setCiWatch(observation.watch);
  if (observation.evidenceEvaluated) {
    sm.setTriageEvidence(observation.persistedEvidence);
  }
  await deps.stateRepo.save(sm.toSnapshot());

  const poll = observation.watch.poll;
  const critique = observation.watch.critique;
  return {
    changed: true,
    terminal: observation.terminal,
    outcome: poll?.outcome ?? observation.outcome,
    pollStatus: poll?.status ?? null,
    pollOutcome: poll?.outcome ?? null,
    critiqueStatus: critique?.status ?? null,
    critiqueOutcome: critique?.outcome ?? null,
    stopReason: poll?.stopReason ?? observation.stopReason,
    failedChecks: poll?.failedChecks
      ? [...poll.failedChecks]
      : observation.failedChecks.map((check) => check.name),
    actionableCount:
      critique?.actionableCount ?? observation.critiqueActionableCount,
    skippedCount: critique?.skippedCount ?? observation.critiqueSkippedCount,
    ...(observation.retryAfterSeconds !== undefined
      ? { retryAfterSeconds: observation.retryAfterSeconds }
      : {}),
    ...(observation.warning ? { warning: observation.warning } : {}),
    jobId: poll?.jobId ?? null,
    attempts: poll?.attempts ?? 0
  };
}

export interface RunCiPollLoopDeps extends PollCiTickDeps {
  readonly ciPoller: CiPollerPort;
}

export interface RunCiPollLoopContext {
  readonly workspaceDir: string;
  readonly configPath?: string | null;
  readonly issue: number;
  readonly intervalMs?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly maxTicks?: number;
  readonly leaseTtlMs?: number;
}

export interface RunCiPollLoopResult {
  readonly reason:
    | 'terminal'
    | 'duplicate_worker'
    | 'lock_lost'
    | 'not_applicable'
    | 'max_ticks'
    | 'error';
  readonly outcome?: string;
  readonly ticks: number;
}

function computePollWaitMs(
  watch: CiWatch | null,
  settings: { readonly intervalMs: number; readonly timeoutMs: number },
  nowMs: number,
  intervalOverride?: number
): number {
  const intervalMs =
    typeof intervalOverride === 'number' && intervalOverride > 0
      ? intervalOverride
      : settings.intervalMs;
  let fetchWait = intervalMs;
  if (watch?.fetchedAt) {
    const fetchedAtMs = Date.parse(watch.fetchedAt);
    if (!Number.isNaN(fetchedAtMs)) {
      fetchWait = Math.max(0, intervalMs - Math.max(0, nowMs - fetchedAtMs));
    }
  }
  const startedAtMs = watch ? Date.parse(watch.startedAt) : Number.NaN;
  const elapsed = Number.isNaN(startedAtMs) ? 0 : Math.max(0, nowMs - startedAtMs);
  const timeToTimeout = Math.max(0, settings.timeoutMs - elapsed);
  const cap = timeToTimeout > 0 ? timeToTimeout : 1000;
  const desired = fetchWait > 0 ? fetchWait : intervalMs;
  return Math.max(1000, Math.min(desired, cap));
}

/** Long-lived detached worker loop guarded by the poller lock lease. */
export async function runCiPollLoop(
  deps: RunCiPollLoopDeps,
  ctx: RunCiPollLoopContext
): Promise<RunCiPollLoopResult> {
  const issue = ctx.issue;
  if (!issue || !Number.isInteger(issue) || issue <= 0) {
    return { reason: 'not_applicable', ticks: 0 };
  }
  const initial = await deps.stateRepo.load();
  if (!initial) {
    return { reason: 'not_applicable', ticks: 0 };
  }
  let smInitial: StateMachine;
  try {
    smInitial = StateMachine.fromSnapshot(initial);
  } catch {
    return { reason: 'not_applicable', ticks: 0 };
  }
  if (smInitial.currentStage !== STAGE_AWAIT_CI) {
    return { reason: 'not_applicable', ticks: 0 };
  }
  if (smInitial.ciWatch?.poll && isTerminalPollStatus(smInitial.ciWatch.poll.status)) {
    return {
      reason: 'terminal',
      ...(smInitial.ciWatch.poll.outcome
        ? { outcome: smInitial.ciWatch.poll.outcome }
        : {}),
      ticks: 0
    };
  }

  const config = deps.configRepo.loadConfig({
    customPath: ctx.configPath ?? null,
    cwd: ctx.workspaceDir
  });
  const settings = resolveCiSettings(config);
  const now = ctx.now ?? Date.now;
  const sleep =
    ctx.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const leaseTtlMs =
    ctx.leaseTtlMs ??
    Math.max(
      (ctx.intervalMs ?? settings.intervalMs) * 3,
      DEFAULT_CI_POLL_LEASE_SECONDS * 1000
    );
  const jobId =
    smInitial.ciWatch?.poll?.jobId ??
    ciPollJobId(issue, smInitial.ciWatch?.headSha ?? null);

  const claim = await deps.ciPoller.claimWorker({
    workspaceDir: ctx.workspaceDir,
    issue,
    jobId,
    nowIso: new Date(now()).toISOString(),
    leaseTtlMs
  });
  if (!claim.claimed) {
    return { reason: 'duplicate_worker', ticks: 0 };
  }

  let reason: RunCiPollLoopResult['reason'];
  let outcome: string | undefined;
  let ticks = 0;
  try {
    while (true) {
      const snapshot = await deps.stateRepo.load();
      if (!snapshot) {
        reason = 'not_applicable';
        break;
      }
      const smNow = StateMachine.fromSnapshot(snapshot);
      if (smNow.currentStage !== STAGE_AWAIT_CI) {
        reason = 'not_applicable';
        break;
      }
      if (smNow.ciWatch?.poll && isTerminalPollStatus(smNow.ciWatch.poll.status)) {
        reason = 'terminal';
        outcome = smNow.ciWatch.poll.outcome ?? undefined;
        break;
      }
      const waitMs = computePollWaitMs(smNow.ciWatch, settings, now(), ctx.intervalMs);
      await sleep(waitMs);
      const tick = await pollCiTick(
        {
          stateRepo: deps.stateRepo,
          configRepo: deps.configRepo,
          githubGateway: deps.githubGateway,
          planGenerator: deps.planGenerator
        },
        {
          workspaceDir: ctx.workspaceDir,
          configPath: ctx.configPath ?? null,
          issue,
          nowMs: now(),
          leaseTtlMs,
          config
        }
      );
      ticks += 1;
      if (tick.stopReason === 'not_applicable') {
        reason = 'not_applicable';
        break;
      }
      if (tick.terminal) {
        reason = 'terminal';
        outcome = tick.outcome ?? undefined;
        break;
      }
      const renewed = await deps.ciPoller.renewWorker({
        workspaceDir: ctx.workspaceDir,
        issue,
        jobId,
        nowIso: new Date(now()).toISOString(),
        leaseTtlMs
      });
      if (!renewed) {
        reason = 'lock_lost';
        break;
      }
      if (ctx.maxTicks !== undefined && ticks >= ctx.maxTicks) {
        reason = 'max_ticks';
        break;
      }
    }
  } catch {
    reason = 'error';
  } finally {
    await Promise.resolve(
      deps.ciPoller.releaseWorker({
        workspaceDir: ctx.workspaceDir,
        issue,
        jobId
      })
    );
  }
  return {
    reason,
    ...(outcome !== undefined ? { outcome } : {}),
    ticks
  };
}
