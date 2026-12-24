/**
 * codeloop - DraftCommitUseCase (Application Layer)
 *
 * Coordinates semantic commit drafting:
 * 1. Validates pipeline stage (must be at or transitioning to STAGE_COMMIT).
 * 2. Extracts working or staged diff via CommandExecutorPort.
 * 3. Ingests active issue context via GitHubGateway.
 * 4. Performs pure diff analysis and Conventional Commit drafting via DiffAnalyzer.
 *
 * Strict Hexagonal Architecture: zero direct I/O, zero Node.js built-ins.
 */

import {
  StateMachine,
  STAGE_COMMIT,
  STAGE_REVIEW,
  STAGE_COMPLETED,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  MODE_STANDARD,
  CommitMessage,
  DiffAnalyzer,
  DraftCommitPlan,
  formatCommitBody,
  PublicSanitizer,
  InvalidTransitionError,
  isCommitExcludedPath,
  planDeviationsCommitBody
} from '../domain';
import { assertPlanDeviationsAcknowledged } from './plan-deviation';
import {
  StateRepository,
  CommandExecutorPort,
  GitHubGateway,
  PlanGeneratorPort
} from '../ports';

export interface DraftCommitParams {
  readonly issue?: number | string | null;
  readonly staged?: boolean;
  readonly workingDiff?: string | null;
  readonly baseRef?: string;
  readonly workspaceDir?: string;
  readonly explicitType?: string | null;
  readonly explicitScope?: string | null;
  readonly isBreaking?: boolean;
  readonly userMessage?: string | null;
}

export interface DraftCommitResult {
  readonly plan: DraftCommitPlan;
  readonly commitMessage: CommitMessage;
  readonly diffText: string;
  readonly currentStage: string;
  readonly stateMachine: StateMachine;
  /**
   * Untracked paths the commit WILL include, because the executor stages with
   * `git add -A` (issue #240/Defect 2). The tracked-only diff cannot see them,
   * so the operator's file list omitted files the commit actually contained.
   */
  readonly untrackedFiles: readonly string[];
  /**
   * Exactly what will be staged: the analysed `modifiedFiles` followed by any
   * untracked path not already listed. A SEPARATE array so `DiffAnalyzer`
   * stays pure — the analysed plan's semantics are not mutated.
   */
  readonly listedFiles: readonly string[];
  /**
   * Paths the commit gate EXCLUDES (`.agyloop`, `node_modules`, `artifacts`)
   * and that therefore never reach `listedFiles` (issue #301, absorbing #319).
   *
   * One predicate with `ExecuteCommitUseCase`'s `git rm --cached`, so the
   * printed list and the commit cannot disagree.
   */
  readonly excludedFiles: readonly string[];
}

export class DraftCommitUseCase {
  private readonly stateRepo: StateRepository;
  private readonly commandExecutor: CommandExecutorPort;
  private readonly githubGateway: GitHubGateway;
  private readonly planGenerator?: PlanGeneratorPort;

  constructor(
    stateRepo: StateRepository,
    commandExecutor: CommandExecutorPort,
    githubGateway: GitHubGateway,
    planGenerator?: PlanGeneratorPort
  ) {
    this.stateRepo = stateRepo;
    this.commandExecutor = commandExecutor;
    this.githubGateway = githubGateway;
    this.planGenerator = planGenerator;
  }

  public async execute(params: DraftCommitParams = {}): Promise<DraftCommitResult> {
    const initialDir = params.workspaceDir || process.cwd();
    const snapshot = await this.stateRepo.load();
    const sm = snapshot ? StateMachine.fromSnapshot(snapshot) : StateMachine.createInitial();
    const cwd = sm.worktree?.worktreePath || initialDir;

    const completedRetryCandidate =
      sm.currentStage === STAGE_COMPLETED &&
      typeof params.userMessage === 'string' &&
      params.userMessage.trim().length > 0;
    if (
      sm.currentStage !== STAGE_COMMIT &&
      sm.currentStage !== STAGE_REVIEW &&
      !completedRetryCandidate
    ) {
      throw new InvalidTransitionError(
        sm.currentStage,
        STAGE_COMMIT,
        sm.mode,
        `Cannot draft commit: Pipeline is at '${sm.currentStage}'. Current stage must be '${STAGE_COMMIT}'.`
      );
    }

    // Issue #437: a recorded deviation the operator never acknowledged must not
    // be dropped from the delivered record.
    assertPlanDeviationsAcknowledged(sm, params.issue ?? sm.issue);

    // Extract diff
    let diffText = params.workingDiff || '';

    if (!diffText) {
      if (params.staged) {
        const res = await this.commandExecutor.execute('git diff --cached', { cwd });
        diffText = res.stdout;
      } else if (params.baseRef) {
        const res = await this.commandExecutor.execute(`git diff ${params.baseRef}...HEAD`, { cwd });
        diffText = res.stdout;
      } else {
        const headRes = await this.commandExecutor.execute('git diff HEAD', { cwd });
        if (headRes.stdout.trim()) {
          diffText = headRes.stdout;
        } else {
          const unstagedRes = await this.commandExecutor.execute('git diff', { cwd });
          diffText = unstagedRes.stdout;
        }
      }
    }

    // Issue #240/Defect 2: the count/list must match what `git add -A` will
    // stage. The analysed diff is tracked-only, so untracked paths are collected
    // separately. Staged mode never runs `git add -A`, so it never lists them.
    let untrackedFiles: readonly string[] = [];
    let excludedUntracked: readonly string[] = [];
    if (!params.staged) {
      try {
        const statusRes = await this.commandExecutor.execute('git status --porcelain -uall', { cwd });
        if (typeof statusRes.stdout === 'string') {
          const collected = statusRes.stdout
            .split('\n')
            .filter((line) => line.startsWith('?? '))
            .map((line) => stripPathQuotes(line.slice(3).trim()))
            .filter((entry) => entry.length > 0);
          // Issue #301: `untrackedFiles` is the INCLUDED set the caller marks
          // `(untracked)`; excluded bookkeeping is reported separately.
          excludedUntracked = collected.filter(isCommitExcludedPath);
          untrackedFiles = collected.filter((entry) => !isCommitExcludedPath(entry));
        }
      } catch {
        // A status probe failure must not fail the draft; the list is simply
        // the tracked set the diff already gave us.
      }
    }

    // Resolve issue context
    const issueNum = params.issue || sm.issue;
    let issueTitle: string | null = null;

    if (issueNum) {
      const parsedNum = Number(issueNum);
      if (Number.isInteger(parsedNum) && parsedNum > 0) {
        try {
          const issueContext = await this.githubGateway.fetchIssue(parsedNum, { cwd });
          if (issueContext) {
            issueTitle = issueContext.title;
          }
        } catch {
          // Fallback gracefully without throwing on network failure
        }
      }
    }

    // Run pure diff analysis
    const plan = DiffAnalyzer.analyzeDiff(diffText, {
      issueNumber: issueNum,
      issueTitle,
      explicitType: params.explicitType,
      explicitScope: params.explicitScope,
      isBreaking: params.isBreaking
    });

    let finalCommitMessage = plan.commitMessage;

    if (params.userMessage && typeof params.userMessage === 'string' && params.userMessage.trim()) {
      try {
        finalCommitMessage = CommitMessage.parse(params.userMessage.trim());
      } catch {
        // If not a full conventional message, use it as description
        finalCommitMessage = CommitMessage.create({
          type: plan.inferredType,
          scope: plan.inferredScope,
          description: params.userMessage.trim(),
          isBreaking: plan.isBreaking,
          issueNumber: issueNum ? Number(issueNum) : null
        });
      }
    }

    const sanitizedDesc = PublicSanitizer.sanitizeCommitMessage(finalCommitMessage.description);
    const sanitizedBody = finalCommitMessage.body
      ? PublicSanitizer.sanitizeCommitMessage(finalCommitMessage.body)
      : null;

    // Issue #522, finding 4: the drafted message carries the run's evidence —
    // the approved plan's summary and Test Register plus the gate/review
    // verdicts. An explicit `-m`/`--message-file` suppresses synthesis, and a
    // run whose plan yields nothing keeps the deviations-only body.
    const explicitMessage = Boolean(
      params.userMessage && typeof params.userMessage === 'string' && params.userMessage.trim()
    );
    const draftedBody = explicitMessage
      ? null
      : formatCommitBody({
          planContent: this.readPlanContent(sm, cwd, issueNum),
          history: sm.history
        });
    const resolvedBody =
      sanitizedBody ?? (draftedBody ? PublicSanitizer.sanitizeCommitMessage(draftedBody) : null);

    finalCommitMessage = CommitMessage.create({
      type: finalCommitMessage.type,
      scope: finalCommitMessage.scope,
      description: sanitizedDesc,
      body: planDeviationsCommitBody(resolvedBody, sm.planDeviations),
      isBreaking: finalCommitMessage.isBreaking,
      issueNumber: finalCommitMessage.issueNumber
    });

    const listedFiles = [
      ...plan.modifiedFiles.filter((file) => !isCommitExcludedPath(file)),
      ...untrackedFiles.filter(
        (file) => !isCommitExcludedPath(file) && !plan.modifiedFiles.includes(file)
      )
    ];

    // Issue #301 (absorbing #319): the SAME exclusion predicate the commit uses
    // for `git rm --cached`, applied to both the analysed (tracked) paths and
    // the untracked ones — a tracked `.agyloop/state.json` is untracked by the
    // commit too, so it must never appear in the printed list either.
    const excludedFiles = Array.from(
      new Set([
        ...plan.modifiedFiles.filter(isCommitExcludedPath),
        ...excludedUntracked
      ])
    );

    return {
      plan,
      commitMessage: finalCommitMessage,
      diffText,
      currentStage: sm.currentStage,
      stateMachine: sm,
      untrackedFiles,
      listedFiles,
      excludedFiles
    };
  }

  /**
   * Reads the approved plan document for the commit body (issue #522, finding 4).
   *
   * `resolvePlanFile` verifies existence and has no side effects; the recorded
   * path is tried first, then the recorded `planDir` alone (a legacy checkpoint
   * may point at a path from another workspace). Any failure is non-fatal: a
   * `null` plan simply keeps the pre-change bare `Closes #N` body.
   */
  private readPlanContent(
    sm: StateMachine,
    cwd: string,
    issue: number | string | null
  ): string | null {
    if (!this.planGenerator) return null;

    const recordedPath = sm.approvedPlanPath ?? sm.planPath ?? undefined;
    const issueValue = issue === null || issue === undefined ? undefined : issue;
    const attempts: Array<{
      readonly projectRoot: string;
      readonly planPath?: string | null;
      readonly planDir?: string | null;
      readonly issue?: number | string;
      readonly stage: string;
    }> = [
      {
        projectRoot: cwd,
        planPath: recordedPath,
        planDir: sm.planDir ?? undefined,
        issue: issueValue,
        stage: STAGE_COMMIT
      }
    ];
    if (recordedPath) {
      attempts.push({
        projectRoot: cwd,
        planDir: sm.planDir ?? undefined,
        issue: issueValue,
        stage: STAGE_COMMIT
      });
    }

    for (const attempt of attempts) {
      try {
        const resolved = this.planGenerator.resolvePlanFile(attempt);
        if (!resolved) continue;
        const content = this.planGenerator.readPlanDocument(resolved.planPath);
        if (typeof content === 'string') return content;
      } catch {
        // A missing/unreadable plan is not an error: the body falls back to
        // deviations only, exactly as it did before this change.
      }
    }
    return null;
  }
}

/**
 * Strips the C-style quoting `git status --porcelain` applies to unusual paths.
 * A plain path is returned unchanged.
 */
function stripPathQuotes(raw: string): string {
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
    return raw.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  return raw;
}
