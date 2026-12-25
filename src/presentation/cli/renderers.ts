import type { StateRepository, ConfigRepository, PlanGeneratorPort, GitHubGateway, WorktreeManagerPort, BuildDetectorPort, CritiquePort, GitHubPullRequestData } from '../../ports';
import type { ImplementationProbe } from '../../application';
import { InferBaseBranchUseCase, GetNextActionUseCase, AbortPipelineResult } from '../../application';
import * as fs from 'fs';
import type { EtherPreflightSummary, RecordedPullRequest } from '../../domain';
import { NOTE_WORKTREE_STALE, NOTE_ABORT_NO_WORKTREE_LABEL, STAGE_IMPLEMENT, formatEtherPreflightLines } from '../../domain';
import * as path from 'path';

/**
 * Projects the `codeloop resume --json` payload. Machine-readable output must not leak
 * the rehydrated `StateMachine` the use case returns: its private fields are a domain
 * implementation detail, and the primitives below are what a caller actually needs.
 */
export function buildResumeJsonPayload(result: {
  readonly success: boolean;
  readonly resumed: boolean;
  readonly persisted: boolean;
  readonly pausedAtGate: string | null;
  readonly pausedAtTimestamp: string | null;
  readonly totalHumanWaitMs: number;
  readonly currentStage: string | null;
  readonly mode: string | null;
  readonly issue: number | null;
  readonly message: string;
  readonly resolvedFromIssue: number | null;
  readonly resolvedFromPath: string | null;
}, dryRun: boolean): Record<string, unknown> {
  return {
    success: result.success,
    dryRun,
    resumed: result.resumed,
    persisted: result.persisted,
    pausedAtGate: result.pausedAtGate,
    pausedAtTimestamp: result.pausedAtTimestamp,
    totalHumanWaitMs: result.totalHumanWaitMs,
    currentStage: result.currentStage,
    mode: result.mode,
    issue: result.issue,
    // Issue #252.1: JSON parity with the human `Task : #n (path)` line.
    resolvedFromIssue: result.resolvedFromIssue,
    resolvedFromPath: result.resolvedFromPath,
    message: result.message
  };
}

/**
 * Prints the implementer dispatch directive for the YOLO implementation park
 * (issue #259).
 *
 * The payload is produced by the SAME `GetNextActionUseCase` that
 * `codeloop next` uses, so the two can never drift. `buildImplementAction`
 * asserts the Zero-Direct-Root-Mutation invariant and THROWS when there is no
 * worktree (the `--no-worktree` / no-issue case): the park still succeeds and
 * simply omits the payload — the park message already names `codeloop next`.
 *
 * `issue` is the ALREADY-PARSED issue number (issue #250): the raw `--issue`
 * token never reaches a use case.
 */
export async function printImplementerDirective(
  stateRepo: StateRepository,
  configRepo: ConfigRepository,
  planGenerator: PlanGeneratorPort,
  githubGateway: GitHubGateway,
  worktreeManager: WorktreeManagerPort,
  buildDetector: BuildDetectorPort,
  inferBaseBranchUseCase: InferBaseBranchUseCase,
  implementationProbe: ImplementationProbe,
  configPath: string | null,
  issue: number | undefined,
  critique: CritiquePort,
  workspaceDir: string
): Promise<void> {
  try {
    const getNextActionUseCase = new GetNextActionUseCase(
      stateRepo,
      configRepo,
      planGenerator,
      githubGateway,
      undefined,
      worktreeManager,
      buildDetector,
      inferBaseBranchUseCase,
      critique,
      implementationProbe
    );

    const directive = await getNextActionUseCase.execute({
      configPath,
      issue,
      workspaceDir
    });

    if (!directive.invocationPayload) {
      return;
    }

    console.log('--- invoke_subagent JSON Payload ---');
    console.log(JSON.stringify(directive.invocationPayload, null, 2));
    console.log('\nPass this payload directly to invoke_subagent or copy into chat.\n');
  } catch {
    // No worktree (or no directive available): the park message already names
    // `codeloop next`, so omitting the payload keeps the park truthful.
  }
}

/**
 * Separates a checkpoint's recorded worktree path into LIVE vs STALE
 * (issue #282, absorbed #273).
 *
 * A removal that cleared the descriptor is the repair, but a descriptor written
 * by an older build — or one whose directory was deleted out of band — is still
 * on disk. The read-only diagnostics must therefore check existence before
 * advertising a path, and say "stale" instead of printing a directory that is
 * gone. They never write: repairing the checkpoint remains the operator's
 * `codeloop worktree remove <id> --prune-stale` job (#250, AC A4).
 */
export function describeWorktreeTruth(worktreePath: string | null | undefined): {
  livePath: string | null;
  stalePath: string | null;
} {
  if (!worktreePath) return { livePath: null, stalePath: null };
  try {
    if (fs.statSync(worktreePath).isDirectory()) {
      return { livePath: worktreePath, stalePath: null };
    }
  } catch {
    // Missing or unreadable -> stale.
  }
  return { livePath: null, stalePath: worktreePath };
}

/** Stands in for a dead path wherever a directive would otherwise hand it to a subagent. */
const STALE_WORKTREE_PLACEHOLDER = '<stale worktree — path no longer exists>';

/**
 * Builds the stale-descriptor remediation with the REAL task token.
 *
 * `NOTE_WORKTREE_STALE` carries `{id}` because the constant cannot know which
 * task is being reported. The placeholder is filled from `--issue` when known,
 * otherwise from the last segment of the recorded path (`.worktrees/42` -> 42),
 * so the printed command is one the operator can paste and run (#282 review
 * iteration 2: the old text named a command guaranteed to fail for a missing
 * directory).
 */
export function formatStaleWorktreeNote(worktreePath: string, issue?: number | null): string {
  const segments = worktreePath.split(/[\\/]+/).filter((segment) => segment.length > 0);
  const id =
    issue !== undefined && issue !== null
      ? String(issue)
      : segments.length > 0
        ? segments[segments.length - 1]
        : '<id>';
  return NOTE_WORKTREE_STALE.replace('{id}', id);
}

/**
 * Renders the delivery state a COMPLETED run recorded (issue #315, AC-24).
 *
 * A terminal stage is NOT proof of delivery: the #327 run reached COMPLETED with
 * the branch pushed and no PR. `missing` (and an unrecorded legacy checkpoint)
 * therefore says so explicitly rather than implying the milestone has the work.
 */
export function formatPullRequestDelivery(
  pullRequest: RecordedPullRequest | null | undefined,
  disposition?: {
    readonly prNumber?: number | null;
    readonly issue?: number | null;
  } | null
): string {
  if (!pullRequest || pullRequest.status === 'missing') {
    if (disposition && disposition.prNumber !== undefined && disposition.prNumber !== null) {
      // The triage PR is evidence that a PR EXISTED; the delivery record is
      // simply absent. Saying "no PR recorded" would contradict `next`, which
      // names the same PR (#336 Defect 2).
      return `pushed, NOT delivered (delivery PR not recorded; triage disposition names PR #${disposition.prNumber})`;
    }
    if (disposition && disposition.issue !== undefined && disposition.issue !== null) {
      // Issue #573: a disposition without a pull request is anchored by the
      // task issue; never render "PR #null".
      return `pushed, NOT delivered (delivery PR not recorded; triage disposition names task #${disposition.issue})`;
    }
    return 'pushed, NOT delivered (no PR recorded)';
  }
  const ref = pullRequest.number !== null ? `PR #${pullRequest.number}` : 'PR';
  if (pullRequest.status === 'merged') {
    return pullRequest.url ? `${ref} (merged; ${pullRequest.url})` : `${ref} (merged)`;
  }
  if (pullRequest.url) {
    return `${ref} (${pullRequest.url})`;
  }
  return pullRequest.status === 'created' ? `${ref} (created; URL unavailable)` : ref;
}

/**
 * Upgrades a recorded delivery when GitHub MEASURES the PR as merged (issue
 * #554, AC2).
 *
 * `status` is a read: the checkpoint is never rewritten, so a stale `created`
 * record is upgraded in the ANSWER only. Anything but a measured merge keeps
 * the recorded value, so an unavailable lookup or a non-merged PR changes
 * nothing.
 */
export function mergeMeasuredPullRequest(
  recorded: RecordedPullRequest | null,
  measured: GitHubPullRequestData | null | undefined
): RecordedPullRequest | null {
  if (!measured || measured.merged !== true) return recorded;
  return {
    number: measured.number || recorded?.number || null,
    url: measured.url || recorded?.url || null,
    status: 'merged'
  };
}

/**
 * Removes a stale worktree path from a `next` directive (#282 review).
 *
 * `GetNextActionUseCase` builds its stage-specific prompts and summary from the
 * raw descriptor and cannot check existence (no `fs` in the application layer).
 * Presenting that dead path as `Cwd:` would dispatch a subagent into a
 * directory that is gone, so the PRESENTATION layer redacts it and names the
 * repair instead. Live paths are returned untouched.
 */
export function redactStaleWorktreeArtifacts<
  T extends {
    humanSummary: string;
    invocationPayload?: {
      Subagents: ReadonlyArray<{ Prompt: string; Workspace?: string }>;
    } | null;
  }
>(result: T, stalePath: string | null, remediation: string): T {
  if (!stalePath) return result;
  const replacement = `${STALE_WORKTREE_PLACEHOLDER}; ${remediation}`;
  const redact = (text: string): string => text.split(stalePath).join(replacement);

  const payload = result.invocationPayload
    ? {
        ...result.invocationPayload,
        Subagents: result.invocationPayload.Subagents.map((item) => ({
          ...item,
          Prompt: redact(item.Prompt),
          ...(typeof item.Workspace === 'string' ? { Workspace: redact(item.Workspace) } : {})
        }))
      }
    : result.invocationPayload;

  return {
    ...result,
    humanSummary: redact(result.humanSummary),
    invocationPayload: payload
  } as T;
}

/**
 * Renders a simulated emergency abort (issue #248). A simulation must never
 * print the teardown's completion line, and the selection logic still reports
 * exactly what WOULD have moved. Shared by the `abort` command and the signal
 * path (issue #542) so the bytes cannot drift.
 */
export function renderAbortDryRun(result: AbortPipelineResult): void {
  console.log('[dry-run] Emergency abort simulated — nothing was terminated, moved or cleared.');
  console.log('  - Processes terminated     : 0 (simulated — no signal was sent)');
  console.log('  - Stale git locks cleared  : NO (simulated)');
  console.log(`  - Worktrees would quarantine: ${result.worktreesWouldQuarantine.length}`);
  for (const path of result.worktreesWouldQuarantine) {
    console.log(`    * ${path}`);
  }
  for (const skipped of result.worktreesQuarantineSkipped) {
    console.log(`    * ${skipped.worktreePath} would be left untouched — ${skipped.reason}`);
  }
  console.log(`  - Containers would terminate: ${result.containersWouldTerminate.length}`);
  for (const c of result.containersWouldTerminate) {
    console.log(`    * ${c}`);
  }
  if (result.etherCleanup) {
    const cleanup = result.etherCleanup;
    const planned = cleanup.command ?? 'ether --json prune --all';
    console.log(`  - Ether cleanup             : [dry-run] would run \`${planned}\` (no Ether mutation)`);
    for (const error of cleanup.errors) {
      console.log(`    * Ether cleanup note: ${error}`);
    }
  }
  console.log('  - Summary audit checkpoint : SKIPPED (simulated)');
  console.log('');
}

/**
 * Renders the abort's worktree section truthfully (issue #266 AC-4).
 *
 * The emergency abort used to print only a count and a `(stashed)` marker, so an
 * operator whose files had moved into a stash was never told WHERE they went.
 * Every touched worktree now carries the one reference that restores it, and
 * every worktree deliberately left alone names its reason. Quarantine FAILURES
 * go to stderr with `⚠`; the abort itself still exits 0 — it is a best-effort
 * teardown and a non-zero exit would imply the teardown did not happen.
 */
export function renderAbortQuarantine(result: AbortPipelineResult): void {
  const { worktreesQuarantined, worktreesQuarantineSkipped, worktreesQuarantineFailed } =
    result;

  if (worktreesQuarantined.length === 0 && result.worktreeScopePath === null) {
    console.log(`  - Worktrees quarantined    : ${NOTE_ABORT_NO_WORKTREE_LABEL}`);
  } else {
    console.log(`  - Worktrees quarantined    : ${worktreesQuarantined.length}`);
    for (const wt of worktreesQuarantined) {
      if (wt.branch) {
        console.log(`    * ${wt.worktreePath} (branch: ${wt.branch})`);
        console.log(`      recover: git -C ${wt.worktreePath} checkout ${wt.branch}`);
      } else if (wt.stashRef) {
        console.log(`    * ${wt.worktreePath} (stash: ${wt.stashRef})`);
        console.log(`      recover: git -C ${wt.worktreePath} stash pop ${wt.stashRef}`);
        if (wt.stashMessage) {
          console.log(`      stash message: ${wt.stashMessage}`);
        }
      } else if (wt.stashMessage) {
        // Never claim a ref that could not be resolved: the message is the only
        // stable handle on a stash list whose index a concurrent push can shift.
        console.log(`    * ${wt.worktreePath} (stash: unresolved)`);
        console.log(
          `      recover: run \`git stash list\` and \`git stash pop <ref>\` (stash message: ${wt.stashMessage})`
        );
      } else if (wt.stashed) {
        console.log(`    * ${wt.worktreePath} (stashed)`);
        console.log(
          `      recover: run \`git -C ${wt.worktreePath} stash list\` and \`git stash pop <ref>\``
        );
      } else {
        console.log(`    * ${wt.worktreePath} (quarantined)`);
      }
    }
  }

  if (worktreesQuarantineSkipped.length > 0) {
    console.log(`  - Worktrees left untouched : ${worktreesQuarantineSkipped.length}`);
    for (const skipped of worktreesQuarantineSkipped) {
      console.log(`    * ${skipped.worktreePath} — ${skipped.reason}`);
    }
  }

  if (worktreesQuarantineFailed.length > 0) {
    console.error(`  - Worktree quarantine FAILED: ${worktreesQuarantineFailed.length}`);
    for (const failed of worktreesQuarantineFailed) {
      console.error(`    * ${failed.worktreePath} — ${failed.error}`);
    }
  }

  if (result.etherCleanup) {
    const cleanup = result.etherCleanup;
    console.log(`  - Ether sandboxes removed  : ${cleanup.removedSandboxes.length}`);
    for (const sandbox of cleanup.removedSandboxes) {
      console.log(`    * ${sandbox}`);
    }
    console.log(`  - Ether networks removed   : ${cleanup.removedNetworks.length}`);
    for (const network of cleanup.removedNetworks) {
      console.log(`    * ${network}`);
    }
    const resourceEntries = Object.entries(cleanup.removedResources);
    if (resourceEntries.length > 0) {
      console.log(
        `  - Ether resources removed  : ${resourceEntries
          .map(([name, count]) => `${name}=${count}`)
          .join(', ')}`
      );
    }
    if (cleanup.command) {
      console.log(`  - Ether cleanup command    : ${cleanup.command}`);
    }
    for (const error of cleanup.errors) {
      console.error(`    * Ether cleanup error: ${error}`);
    }
  }
}

/**
 * Additive non-fatal Ether doctor diagnostics for lifecycle CLI handlers
 * (issue #608). Absent/skipped Ether stays quiet here; `codeloop ether status`
 * is the full diagnostics surface.
 */
export function renderEtherPreflight(summary?: EtherPreflightSummary | null): void {
  if (!summary) return;
  if (summary.status === 'skipped') return;
  const lines = formatEtherPreflightLines(summary);
  for (const line of lines) {
    console.error(line);
  }
}

/**
 * Renders the plan-artifact summary truthfully (issues #240/Defect 5, #299).
 *
 * `📁 Initialized plan directory` is printed ONLY when a directory was actually
 * created; an existing directory says so. A discovery scaffold names BOTH
 * artifacts — the RCA report and the technical specification — because they no
 * longer carry the same content.
 */
export function printPlanScaffoldSummary(info: {
  readonly type: string;
  readonly directoryCreated: boolean;
  readonly folderName: string;
  readonly planDir: string;
  readonly planPath: string;
  readonly mirrorPath: string;
  readonly summaryPath: string;
}): void {
  const verb = info.directoryCreated
    ? '📁 Initialized plan directory'
    : '📁 Using existing plan directory';
  // Print the ACTUAL target, relative to cwd when it is inside the workspace,
  // otherwise absolute. Always prefixing `artifacts/plans/` named a location
  // that did not exist for `--plan-dir` (issue #240/Defect 5).
  const absoluteDir = path.resolve(info.planDir);
  const relativeDir = path.relative(process.cwd(), absoluteDir);
  const displayDir =
    relativeDir.length > 0 && !relativeDir.startsWith('..') && !path.isAbsolute(relativeDir)
      ? `${relativeDir.split(path.sep).join('/')}/`
      : `${absoluteDir}/`;
  console.log(`${verb}: ${displayDir}`);
  if (info.type === 'discovery') {
    console.log(`  ✓ Discovery Report (discovery): ${path.basename(info.planPath)}`);
    console.log(`  ✓ Specification (implementation): ${path.basename(info.mirrorPath)}`);
  } else {
    console.log(`  ✓ Specification (implementation): ${path.basename(info.planPath)}`);
    // #339 (audit extra E4): one path must be named once. The adoption path
    // hands back `implementation_plan.md` for BOTH `planPath` and
    // `mirrorPath`, and printing it under two labels read as two files.
    if (info.mirrorPath && path.basename(info.mirrorPath) !== path.basename(info.planPath)) {
      console.log(`  ✓ Canonical Mirror  : ${path.basename(info.mirrorPath)}`);
    }
  }
  console.log(`  ✓ Execution Log     : ${path.basename(info.summaryPath)}`);
}

/**
 * Renders the operator-supplied plan summary (issue #267). A supplied plan
 * means NO scaffold happened, so no scaffold line may be printed.
 */
export function printSuppliedPlanSummary(planPath: string, currentStage?: string): void {
  console.log(`📄 Using supplied plan: ${planPath}`);
  if (currentStage === STAGE_IMPLEMENT) {
    console.log(`Next: run codeloop next to obtain the implementer directive.`);
  }
}
