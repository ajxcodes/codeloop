/**
 * codeloop - SwarmCoordinatorUseCase (issue #612)
 *
 * Concurrent multi-issue coordinator: resolves a milestone's dependency-ready
 * issues, leases and dispatches up to N workers into isolated worktrees,
 * heartbeats pending leases, reclaims expired leases, aggregates per-issue
 * #604 ledgers into the shared fleet budget, and appends schema-v1 events.
 */

import {
  DEFAULT_CB_MAX_LEASE_ABANDONS,
  STAGE_INITIALIZED,
  SecretRedactor,
  StageLease,
  SwarmIssueWorkerRecord,
  SwarmOrchestrationError,
  SwarmRunCheckpoint,
  ValidationError,
  computeSwarmSchedule,
  errorMessage,
  extractIssueDependencies,
  resolveSwarmExecutionConfig,
  swarmRunKey,
  type LedgerEventType,
  type ResolvedSwarmExecutionConfig,
  type StateMachineSnapshot,
  type SwarmBlockedIssue,
  type SwarmExecutionMode,
  type SwarmScheduleDecision
} from '../../domain';
import type {
  GitHubGateway,
  GitHubIssueData,
  StateRepository
} from '../../ports';
import {
  SWARM_ACTOR_CLI,
  SWARM_EVENT_FLEET_BUDGET_EXCEEDED,
  SWARM_EVENT_ISSUE_COMPLETED,
  SWARM_EVENT_ISSUE_DISPATCHED,
  SWARM_EVENT_ISSUE_FAILED,
  SWARM_EVENT_LEASE_ACQUIRED,
  SWARM_EVENT_LEASE_HEARTBEAT,
  SWARM_EVENT_LEASE_RECLAIMED,
  SWARM_EVENT_LEASE_RELEASED,
  SWARM_EVENT_RUN_STARTED,
  SWARM_EVENT_RUN_STOPPED,
  SWARM_EXECUTION_MODES,
  SWARM_ROLE_WORKER,
  SWARM_STOP_CODES
} from '../../domain/value-objects/swarm-constants';
import { aggregateFleetBudget, cumulativeTokensFromTaskSnapshot } from './swarm-budget';
import type {
  SwarmCoordinatorDependencies,
  SwarmDispatchDescriptor,
  SwarmRunParams,
  SwarmRunResult,
  SwarmWorkerRequest
} from './types';

interface ResolvedMilestone {
  readonly number: number | null;
  readonly title: string;
}

interface QueueIssue {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly state?: string;
  readonly dependsOn: readonly number[];
}

interface SelectedLaunch {
  readonly issue: number;
  readonly meta: QueueIssue;
  readonly attempt: number;
  readonly lease: StageLease;
  readonly record: SwarmIssueWorkerRecord;
  readonly snapshot: StateMachineSnapshot | null;
  readonly request: SwarmWorkerRequest;
}

type FinalTick = {
  readonly kind: 'final';
  readonly result: SwarmRunResult;
};

type LaunchTick = {
  readonly kind: 'launch';
  readonly run: SwarmRunCheckpoint;
  readonly records: Map<number, SwarmIssueWorkerRecord>;
  readonly snapshots: Map<number, StateMachineSnapshot | null>;
  readonly schedule: SwarmScheduleDecision;
  readonly selected: readonly SelectedLaunch[];
  readonly aggregate: ReturnType<typeof aggregateFleetBudget>;
  readonly stoppedResult: SwarmRunResult;
};

type TickResult = FinalTick | LaunchTick;

function findMeta(queue: readonly QueueIssue[], issue: number): QueueIssue {
  const found = queue.find((entry) => entry.number === issue);
  if (!found) {
    throw new SwarmOrchestrationError(
      SWARM_STOP_CODES.INVALID_STATE,
      `Queue issue #${issue} is missing from the resolved milestone queue.`
    );
  }
  return found;
}

export class SwarmCoordinatorUseCase {
  private readonly deps: SwarmCoordinatorDependencies;
  private readonly now: () => Date;

  constructor(deps: SwarmCoordinatorDependencies) {
    this.deps = deps;
    this.now = deps.now ?? (() => new Date());
  }

  public async execute(params: SwarmRunParams = {}): Promise<SwarmRunResult> {
    const dryRun = params.dryRun === true;
    const workspaceDir = params.workspaceDir || process.cwd();

    const rawConfig = this.deps.configRepo.loadConfig({
      customPath: params.configPath ?? null,
      cwd: workspaceDir
    });
    const resolved = resolveSwarmExecutionConfig({
      phase: rawConfig.phase,
      circuitBreakers: rawConfig.circuitBreakers
    });
    const mode = this.resolveMode(params.mode, resolved);
    const maxLeaseAbandons =
      typeof rawConfig.circuitBreakers?.maxLeaseAbandons === 'number' &&
      Number.isFinite(rawConfig.circuitBreakers.maxLeaseAbandons) &&
      rawConfig.circuitBreakers.maxLeaseAbandons > 0
        ? rawConfig.circuitBreakers.maxLeaseAbandons
        : DEFAULT_CB_MAX_LEASE_ABANDONS;

    const milestoneArg = (params.milestone ?? '').trim();
    if (milestoneArg.length === 0) {
      throw new SwarmOrchestrationError(
        SWARM_STOP_CODES.MILESTONE_MISSING,
        'A milestone title or number is required for swarm orchestration.'
      );
    }
    const milestone = await this.resolveMilestone(milestoneArg, workspaceDir);
    const milestoneIssues = await this.listMilestoneIssues(milestone.title, workspaceDir);
    const queue = await this.buildQueue({
      milestone,
      milestoneIssues,
      queueOrder: params.queueOrder,
      workspaceDir
    });
    const queueOrder = queue.map((issue) => issue.number);
    const runKey = swarmRunKey(milestone, params.phaseId ?? null);
    const artifacts = this.deps.artifactsFactory.create(workspaceDir, resolved, runKey);
    const runRepo = artifacts.runRepository;
    const eventStream = artifacts.eventStream;
    const baseBranch =
      params.baseBranch ?? rawConfig.git?.baseBranch ?? 'main';
    const collectorBranch = params.collectorBranch ?? null;

    const emit = (
      type: LedgerEventType,
      stage: string,
      payload: Record<string, unknown>,
      ts: string
    ): void => {
      if (dryRun) return;
      eventStream.append({
        type,
        actor: SWARM_ACTOR_CLI,
        stage,
        payload: SecretRedactor.redactValue(payload) as Record<string, unknown>,
        ts
      });
    };

    const taskRepoFor = (issue: number): StateRepository => {
      const repo = this.deps.stateRepo;
      if (typeof repo.forIssue === 'function') {
        try {
          return repo.forIssue(issue);
        } catch {
          return repo;
        }
      }
      return repo;
    };
    const loadSnapshot = async (issue: number): Promise<StateMachineSnapshot | null> => {
      const repo = taskRepoFor(issue);
      return await Promise.resolve(repo.load());
    };

    const summarize = (
      records: Map<number, SwarmIssueWorkerRecord>,
      schedule: SwarmScheduleDecision | null
    ): {
      active: readonly number[];
      completed: readonly number[];
      blocked: readonly SwarmBlockedIssue[];
    } => {
      const active = queueOrder.filter((issue) => {
        const status = records.get(issue)?.status;
        return status === 'ACTIVE' || status === 'DISPATCHED';
      });
      const completed = queueOrder.filter((issue) => {
        const status = records.get(issue)?.status;
        const meta = queue.find((entry) => entry.number === issue);
        const closed = ['CLOSED', 'MERGED', 'SYNCED'].includes(
          (meta?.state ?? '').toUpperCase()
        );
        return closed || status === 'COMPLETED' || status === 'MERGED' || status === 'SYNCED';
      });
      if (schedule) {
        return { active, completed, blocked: schedule.blocked };
      }
      const blocked: SwarmBlockedIssue[] = [];
      for (const issue of queueOrder) {
        const record = records.get(issue);
        if (record?.status === 'BLOCKED') {
          blocked.push(
            Object.freeze({
              issue,
              reasons: Object.freeze(['capacity'] as const),
              reason: 'capacity' as const
            })
          );
        }
      }
      return { active, completed, blocked };
    };

    const buildResult = (input: {
      readonly run: SwarmRunCheckpoint;
      readonly aggregate: ReturnType<typeof aggregateFleetBudget>;
      readonly records: Map<number, SwarmIssueWorkerRecord>;
      readonly schedule: SwarmScheduleDecision | null;
      readonly dispatched: readonly SwarmDispatchDescriptor[];
      readonly wouldDispatch: readonly number[];
      readonly wouldWrite: readonly string[];
    }): SwarmRunResult => {
      const summary = summarize(input.records, input.schedule);
      const activeSlots = input.records
        ? [...input.records.values()].filter(
            (record) => record.status === 'ACTIVE' || record.status === 'DISPATCHED'
          ).length
        : 0;
      const capacity = input.schedule
        ? input.schedule.effectiveCapacity
        : Math.max(
            0,
            Math.min(
              mode === 'serial' ? 1 : resolved.maxConcurrentIssues,
              Math.max(0, resolved.maxConcurrentSubagents - activeSlots)
            )
          );
      return {
        dryRun,
        runKey,
        phaseId: params.phaseId ?? null,
        milestone: { number: milestone.number, title: milestone.title },
        mode,
        capacity,
        queueOrder,
        active: summary.active,
        completed: summary.completed,
        blocked: summary.blocked,
        dispatched: input.dispatched,
        budget: {
          tokenBudget: resolved.tokenBudget,
          spentTokens: input.aggregate.total,
          threshold: resolved.tokenBudget,
          exceeded: input.aggregate.exceeded,
          action: resolved.onBudgetExhausted,
          message: input.aggregate.message
        },
        mergeCandidate: input.schedule?.serializedMergeCandidate ?? null,
        mergeReady: input.schedule?.mergeReady === true,
        stop: input.run.stop,
        eventsFile: artifacts.eventsFilePath,
        checkpointPath: runRepo.getRunPath(runKey),
        wouldDispatch: input.wouldDispatch,
        wouldWrite: input.wouldWrite
      };
    };

    const tick = async (): Promise<TickResult> => {
      const tickNow = this.now();
      const tickIso = tickNow.toISOString();
      let run = runRepo.loadRun(runKey);
      let startedNew = false;
      if (!run) {
        run = SwarmRunCheckpoint.initial({
          runKey,
          milestone,
          mode,
          collectorBranch,
          baseBranch,
          queueOrder,
          tokenBudget: resolved.tokenBudget,
          now: tickNow
        });
        startedNew = true;
      }

      const records = new Map<number, SwarmIssueWorkerRecord>();
      for (const record of runRepo.listIssues(runKey)) {
        records.set(record.issue, record);
      }
      const snapshots = new Map<number, StateMachineSnapshot | null>();
      for (const issue of queue) {
        snapshots.set(issue.number, await loadSnapshot(issue.number));
      }

      if (startedNew) {
        if (!dryRun) {
          runRepo.saveRun(run);
        }
        emit(
          SWARM_EVENT_RUN_STARTED,
          'UNKNOWN',
          {
            runKey,
            milestone: { number: milestone.number, title: milestone.title },
            mode,
            queueOrder,
            maxConcurrentIssues: resolved.maxConcurrentIssues,
            maxConcurrentSubagents: resolved.maxConcurrentSubagents
          },
          tickIso
        );
      }

      // Reconcile closed issues and task completion of issues already tracked
      // by this swarm run into COMPLETED records. A fresh swarm run over an
      // OPEN issue must still dispatch even when a stale local task checkpoint
      // says COMPLETED (e.g. after a complete lifecycle regression run).
      const redispatchedCompleted = new Set<number>();
      for (const issue of queue) {
        const snapshot = snapshots.get(issue.number) ?? null;
        const closed = ['CLOSED', 'MERGED', 'SYNCED'].includes(
          (issue.state ?? '').toUpperCase()
        );
        const taskCompleted = snapshot?.currentStage === 'COMPLETED';
        const trackedByRun = records.has(issue.number);
        if (!closed && !(taskCompleted && trackedByRun)) {
          if (taskCompleted) redispatchedCompleted.add(issue.number);
          continue;
        }
        let record = records.get(issue.number) ?? null;
        if (!record) {
          record = SwarmIssueWorkerRecord.initial({
            runKey,
            issue: issue.number,
            dependsOn: issue.dependsOn,
            workerCheckpointPath: runRepo.getIssuePath(runKey, issue.number),
            now: tickNow
          });
        }
        let next = record;
        const stage = snapshot?.currentStage ?? 'UNKNOWN';
        if (next.lease) {
          const released = next.lease;
          next = next.withPatch({ lease: null }, tickNow);
          emit(
            SWARM_EVENT_LEASE_RELEASED,
            stage,
            { runKey, issue: issue.number, releasedLease: { ...released } },
            tickIso
          );
        }
        const wasCompleted = next.status === 'COMPLETED';
        if (!wasCompleted) {
          next = next.withStatus('COMPLETED', tickNow);
          emit(
            SWARM_EVENT_ISSUE_COMPLETED,
            stage,
            { runKey, issue: issue.number, status: 'COMPLETED' },
            tickIso
          );
        }
        if (!records.has(issue.number) || next !== record) {
          records.set(issue.number, next);
          if (!dryRun) runRepo.saveIssue(next);
        }
      }

      // Reclaim expired worker leases.
      for (const issue of queue) {
        const record = records.get(issue.number);
        if (!record || !record.lease) continue;
        if (['COMPLETED', 'MERGED', 'SYNCED', 'BLOCKED'].includes(record.status)) {
          continue;
        }
        const activeLease = StageLease.fromJSON(record.lease);
        if (!activeLease || !activeLease.isExpired(tickIso)) continue;
        const expiredLease = activeLease;
        const snapshot = snapshots.get(issue.number) ?? null;
        const abandonAttempt = record.attempt;
        const snapshotAbandons =
          snapshot && typeof (snapshot as { leaseAbandonCount?: unknown }).leaseAbandonCount === 'number'
            ? Math.floor((snapshot as { leaseAbandonCount: number }).leaseAbandonCount)
            : 0;
        const abandonCount = Math.max(abandonAttempt, snapshotAbandons + 1);
        const exceededAbandons = abandonAttempt > maxLeaseAbandons;
        let next = record.withPatch(
          {
            lease: null,
            lastError: exceededAbandons
              ? `Lease ${expiredLease.leaseId} abandoned after attempt ${abandonAttempt} (limit ${maxLeaseAbandons}).`
              : null
          },
          tickNow
        );
        next = next.withStatus(exceededAbandons ? 'BLOCKED' : 'PENDING', tickNow);
        records.set(issue.number, next);
        if (!dryRun) {
          runRepo.saveIssue(next);
          emit(
            SWARM_EVENT_LEASE_RECLAIMED,
            snapshot?.currentStage ?? 'UNKNOWN',
            {
              runKey,
              issue: issue.number,
              reclaimedLease: expiredLease.toJSON(),
              attempt: abandonAttempt,
              leaseAbandonCount: abandonCount,
              blocked: exceededAbandons
            },
            tickIso
          );
        }
      }

      // Aggregate the fleet token budget over every queue issue's task ledger.
      const usage = queue.map((issue) => ({
        issue: issue.number,
        tokens: cumulativeTokensFromTaskSnapshot(snapshots.get(issue.number) ?? null)
      }));
      const aggregate = aggregateFleetBudget(usage, resolved.tokenBudget);

      if (aggregate.exceeded) {
        let nextRun = run;
        const alreadyRecorded = run.budget.exhausted && run.budget.recordedAt !== null;
        if (!alreadyRecorded) {
          nextRun = nextRun.withBudget(
            {
              tokenBudget: resolved.tokenBudget,
              spentTokens: aggregate.total,
              exhausted: true,
              recordedAt: tickIso
            },
            tickNow
          );
          emit(
            SWARM_EVENT_FLEET_BUDGET_EXCEEDED,
            'UNKNOWN',
            {
              runKey,
              milestone: { number: milestone.number, title: milestone.title },
              tokenBudget: resolved.tokenBudget,
              spentTokens: aggregate.total,
              action: resolved.onBudgetExhausted,
              message: aggregate.message
            },
            tickIso
          );
        } else {
          nextRun = nextRun.withBudget({ spentTokens: aggregate.total }, tickNow);
        }

        if (
          resolved.onBudgetExhausted === 'pause_for_human' ||
          resolved.onBudgetExhausted === 'abort'
        ) {
          if (!nextRun.stop) {
            const stop = {
              code: SWARM_STOP_CODES.FLEET_BUDGET_EXCEEDED,
              reason: aggregate.message,
              humanGate: resolved.onBudgetExhausted === 'pause_for_human',
              recordedAt: tickIso
            };
            nextRun = nextRun.withStop(stop, tickNow);
            emit(
              SWARM_EVENT_RUN_STOPPED,
              'UNKNOWN',
              { runKey, stop, action: resolved.onBudgetExhausted },
              tickIso
            );
          }
          if (resolved.onBudgetExhausted === 'abort') {
            for (const record of [...records.values()]) {
              if (record.status !== 'ACTIVE' && record.status !== 'DISPATCHED') continue;
              const releasedLease = record.lease ? StageLease.fromJSON(record.lease) : null;
              const next = record.withPatch(
                { status: 'BLOCKED', lease: null, lastError: aggregate.message },
                tickNow
              );
              records.set(record.issue, next);
              if (!dryRun) {
                runRepo.saveIssue(next);
                if (releasedLease) {
                  emit(
                    SWARM_EVENT_LEASE_RELEASED,
                    snapshots.get(record.issue)?.currentStage ?? 'UNKNOWN',
                    {
                      runKey,
                      issue: record.issue,
                      releasedLease: releasedLease.toJSON()
                    },
                    tickIso
                  );
                }
              }
            }
          }
        }
        if (!dryRun) runRepo.saveRun(nextRun);
        return {
          kind: 'final',
          result: buildResult({
            run: nextRun,
            aggregate,
            records,
            schedule: null,
            dispatched: [],
            wouldDispatch: [],
            wouldWrite: []
          })
        };
      }

      // Below budget: clear a prior exhaustion transition (only with no hard stop)
      // and record the measured spend.
      const nextRun =
        !run.stop && run.budget.exhausted
          ? run.withBudget(
              {
                tokenBudget: resolved.tokenBudget,
                spentTokens: aggregate.total,
                exhausted: false,
                recordedAt: null
              },
              tickNow
            )
          : run.withBudget({ spentTokens: aggregate.total }, tickNow);

      if (nextRun.stop) {
        if (!dryRun) runRepo.saveRun(nextRun);
        return {
          kind: 'final',
          result: buildResult({
            run: nextRun,
            aggregate,
            records,
            schedule: null,
            dispatched: [],
            wouldDispatch: [],
            wouldWrite: []
          })
        };
      }

      const activeNumbers = queueOrder.filter((issue) => {
        const status = records.get(issue)?.status;
        return status === 'ACTIVE' || status === 'DISPATCHED';
      });
      const failedNumbers = queueOrder.filter((issue) => {
        const status = records.get(issue)?.status;
        return status === 'FAILED' || status === 'BLOCKED';
      });
      const mergedNumbers = [
        ...new Set([
          ...queue
            .filter((issue) =>
              ['CLOSED', 'MERGED', 'SYNCED'].includes((issue.state ?? '').toUpperCase())
            )
            .map((issue) => issue.number),
          ...queueOrder.filter((issue) => {
            const status = records.get(issue)?.status;
            return status === 'MERGED' || status === 'SYNCED';
          })
        ])
      ];
      const completedNumbers = [
        ...new Set([
          ...mergedNumbers,
          ...queueOrder.filter((issue) => {
            const status = records.get(issue)?.status;
            return status === 'COMPLETED' || status === 'MERGED' || status === 'SYNCED';
          })
        ])
      ];
      const schedule = computeSwarmSchedule({
        issues: queue.map((issue) => ({
          number: issue.number,
          state: issue.state,
          dependsOn: issue.dependsOn
        })),
        completed: completedNumbers,
        active: activeNumbers,
        mode,
        maxConcurrentIssues: resolved.maxConcurrentIssues,
        maxConcurrentSubagents: resolved.maxConcurrentSubagents,
        waves: resolved.waves,
        serialGroups: resolved.serialGroups,
        failed: failedNumbers,
        merged: mergedNumbers
      });

      if (dryRun) {
        const wouldWrite: string[] = [
          `write swarm run checkpoint ${runRepo.getRunPath(runKey)}`,
          `append swarm events to ${artifacts.eventsFilePath}`
        ];
        for (const issueNumber of schedule.ready) {
          const meta = findMeta(queue, issueNumber);
          const repo = taskRepoFor(issueNumber);
          const taskPath =
            typeof repo.getStateFilePath === 'function'
              ? repo.getStateFilePath()
              : `.agyloop/tasks/${issueNumber}.json`;
          wouldWrite.push(
            `write swarm issue checkpoint ${runRepo.getIssuePath(runKey, issueNumber)}`,
            `create task checkpoint ${taskPath}`,
            `create worktree ${workspaceDir}/.worktrees/${issueNumber}`,
            `acquire lease for issue #${meta.number}`
          );
        }
        return {
          kind: 'final',
          result: buildResult({
            run: nextRun,
            aggregate,
            records,
            schedule,
            dispatched: [],
            wouldDispatch: schedule.ready,
            wouldWrite
          })
        };
      }

      const selected: SelectedLaunch[] = [];
      for (const issueNumber of schedule.ready) {
        const meta = findMeta(queue, issueNumber);
        const previous = records.get(issueNumber) ?? null;
        const attempt = (previous?.attempt ?? 0) + 1;
        const snapshot = snapshots.get(issueNumber) ?? null;
        const eventStage = redispatchedCompleted.has(issueNumber)
          ? 'UNKNOWN'
          : snapshot?.currentStage ?? 'UNKNOWN';
        const lease = StageLease.acquire({
          issue: issueNumber,
          stage: snapshot?.currentStage ?? STAGE_INITIALIZED,
          role: SWARM_ROLE_WORKER,
          attempt,
          now: tickIso,
          ttlSeconds: resolved.leaseTtlSeconds
        });
        const taskRepo = taskRepoFor(issueNumber);
        const taskCheckpointPath =
          typeof taskRepo.getStateFilePath === 'function'
            ? taskRepo.getStateFilePath()
            : `.agyloop/tasks/${issueNumber}.json`;
        const workerCheckpointPath =
          previous?.workerCheckpointPath ?? runRepo.getIssuePath(runKey, issueNumber);
        let record =
          previous ??
          SwarmIssueWorkerRecord.initial({
            runKey,
            issue: issueNumber,
            dependsOn: meta.dependsOn,
            workerCheckpointPath,
            now: tickNow
          });
        record = record.withPatch(
          {
            status: 'ACTIVE',
            attempt,
            lease,
            workerId: null,
            worktreePath: null,
            taskCheckpointPath,
            workerCheckpointPath,
            dispatchedAt: null,
            lastError: null
          },
          tickNow
        );
        records.set(issueNumber, record);
        runRepo.saveIssue(record);
        emit(
          SWARM_EVENT_LEASE_ACQUIRED,
          eventStage,
          {
            runKey,
            issue: issueNumber,
            attempt,
            leaseId: lease.leaseId,
            lease: lease.toJSON()
          },
          tickIso
        );
        const request: SwarmWorkerRequest = {
          issue: issueNumber,
          title: meta.title,
          milestoneTitle: milestone.title,
          workspaceDir,
          baseBranch: baseBranch || null,
          collectorBranch,
          attempt,
          leaseId: lease.leaseId,
          workerCheckpointPath,
          taskCheckpointPath
        };
        selected.push({
          issue: issueNumber,
          meta,
          attempt,
          lease,
          record,
          snapshot: redispatchedCompleted.has(issueNumber) ? null : snapshot,
          request
        });
      }
      runRepo.saveRun(nextRun);

      return {
        kind: 'launch',
        run: nextRun,
        records,
        snapshots,
        schedule,
        selected,
        aggregate,
        stoppedResult: buildResult({
          run: nextRun,
          aggregate,
          records,
          schedule,
          dispatched: [],
          wouldDispatch: [],
          wouldWrite: []
        })
      };
    };

    let tickResult: TickResult;
    if (dryRun) {
      tickResult = await tick();
    } else {
      tickResult = await runRepo.withRunLock(runKey, tick);
    }

    if (tickResult.kind === 'final') {
      return SecretRedactor.redactValue(tickResult.result) as SwarmRunResult;
    }

    if (tickResult.selected.length === 0) {
      return SecretRedactor.redactValue(tickResult.stoppedResult) as SwarmRunResult;
    }

    const launchTick = tickResult;
    let heartbeatInFlight: Promise<void> | null = null;
    const runHeartbeat = (): void => {
      if (heartbeatInFlight) return;
      heartbeatInFlight = runRepo
        .withRunLock(runKey, async () => {
          const latest = new Map<number, SwarmIssueWorkerRecord>();
          for (const record of runRepo.listIssues(runKey)) {
            latest.set(record.issue, record);
          }
          for (const selected of launchTick.selected) {
            const current = latest.get(selected.issue);
            if (!current || current.status !== 'ACTIVE' || !current.lease) continue;
            const currentLease = StageLease.fromJSON(current.lease);
            if (!currentLease) continue;
            const heartbeatNow = this.now();
            const heartbeatIso = heartbeatNow.toISOString();
            if (currentLease.isExpired(heartbeatIso)) continue;
            try {
              const renewed = currentLease.renew(
                heartbeatIso,
                resolved.leaseTtlSeconds
              );
              const next = current.withLease(renewed, heartbeatNow);
              runRepo.saveIssue(next);
              eventStream.append({
                type: SWARM_EVENT_LEASE_HEARTBEAT,
                actor: SWARM_ACTOR_CLI,
                stage: selected.snapshot?.currentStage ?? 'UNKNOWN',
                payload: {
                  runKey,
                  issue: selected.issue,
                  leaseId: renewed.leaseId,
                  attempt: current.attempt,
                  lease: renewed.toJSON()
                },
                ts: heartbeatIso
              });
            } catch {
              // A concurrent settle may have advanced the record; ignore.
            }
          }
        })
        .catch(() => undefined)
        .finally(() => {
          heartbeatInFlight = null;
        });
    };

    const setIntervalFn =
      this.deps.setInterval ??
      ((handler: () => void, ms: number) => {
        const handle = setInterval(handler, ms);
        if (typeof (handle as { unref?: () => void }).unref === 'function') {
          (handle as { unref: () => void }).unref();
        }
        return handle;
      });
    const clearIntervalFn =
      this.deps.clearInterval ??
      ((handle: unknown) => {
        clearInterval(handle as ReturnType<typeof setInterval>);
      });

    const intervalHandle = setIntervalFn(
      runHeartbeat,
      Math.max(1, Math.floor(resolved.heartbeatSeconds * 1000))
    );
    let settled: PromiseSettledResult<Awaited<ReturnType<SwarmCoordinatorDependencies['workerLauncher']['launch']>>>[];
    try {
      settled = await Promise.allSettled(
        launchTick.selected.map((selected) =>
          Promise.resolve().then(() => this.deps.workerLauncher.launch(selected.request))
        )
      );
    } finally {
      clearIntervalFn(intervalHandle);
      if (heartbeatInFlight) {
        await heartbeatInFlight;
      }
    }

    const finish = async (): Promise<SwarmRunResult> => {
      const finishNow = this.now();
      const finishIso = finishNow.toISOString();
      const latestRun = runRepo.loadRun(runKey) ?? launchTick.run;
      const records = new Map<number, SwarmIssueWorkerRecord>();
      for (const record of runRepo.listIssues(runKey)) {
        records.set(record.issue, record);
      }
      const dispatched: SwarmDispatchDescriptor[] = [];
      for (let index = 0; index < launchTick.selected.length; index += 1) {
        const selected = launchTick.selected[index];
        const outcome = settled[index];
        const current = records.get(selected.issue) ?? selected.record;
        const stage = selected.snapshot?.currentStage ?? 'UNKNOWN';
        if (outcome.status === 'fulfilled') {
          const result = outcome.value;
          const next = current.withPatch(
            {
              status: 'DISPATCHED',
              workerId: result.workerId ?? null,
              worktreePath: result.worktreePath ?? null,
              taskCheckpointPath:
                result.taskCheckpointPath ?? selected.request.taskCheckpointPath,
              workerCheckpointPath:
                result.workerCheckpointPath ?? selected.request.workerCheckpointPath,
              dispatchedAt: finishIso,
              lastError: null
            },
            finishNow
          );
          records.set(selected.issue, next);
          runRepo.saveIssue(next);
          emit(
            SWARM_EVENT_ISSUE_DISPATCHED,
            stage,
            {
              runKey,
              issue: selected.issue,
              attempt: next.attempt,
              leaseId: selected.lease.leaseId,
              worktreePath: next.worktreePath,
              taskCheckpointPath: next.taskCheckpointPath,
              workerCheckpointPath: next.workerCheckpointPath,
              dependsOn: selected.meta.dependsOn
            },
            finishIso
          );
          dispatched.push({
            issue: selected.issue,
            title: selected.meta.title,
            attempt: next.attempt,
            leaseId: selected.lease.leaseId,
            workerId: result.workerId,
            worktreePath: next.worktreePath,
            taskCheckpointPath: next.taskCheckpointPath ?? '',
            workerCheckpointPath: next.workerCheckpointPath,
            dependsOn: selected.meta.dependsOn,
            directive: result.directive ?? null
          });
        } else {
          const message = SecretRedactor.redact(errorMessage(outcome.reason));
          const releasedLease = current.lease
            ? StageLease.fromJSON(current.lease) ?? selected.lease
            : selected.lease;
          const next = current.withPatch(
            { status: 'FAILED', lease: null, lastError: message },
            finishNow
          );
          records.set(selected.issue, next);
          runRepo.saveIssue(next);
          emit(
            SWARM_EVENT_LEASE_RELEASED,
            stage,
            {
              runKey,
              issue: selected.issue,
              releasedLease: releasedLease.toJSON()
            },
            finishIso
          );
          emit(
            SWARM_EVENT_ISSUE_FAILED,
            stage,
            {
              runKey,
              issue: selected.issue,
              attempt: next.attempt,
              leaseId: selected.lease.leaseId,
              error: message
            },
            finishIso
          );
        }
      }
      const updatedRun = latestRun.withBudget(
        {
          tokenBudget: resolved.tokenBudget,
          spentTokens: launchTick.aggregate.total,
          exhausted: false,
          recordedAt: null
        },
        finishNow
      );
      runRepo.saveRun(updatedRun);
      return buildResult({
        run: updatedRun,
        aggregate: launchTick.aggregate,
        records,
        schedule: launchTick.schedule,
        dispatched,
        wouldDispatch: [],
        wouldWrite: []
      });
    };

    const finalResult = await runRepo.withRunLock(runKey, finish);
    return SecretRedactor.redactValue(finalResult) as SwarmRunResult;
  }

  private resolveMode(
    override: SwarmExecutionMode | undefined,
    resolved: ResolvedSwarmExecutionConfig
  ): SwarmExecutionMode {
    if (override === undefined) return resolved.mode;
    if (!(SWARM_EXECUTION_MODES as readonly string[]).includes(override)) {
      throw new ValidationError(
        'phase.execution.mode',
        override,
        `mode must be one of: ${SWARM_EXECUTION_MODES.join(', ')}.`
      );
    }
    return override;
  }

  private async resolveMilestone(
    argument: string,
    workspaceDir: string
  ): Promise<ResolvedMilestone> {
    const gateway: GitHubGateway = this.deps.githubGateway;
    let summaries: ResolvedMilestone[];
    if (typeof gateway.listMilestoneSummaries === 'function') {
      try {
        const listed = await Promise.resolve(
          gateway.listMilestoneSummaries({ cwd: workspaceDir })
        );
        summaries = listed.map((entry) => ({
          number:
            typeof entry.number === 'number' && Number.isFinite(entry.number)
              ? entry.number
              : null,
          title: entry.title
        }));
      } catch (err) {
        throw new SwarmOrchestrationError(
          SWARM_STOP_CODES.MILESTONE_MISSING,
          `Could not list milestones while resolving '${argument}': ${errorMessage(err)}`,
          { milestone: argument }
        );
      }
    } else if (typeof gateway.listMilestones === 'function') {
      try {
        const titles = await Promise.resolve(
          gateway.listMilestones({ cwd: workspaceDir })
        );
        summaries = titles.map((title) => ({ number: null, title }));
      } catch (err) {
        throw new SwarmOrchestrationError(
          SWARM_STOP_CODES.MILESTONE_MISSING,
          `Could not list milestones while resolving '${argument}': ${errorMessage(err)}`,
          { milestone: argument }
        );
      }
    } else {
      throw new SwarmOrchestrationError(
        SWARM_STOP_CODES.CAPABILITY_MISSING,
        'GitHub gateway lacks milestone listing capability; cannot resolve the milestone.'
      );
    }

    const numeric = /^\d+$/.test(argument) ? Number(argument) : null;
    const found =
      (numeric !== null
        ? summaries.find((entry) => entry.number === numeric)
        : undefined) ?? summaries.find((entry) => entry.title === argument);
    if (!found) {
      const available = summaries.map((entry) => entry.title).join(', ') || '(none)';
      throw new SwarmOrchestrationError(
        SWARM_STOP_CODES.MILESTONE_MISSING,
        `Milestone '${argument}' was not found. Available milestones: ${available}.`,
        { milestone: argument, available: summaries.map((entry) => entry.title) }
      );
    }
    return found;
  }

  private async listMilestoneIssues(
    milestoneTitle: string,
    workspaceDir: string
  ): Promise<readonly GitHubIssueData[]> {
    const gateway = this.deps.githubGateway;
    if (typeof gateway.listMilestoneIssues !== 'function') {
      throw new SwarmOrchestrationError(
        SWARM_STOP_CODES.CAPABILITY_MISSING,
        'GitHub gateway lacks listMilestoneIssues; cannot enumerate milestone issues.'
      );
    }
    try {
      return await Promise.resolve(
        gateway.listMilestoneIssues(milestoneTitle, { cwd: workspaceDir })
      );
    } catch (err) {
      throw new SwarmOrchestrationError(
        SWARM_STOP_CODES.MILESTONE_MISSING,
        `Could not list issues for milestone '${milestoneTitle}': ${errorMessage(err)}`,
        { milestone: milestoneTitle }
      );
    }
  }

  private async buildQueue(input: {
    readonly milestone: ResolvedMilestone;
    readonly milestoneIssues: readonly GitHubIssueData[];
    readonly queueOrder?: readonly number[];
    readonly workspaceDir: string;
  }): Promise<QueueIssue[]> {
    const byNumber = new Map<number, GitHubIssueData>();
    for (const issue of input.milestoneIssues) {
      if (typeof issue.number === 'number' && issue.number > 0) {
        byNumber.set(issue.number, issue);
      }
    }

    const queue: QueueIssue[] = [];
    if (Array.isArray(input.queueOrder) && input.queueOrder.length > 0) {
      const seen = new Set<number>();
      for (const rawNumber of input.queueOrder) {
        if (!Number.isInteger(rawNumber) || rawNumber <= 0) {
          throw new ValidationError(
            'queueOrder',
            rawNumber,
            'queueOrder must contain positive issue numbers only.'
          );
        }
        if (seen.has(rawNumber)) {
          throw new ValidationError(
            'queueOrder',
            rawNumber,
            `Duplicate issue #${rawNumber} in queueOrder.`
          );
        }
        seen.add(rawNumber);
        let issue = byNumber.get(rawNumber);
        if (!issue) {
          const gateway = this.deps.githubGateway;
          if (typeof gateway.fetchIssueStrict !== 'function') {
            throw new SwarmOrchestrationError(
              SWARM_STOP_CODES.MILESTONE_MISSING,
              `Ordered issue #${rawNumber} is not in milestone '${input.milestone.title}'.`,
              { issue: rawNumber, milestone: input.milestone.title }
            );
          }
          try {
            issue = await Promise.resolve(
              gateway.fetchIssueStrict(rawNumber, { cwd: input.workspaceDir })
            );
          } catch (err) {
            throw new SwarmOrchestrationError(
              SWARM_STOP_CODES.MILESTONE_MISSING,
              `Ordered issue #${rawNumber} is not in milestone '${input.milestone.title}': ${errorMessage(err)}`,
              { issue: rawNumber, milestone: input.milestone.title }
            );
          }
          if (
            issue.milestone &&
            issue.milestone.title &&
            issue.milestone.title !== input.milestone.title
          ) {
            throw new SwarmOrchestrationError(
              SWARM_STOP_CODES.MILESTONE_MISSING,
              `Ordered issue #${rawNumber} belongs to milestone '${issue.milestone.title}', expected '${input.milestone.title}'.`,
              { issue: rawNumber, milestone: input.milestone.title }
            );
          }
        }
        queue.push(this.toQueueIssue(issue));
      }
      return queue;
    }

    const ordered = [...byNumber.values()].sort((a, b) => a.number - b.number);
    for (const issue of ordered) {
      queue.push(this.toQueueIssue(issue));
    }
    return queue;
  }

  private toQueueIssue(issue: GitHubIssueData): QueueIssue {
    const state =
      typeof issue.state === 'string' && issue.state.trim().length > 0
        ? issue.state.trim().toUpperCase()
        : undefined;
    return {
      number: issue.number,
      title: issue.title,
      body: issue.body ?? '',
      ...(state ? { state } : {}),
      dependsOn: Object.freeze(extractIssueDependencies(issue.body ?? '', issue.number))
    };
  }
}
