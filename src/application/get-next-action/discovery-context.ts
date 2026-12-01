import { DiscoveryReportState } from './types';
import { StateMachine, extractOutOfScopeDeclarations, isDiscoveryPlanDocument, DiscoveryReport, StageFinding, MSG_DISCOVERY_BASELINE_UNRECORDED, DispatchCounterKind, formatDispatchCounterUnrecorded } from '../../domain';
import type { ImplementationDiff } from '../detect-implementation-diff';
import type { GetNextActionRunner } from './types';

/**
 * The plan's `- **Out of Scope:**` declarations (issue #432, AC6), or `[]`.
 *
 * A read failure is an empty list: the reviewer prompt must never inherit a
 * declaration from an unrelated plan.
 */
export function resolveOutOfScopeDeclarations(runner: GetNextActionRunner,
  sm: StateMachine,
  cwd: string,
  activeIssue: number | null
): readonly string[] {
  if (!runner.planGenerator) return Object.freeze([]);
  try {
    const resolved = runner.planGenerator.resolvePlanFile({
      projectRoot: cwd,
      issue: activeIssue,
      planPath: sm.planPath ?? sm.approvedPlanPath ?? undefined,
      planDir: sm.planDir
    });
    if (!resolved) return Object.freeze([]);
    return extractOutOfScopeDeclarations(
      runner.planGenerator.readPlanDocument(resolved.planPath)
    );
  } catch {
    return Object.freeze([]);
  }
}

/**
 * Scores the DISCOVERY report at the already-resolved path (issue #320).
 *
 * Returns `null` when no `PlanGeneratorPort` is injected: there is nothing to
 * verify, so the directive keeps its historical text and emits no state
 * fields rather than falsely claiming "still blank".
 *
 * Fails CLOSED: an unresolvable path, a throwing read and a non-discovery-
 * shaped document all yield `{populated:false, path:null}` — an implementation
 * plan can never be reported as (or named as) RCA evidence.
 */
export function resolveDiscoveryReportState(runner: GetNextActionRunner, planPath: string | null): DiscoveryReportState | null {
  if (!runner.planGenerator) {
    return null;
  }

  const unverified: DiscoveryReportState = { populated: false, path: null, missingEvidence: null };
  if (!planPath) {
    return unverified;
  }

  try {
    const markdown = runner.planGenerator.readPlanDocument(planPath);
    if (!isDiscoveryPlanDocument(markdown)) {
      return unverified;
    }
    const report = DiscoveryReport.fromMarkdown(markdown);
    if (report.isPopulated) {
      return { populated: true, path: planPath, missingEvidence: null };
    }
    return {
      populated: false,
      path: planPath,
      missingEvidence: report.describeMissingEvidence()
    };
  } catch {
    // Fail closed: a read failure is not evidence.
    return unverified;
  }
}

/**
 * Measures writes outside the DISCOVERY plan directory (issue #389).
 *
 * Returns `[]` — never a guessed violation — when no probe is injected, no
 * baseline was captured, or the comparison itself failed. The plan directory
 * is excluded by resolved path, so the legal report write is never a finding.
 */
export async function compareDiscoveryBoundary(runner: GetNextActionRunner,
  sm: StateMachine,
  cwd: string,
  resolvedPlanDir: string | null
): Promise<readonly StageFinding[]> {
  if (!runner.workspaceMutationProbe) {
    return [];
  }
  const baseline = sm.discoveryMutationBaseline;
  if (!baseline) {
    return [];
  }
  try {
    return await runner.workspaceMutationProbe.compare({
      workspaceDir: cwd,
      baseline,
      excludePaths: [resolvedPlanDir ?? 'artifacts/plans']
    });
  } catch (err: unknown) {
    // A boundary that could not be measured must not claim a violation.
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`[codeloop] Diagnostic: discovery boundary unmeasured: ${message}`);
    return [];
  }
}

/**
 * Captures the dispatch-time boundary reference exactly once per round
 * (issue #389).
 *
 * A paused read is not a dispatch, so it captures nothing; a second dispatch
 * does NOT overwrite an existing baseline, otherwise the first run's writes
 * would be laundered by the second. Returns `true` when a baseline was set.
 */
export async function captureDiscoveryBaseline(runner: GetNextActionRunner,
  sm: StateMachine,
  cwd: string,
  resolvedPlanDir: string | null
): Promise<boolean> {
  if (!runner.workspaceMutationProbe || sm.discoveryMutationBaseline || sm.pausedAtGate !== null) {
    return false;
  }
  try {
    const baseline = await runner.workspaceMutationProbe.snapshot({
      workspaceDir: cwd,
      excludePaths: [resolvedPlanDir ?? 'artifacts/plans']
    });
    sm.setDiscoveryMutationBaseline(baseline);
    return true;
  } catch {
    // Best-effort observability: never turn a read into a crash.
    console.warn(`[codeloop] ${MSG_DISCOVERY_BASELINE_UNRECORDED}`);
    return false;
  }
}

/**
 * Persists a re-dispatch counter (issues #292/#272/#291).
 *
 * Best-effort BY DESIGN: the counter is observability, and a failed write
 * (for example `StateStorageError` when `next --issue N` runs from a
 * DIFFERENT task's worktree, or a refused cwd) must not turn a read-only query
 * into a crash. The directive is still returned; only the persisted record is
 * skipped — and #291/F1 requires that skip to be VISIBLE, so the failure is
 * reported on stderr instead of being swallowed.
 */
export async function persistDispatchCounter(runner: GetNextActionRunner,
  sm: StateMachine,
  counter: DispatchCounterKind,
  writesEnabled: boolean,
  wouldWrite: string[],
  extraContextWrite?: string
): Promise<void> {
  if (!writesEnabled) {
    // A suppressed write is DECLARED, never silent (issue #301 / #304): the
    // counter and `updatedAt` are the only keys this read would have changed,
    // plus any additional context field (issue #389's baseline).
    wouldWrite.push(`checkpoint: ${counter}DispatchCount + updatedAt`);
    if (extraContextWrite) {
      wouldWrite.push(extraContextWrite);
    }
    return;
  }
  try {
    await runner.stateRepo.save(sm.toSnapshot());
  } catch {
    console.warn(
      formatDispatchCounterUnrecorded(counter, runner.stateRepo.getStateFilePath())
    );
  }
}

/**
 * The ONE seam every context-field write goes through (issue #301).
 *
 * When writes are disabled — no loaded checkpoint, or `--dry-run` — the
 * intent is recorded in `wouldWrite` instead of being persisted, so the
 * query contract and the observed behaviour cannot disagree.
 */
export async function saveContext(runner: GetNextActionRunner,
  sm: StateMachine,
  enabled: boolean,
  reason: string,
  wouldWrite: string[]
): Promise<void> {
  if (!enabled) {
    wouldWrite.push(reason);
    return;
  }
  await runner.stateRepo.save(sm.toSnapshot());
}

/**
 * Runs the implementation-evidence probe, failing closed (issue #327).
 *
 * A probe that is absent, throws, or returns `probeError` yields `null` — the
 * directive then says the state is UNVERIFIED instead of inferring one from a
 * tree nobody could read.
 */
export async function probeImplementation(runner: GetNextActionRunner,
  worktreePath: string | null,
  baseRef: string | null | undefined
): Promise<ImplementationDiff | null> {
  if (!runner.implementationProbe) {
    return null;
  }
  try {
    return await runner.implementationProbe.execute({
      workspaceDir: worktreePath ?? undefined,
      baseRef: baseRef ?? null
    });
  } catch {
    return null;
  }
}
