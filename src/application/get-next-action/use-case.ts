import { GetNextActionParams, NextActionResult, DirectiveResult, StageLeaseView } from './types';
import { StateRepository, ConfigRepository, PlanGeneratorPort, GitHubGateway, WorktreeManagerPort, BuildDetectorPort, GateReportRepositoryPort, WorkspaceMutationProbePort, CritiquePort, CiLogDistillerPort, CommandExecutorPort, CiPollerPort } from '../../ports';
import { ResolveSubagentUseCase } from '../resolve-subagent';
import type { InferBaseBranchUseCase } from '../infer-base-branch';
import type { ImplementationProbe } from '../detect-implementation-diff';
import { StateMachine, parseIssueToken, ValidationError, IssueNumber, STAGE_COMPLETED, STAGE_TRIAGE, NOTE_PAUSED_TRIAGE_GATE, GATE_TRIAGE, STAGE_DISCOVERY, STAGE_INTERVIEW, NOTE_RESTARTED_FROM_COMPLETED, formatTriageGateEndedNote, TRIAGE_EXIT_PULL_REQUEST_TERMINAL, STAGE_INITIALIZED, STAGE_INGEST, STAGE_PLAN, STAGE_APPROVAL, STAGE_IMPLEMENT, STAGE_QUALITY_GATE, STAGE_REVIEW, STAGE_COMMIT, STAGE_AWAIT_CI, NOTE_AWAIT_CI_GATE_TITLE, NOTE_WAITING_FOR_CI_DIRECTIVE_TITLE, StageLease, GATE_CIRCUIT_BREAKER } from '../../domain';
import { resolveCompletedReentry, resolveTriageReentry } from '../lifecycle-reentry-policy';
import { findPullRequestOrNull } from './review-context';
import { detectTriageEvidence } from './review-context';
import { saveContext } from './discovery-context';
import { buildIngestDirective } from './ingest-directive';
import { buildInterviewDirective } from './interview-directive';
import { buildInitializedDirective } from './stage-directives';
import { buildDiscoveryDirective } from './stage-directives';
import { buildPlanDirective } from './stage-directives';
import { buildApprovalDirective } from './stage-directives';
import { buildImplementDirective } from './stage-directives';
import { buildQualityGateDirective } from './gate-directives';
import { buildReviewDirective } from './gate-directives';
import { buildCommitDirective } from './gate-directives';
import { buildTriageDirective } from './gate-directives';
import { buildCompletedDirective } from './gate-directives';
import type { StageDirectiveContext } from './types';
import type { EtherSandboxService } from '../ether-sandbox-service';
import { evaluateAwaitCiGate, recheckCompletedCi, buildCiOutcomeView, resolveCiSettings, type AwaitCiOutcome } from '../await-ci';
import { ensureAwaitCiPoller } from '../ci-poller';
import { createCiCheckFetchCache, enrichCiEvidenceForTriage } from '../ci-evidence';
import {
  resolveLeaseConfig,
  evaluateActiveLease,
  buildLeaseRecoveryPayload
} from '../lease-service';

function toLeaseView(lease: StageLease | null, now: string): StageLeaseView | null {
  if (!lease) {
    return null;
  }
  const remainingMs = Date.parse(lease.expiresAt) - Date.parse(now);
  return {
    leaseId: lease.leaseId,
    stage: lease.stage,
    role: lease.role,
    attempt: lease.attempt,
    acquiredAt: lease.acquiredAt,
    expiresAt: lease.expiresAt,
    ttlSeconds: lease.ttlSeconds,
    expiresInSeconds: Math.max(0, Math.ceil(remainingMs / 1000))
  };
}

export class GetNextActionUseCase {
  readonly stateRepo: StateRepository;
  readonly configRepo: ConfigRepository;
  readonly planGenerator?: PlanGeneratorPort;
  readonly githubGateway?: GitHubGateway;
  readonly resolveSubagentUseCase: ResolveSubagentUseCase;
  readonly worktreeManager?: WorktreeManagerPort;
  readonly buildDetector?: BuildDetectorPort;
  readonly inferBaseBranchUseCase?: InferBaseBranchUseCase;
  /**
   * The implementation-evidence probe (issue #327). `next` consults it at
   * IMPLEMENT to tell "nothing implemented yet" from "implementation present",
   * using the SAME probe the YOLO path and the gate already use (#259).
   */
  readonly implementationProbe?: ImplementationProbe;

  /** The filed gate evidence `next` reads at QUALITY_GATE (issue #337). */
  readonly gateReportRepo?: GateReportRepositoryPort;

  /**
   * The DISCOVERY scoped-write probe (issue #389). When injected, the boundary
   * is measured against a dispatch-time baseline instead of being prose.
   */
  readonly workspaceMutationProbe?: WorkspaceMutationProbePort;

  /** The CI log distiller (issue #578). Optional; absence degrades to fallback. */
  readonly ciLogDistiller?: CiLogDistillerPort;

  /** Optional Ether sandbox provider guidance for the dispatched gate (#608). */
  readonly etherSandboxService?: EtherSandboxService;

  /** Optional command executor for read-only CLI ingest sources (#609). */
  readonly commandExecutor?: CommandExecutorPort;

  /** Optional durable AWAIT_CI background poller (issue #601). */
  readonly ciPoller?: CiPollerPort;

  constructor(
    stateRepo: StateRepository,
    configRepo: ConfigRepository,
    planGenerator?: PlanGeneratorPort,
    githubGateway?: GitHubGateway,
    resolveSubagentUseCase?: ResolveSubagentUseCase,
    worktreeManager?: WorktreeManagerPort,
    buildDetector?: BuildDetectorPort,
    inferBaseBranchUseCase?: InferBaseBranchUseCase,
    // Issue #314: the REVIEW directive resolves Tier 1's binary through this
    // port. Without it the prompt fell back to a hardcoded ~/.local/bin path
    // that `codeloop critique install` never writes.
    critiquePort?: CritiquePort,
    // Issue #327: the implementation-evidence probe. Optional so every existing
    // call site and test keeps working; without it the directive reports the
    // implementation state as UNVERIFIED rather than inventing a claim.
    implementationProbe?: ImplementationProbe,
    // Issue #337: the gate evidence the QUALITY_GATE directive must READ before
    // it tells the operator to file it. Optional: without it the directive
    // keeps its historical dispatch + filing note (unverified).
    gateReportRepo?: GateReportRepositoryPort,
    // Issue #389: the DISCOVERY scoped-write probe. Optional so every existing
    // 1–11 arg call site keeps compiling; without it the boundary is
    // unmeasured and `stageFindings` is absent (never an empty claim).
    workspaceMutationProbe?: WorkspaceMutationProbePort,
    // Issue #578: the CI log distiller. Optional; without it enrichment
    // records the name+URL fallback digest instead of blocking TRIAGE.
    ciLogDistiller?: CiLogDistillerPort,
    // Issue #608: thin Ether sandbox provider guidance on the GATE directive.
    etherSandboxService?: EtherSandboxService,
    // Issue #609: read-only CLI ingest execution via CommandExecutorPort.
    commandExecutor?: CommandExecutorPort,
    // Issue #601: durable AWAIT_CI background poller (optional, last arg so
    // every existing positional call site keeps compiling).
    ciPoller?: CiPollerPort
  ) {
    this.stateRepo = stateRepo;
    this.configRepo = configRepo;
    this.planGenerator = planGenerator;
    this.githubGateway = githubGateway;
    this.resolveSubagentUseCase =
      resolveSubagentUseCase ??
      new ResolveSubagentUseCase(configRepo, githubGateway, undefined, critiquePort, buildDetector);
    this.worktreeManager = worktreeManager;
    this.buildDetector = buildDetector;
    this.inferBaseBranchUseCase = inferBaseBranchUseCase;
    this.implementationProbe = implementationProbe;
    this.gateReportRepo = gateReportRepo;
    this.workspaceMutationProbe = workspaceMutationProbe;
    this.ciLogDistiller = ciLogDistiller;
    this.etherSandboxService = etherSandboxService;
    this.commandExecutor = commandExecutor;
    this.ciPoller = ciPoller;
  }

  public async execute(params: GetNextActionParams = {}): Promise<NextActionResult> {
    const wouldWrite: string[] = [];
    const directive = await this.buildDirective(params, wouldWrite);
    return {
      ...directive,
      dryRun: params.dryRun === true,
      wouldWrite
    };
  }

  async buildDirective(
    params: GetNextActionParams,
    wouldWrite: string[]
  ): Promise<DirectiveResult> {
    const cwd = params.workspaceDir || process.cwd();
    const now =
      typeof params.now === 'string' && params.now.trim().length > 0
        ? params.now
        : new Date().toISOString();
    const snapshot = await this.stateRepo.load();
    const sm = snapshot ? StateMachine.fromSnapshot(snapshot) : StateMachine.createInitial();

    // Issue #301 (absorbing #304): a query never manufactures a checkpoint. A
    // write requires a LOADED snapshot, and `--dry-run` suppresses every write
    // while declaring it. `wouldWrite` is the operator-visible declaration.
    const persisted = snapshot !== null;
    const writesEnabled = persisted && params.dryRun !== true;
    // Issue #578: memoise failed-check fetches by (PR, head SHA) for this run.
    const ciCache = createCiCheckFetchCache();

    const config = this.configRepo.loadConfig({
      customPath: params.configPath,
      cwd
    });

    // Context resolution: explicit issue -> state.issue -> auto-inferred issue.
    // The explicit token goes through the ONE shared grammar (issue #250): the
    // old `IssueNumber.tryFrom` silently degraded a garbage token to "no issue
    // named", which let `next` write a checkpoint for a nonsense issue.
    const explicitToken = parseIssueToken(params.issue);
    if (explicitToken.kind === 'invalid') {
      throw new ValidationError('issue', explicitToken.raw, explicitToken.message);
    }
    const explicitIssue = explicitToken.kind === 'valid' ? explicitToken.issue : null;
    let inferredIssue: number | null = null;

    if (!explicitIssue && !sm.issue) {
      inferredIssue =
        IssueNumber.inferFromPath(sm.worktree?.worktreePath as string | undefined) ??
        IssueNumber.inferFromPath(cwd);
      if (!inferredIssue && sm.worktree?.branch) {
        inferredIssue = IssueNumber.inferFromBranch(sm.worktree.branch);
      }
      if (!inferredIssue && this.worktreeManager && this.worktreeManager.resolveBaseBranch) {
        try {
          const currentBranch = await this.worktreeManager.resolveBaseBranch(cwd);
          inferredIssue = IssueNumber.inferFromBranch(currentBranch);
        } catch {
          // Non-fatal
        }
      }
      if (inferredIssue) {
        if (persisted) {
          sm.setIssue(inferredIssue);
          await saveContext(this, sm, writesEnabled, 'checkpoint: issue (inferred)', wouldWrite);
        }
      }
    }

    let activeIssue = explicitIssue ?? sm.issue ?? inferredIssue;

    // ---- Read-path write contract (issue #237) ------------------------------
    // `codeloop next` is a QUERY. Outside an explicit `--restart` it may write
    // only context fields (issue, baseBranch) and, on a COMPLETED checkpoint
    // with open PR review feedback, route to TRIAGE. It may NEVER advance a
    // stage on its own initiative, and it may NEVER reset a checkpoint.
    //
    // Issue #272 adds ONE more permitted context-field write:
    // `reviewDispatchCount`, recorded when a REVIEW directive is returned so a
    // silently repeated dispatch is observable. It is NOT written while the
    // checkpoint is paused at a gate (`pausedAtGate !== null`): a paused read is
    // not a dispatch. It never advances a stage, and `StateMachine.transition()`
    // resets it when a new REVIEW round begins.
    //
    // Issue #292 extends the same rule to the two early stages:
    // `discoveryDispatchCount` and `planDispatchCount` are context-field writes
    // recorded on a real (non-paused) read, and reset by `transition()` into
    // their stage. They never advance a stage either.
    //
    // The previous implementation inferred operator intent from whether
    // `--issue` merely happened to be supplied, which destroyed COMPLETED
    // checkpoints (planDir, worktree, history, counters) and persisted the
    // forbidden `{ currentStage: "PLAN", planDir: null }` snapshot by reaching
    // `Plan` straight from a reset machine — bypassing TransitionStageUseCase's
    // planDir precondition. The decision now lives in one chokepoint and depends
    // only on explicit intent plus evidence.
    //
    // Issue #351 adds the mirror of that one lifecycle write: a checkpoint at
    // TRIAGE whose pull request is MERGED/CLOSED is advanced to COMPLETED,
    // because the exit condition the directive states would otherwise be a lie.
    // It is the same class of write — evidence-driven, never an invented
    // advance — and it is also declared in `wouldWrite` under `--dry-run`.
    //
    // Issue #575 adds the AWAIT_CI evidence-driven gate writes: `ciWatch`
    // fetch/cache state and the AWAIT_CI -> COMPLETED/TRIAGE transition when a
    // terminal outcome or accepted evidence is measured. A COMPLETED run with a
    // re-checkable watch may likewise move to TRIAGE when new evidence lands.
    // These are the only new permitted writes; `--dry-run` still declares
    // every one in `wouldWrite` and persists nothing.
    //
    // Issue #389 adds ONE more permitted context-field write:
    // `discoveryMutationBaseline`. It is captured at the FIRST real DISCOVERY
    // dispatch read (never while paused at a gate), at most once per round, so
    // the next read can measure writes against it instead of trusting a prompt.
    // It never advances a stage, `transition()` clears it when the round ends,
    // and `--dry-run` declares it in `wouldWrite` rather than persisting it.
    const restartOptIn = params.restart === true;

    // Issue #575: a COMPLETED run whose CI watch timed out, remained pending,
    // failed, or was declined may re-check checks and apply the entry decision.
    let recheckHumanGate: AwaitCiOutcome | null = null;
    if (sm.currentStage === STAGE_COMPLETED && sm.ciWatch) {
      const recheckCtx: StageDirectiveContext = {
        sm,
        config,
        cwd,
        activeIssue,
        baseBranch: sm.baseBranch || 'main',
        taskBranch: sm.worktree?.branch ?? null,
        worktreePath: sm.worktree?.worktreePath ?? null,
        writesEnabled,
        wouldWrite
      };
      const recheck = await recheckCompletedCi(this, recheckCtx, Date.now());
      if (recheck) {
        if (recheck.kind === 'triage' || recheck.kind === 'human_gate' || recheck.changed) {
          await saveContext(
            this,
            sm,
            writesEnabled,
            `checkpoint: CI re-check (${recheck.kind})`,
            wouldWrite
          );
        }
        if (recheck.kind === 'human_gate') {
          recheckHumanGate = recheck;
        }
      }
    }
    if (recheckHumanGate) {
      return {
        currentStage: STAGE_COMPLETED,
        nextStage: STAGE_TRIAGE,
        actionType: 'human_gate',
        title: recheckHumanGate.title ?? NOTE_AWAIT_CI_GATE_TITLE,
        description: recheckHumanGate.description ?? '',
        humanSummary: recheckHumanGate.humanSummary ?? '',
        baseBranch: sm.baseBranch || 'main',
        taskBranch: sm.worktree?.branch ?? null,
        worktreePath: sm.worktree?.worktreePath ?? null,
        triageEvidence: sm.triageEvidence.map((evidence) => evidence.toJSON()),
        pendingProposal:
          sm.triageProposal && sm.triageProposal.approvedBy === null
            ? sm.triageProposal.toJSON()
            : null
      };
    }

    if (sm.currentStage === STAGE_COMPLETED) {
      // Probe the CHECKPOINT's own issue, not `activeIssue`.
      //
      // `activeIssue` prefers an explicit `--issue`, so `next --issue 51`
      // against a checkpoint whose issue is 40 resolved 40's checkpoint against
      // 51's PR feedback — routing one task's state on another task's review
      // comments. The checkpoint's own issue is the subject of the decision;
      // `activeIssue` is only the fallback for a task file written before the
      // issue was recorded (`issue: null`), which cannot be resolved from the
      // checkpoint itself.
      const feedbackIssue = sm.issue ?? activeIssue;
      const rawFeedback = feedbackIssue
        ? await detectTriageEvidence(
            this,
            feedbackIssue,
            cwd,
            sm.triageDisposition,
            sm.triageEvidence,
            { ciCache }
          )
        : null;
      const feedback =
        rawFeedback && sm.triageEntry?.decision === 'declined'
          ? (() => {
              const remaining = rawFeedback.evidence.filter(
                (evidence) => !sm.triageEntry!.covers(evidence.key)
              );
              if (remaining.length === 0) {
                return null;
              }
              return {
                ...rawFeedback,
                evidence: remaining,
                commentCount: remaining.filter(
                  (evidence) => evidence.source === 'pr-comment'
                ).length,
                payload: remaining.map((evidence) => evidence.summary).join('\n')
              };
            })()
          : rawFeedback;
      const decision = resolveCompletedReentry({
        currentStage: sm.currentStage,
        restartOptIn,
        hasOpenReviewFeedback: feedback !== null
      });

      if (decision === 'ROUTE_TRIAGE' && feedback) {
        // Byte-identical to RunLifecycleUseCase's TRIAGE route, now sharing one
        // rule definition (`shouldRouteToTriage`) with it.
        if (sm.canTransition(STAGE_TRIAGE)) {
          sm.setTriageEvidence(feedback.detected);
          sm.setTriagePayload(feedback.payload);
          sm.transition(STAGE_TRIAGE, {
            note: NOTE_PAUSED_TRIAGE_GATE,
            prNumber: feedback.prNumber,
            commentsCount: feedback.commentCount
          });
          // TRIAGE is in HUMAN_WAIT_GATES, so transition() preserves the pause
          // rather than consuming it as a stale mechanical halt.
          sm.pauseAtGate(GATE_TRIAGE);
          let digestChanged = false;
          if (writesEnabled) {
            digestChanged = await enrichCiEvidenceForTriage(
              {
                githubGateway: this.githubGateway,
                ciLogDistiller: this.ciLogDistiller,
                configRepo: this.configRepo
              },
              { sm, config, cwd },
              { currentHeadSha: feedback.headSha ?? sm.ciWatch?.headSha ?? null }
            );
          }
          await saveContext(this,
            sm,
            writesEnabled,
            digestChanged
              ? 'checkpoint: stage TRIAGE (pausedAtGate TRIAGE, CI digest)'
              : 'checkpoint: stage TRIAGE (pausedAtGate TRIAGE)',
            wouldWrite
          );
        }
        // Otherwise the COMPLETED case below reports idle — no mutation at all.
      } else if (decision === 'RESTART' && activeIssue !== null) {
        sm.reset(sm.mode, activeIssue);
        // DISCOVERY, never PLAN: the RCA rule (R1) requires either an opt-in or
        // content evidence, and a freshly reset checkpoint has neither. This is
        // why the forbidden `{ PLAN, planDir: null }` snapshot is structurally
        // unreachable from this path, not merely discouraged by convention.
        sm.transition(STAGE_DISCOVERY, { note: NOTE_RESTARTED_FROM_COMPLETED, restart: true });
        await saveContext(this,
          sm,
          writesEnabled,
          'checkpoint: reset + stage DISCOVERY (--restart)',
          wouldWrite
        );
      }
      // REPORT_IDLE_COMPLETED: no mutation whatsoever. A RESTART with a
      // unresolvable issue falls through to the idle report rather than
      // resetting to a null-issue checkpoint, which is why the guard above is
      // `activeIssue !== null`.
    } else if (persisted && explicitIssue !== null && sm.issue !== explicitIssue) {
      // One of the two fields the query path is always permitted to write.
      sm.setIssue(explicitIssue);
      await saveContext(this, sm, writesEnabled, 'checkpoint: issue', wouldWrite);
    }

    // ---- TRIAGE exit (issue #351) ------------------------------------------
    // NOTE_TRIAGE_GATE_EXIT_CONDITION states TWO endings; until now only the
    // disposition one existed, so a merged/closed PR still demanded `resume` +
    // `triage`. The gate now consults the SAME lookup that routes INTO it (#269),
    // and ends by recording COMPLETED — the stage the run actually reached.
    // Fail closed: an unmeasured state (offline, no gateway, no issue) keeps the
    // gate; only a measured MERGED/CLOSED ends it.
    if (sm.currentStage === STAGE_TRIAGE) {
      const triageIssue = sm.issue ?? activeIssue;
      const pr = triageIssue ? await findPullRequestOrNull(this, triageIssue, cwd) : null;
      const triageDecision = resolveTriageReentry({
        currentStage: sm.currentStage,
        pullRequestState: pr?.state ?? null
      });
      if (triageDecision === 'EXIT_TO_COMPLETED' && pr && sm.canTransition(STAGE_COMPLETED)) {
        const prNumber = pr.number ? pr.number : null;
        // The payload belongs to feedback on a PR that no longer awaits an answer
        // (same rule as `triage completed`, triage-pr-comments.ts).
        sm.setTriagePayload(null);
        sm.transition(STAGE_COMPLETED, {
          note: formatTriageGateEndedNote(pr.state, prNumber),
          prNumber,
          prState: pr.state.toUpperCase(),
          triageExit: TRIAGE_EXIT_PULL_REQUEST_TERMINAL
        });
        // COMPLETED is terminal, so transition() consumes the TRIAGE pause
        // (StateMachine.transition); the operator needs no `resume`.
        await saveContext(this,
          sm,
          writesEnabled,
          `checkpoint: stage COMPLETED (triage PR ${pr.state.toUpperCase()})`,
          wouldWrite
        );
      }
    }

    // Issue #301: a read of an ABSENT checkpoint must still report the issue it
    // was asked about. `sm.issue` alone dropped the explicit `--issue`.
    activeIssue = sm.issue ?? explicitIssue ?? inferredIssue;
    if (!sm.baseBranch && activeIssue && this.inferBaseBranchUseCase) {
      try {
        const inference = await this.inferBaseBranchUseCase.execute({
          issueNumber: activeIssue,
          workspaceDir: cwd,
          // Issue #301: the use case persists the inferred branch itself. A
          // query must not let that leak a write past `--dry-run` / an absent
          // checkpoint — the outer `saveContext` is the ONE seam that decides.
          persist: writesEnabled
        });
        if (inference.baseBranch) {
          sm.setBaseBranch(inference.baseBranch);
          await saveContext(this, sm, writesEnabled, 'checkpoint: baseBranch (inferred)', wouldWrite);
        }
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        console.warn(`[codeloop] Diagnostic: Failed to infer base branch for issue #${activeIssue}: ${errMsg}`);
      }
    }

    const worktreePath = sm.worktree?.worktreePath || null;
    const taskBranch = sm.worktree?.branch || null;
    const baseBranch = sm.baseBranch || 'main';

    // ---- Stage lease lifecycle (issue #606) --------------------------------
    // Evaluate the active lease at the ONE chokepoint after context/issue
    // resolution and before the stage switch. An expired lease is reclaimed,
    // its abandonment counted, and either the breaker trips or the current
    // stage is rebuilt with a recovery payload.
    const leaseConfig = resolveLeaseConfig(config);
    let leaseReclaimed = false;
    let selfCorrectionPayload: string | null = null;
    const saveLeaseContext = async (reason: string): Promise<void> => {
      try {
        await saveContext(this, sm, writesEnabled, reason, wouldWrite);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        console.warn(
          `[codeloop] Warning: could not persist stage lease at ${this.stateRepo.getStateFilePath()}: ${message}`
        );
      }
    };
    const leaseEvaluation = evaluateActiveLease(sm, now);
    if (leaseEvaluation.expired && leaseEvaluation.activeLease) {
      const reclaimed = leaseEvaluation.activeLease;
      leaseReclaimed = true;
      sm.clearActiveLease();
      sm.incrementLeaseAbandonCount();
      if (sm.leaseAbandonCount >= leaseConfig.maxLeaseAbandons) {
        sm.pauseAtGate(GATE_CIRCUIT_BREAKER);
        await saveLeaseContext('checkpoint: stage lease reclaimed (CIRCUIT_BREAKER)');
        return {
          currentStage: sm.currentStage,
          nextStage: sm.currentStage,
          actionType: 'human_gate',
          title: 'Stage Lease Abandonment Circuit Breaker',
          description: `Stage lease ${reclaimed.leaseId} expired and hit the abandonment limit (${sm.leaseAbandonCount}/${leaseConfig.maxLeaseAbandons}). The pipeline is paused at ${GATE_CIRCUIT_BREAKER}; run \`codeloop resume\` to clear the breaker.`,
          humanSummary: `Stage lease ${reclaimed.leaseId} was abandoned ${sm.leaseAbandonCount} time(s), reaching the limit of ${leaseConfig.maxLeaseAbandons}. The pipeline is paused at ${GATE_CIRCUIT_BREAKER}; inspect the workspace and run \`codeloop resume\`.`,
          baseBranch,
          taskBranch,
          worktreePath,
          lease: null,
          leaseReclaimed: true,
          leaseAbandonCount: sm.leaseAbandonCount,
          selfCorrectionPayload: null,
          triageEvidence: sm.triageEvidence.map((evidence) => evidence.toJSON()),
          pendingProposal:
            sm.triageProposal && sm.triageProposal.approvedBy === null
              ? sm.triageProposal.toJSON()
              : null
        };
      }
      await saveLeaseContext('checkpoint: stage lease reclaimed');
      selfCorrectionPayload = buildLeaseRecoveryPayload(
        sm,
        reclaimed,
        now,
        sm.leaseAbandonCount + 1,
        leaseConfig.maxLeaseAbandons
      );
    }

    const ctx: StageDirectiveContext = {
      sm,
      config,
      cwd,
      activeIssue,
      baseBranch,
      taskBranch,
      worktreePath,
      writesEnabled,
      wouldWrite,
      leaseRecoveryPayload: selfCorrectionPayload,
      etherSandboxService: this.etherSandboxService
    };

    let directive: DirectiveResult;
    switch (sm.currentStage) {
      case STAGE_INITIALIZED: {
      directive = buildInitializedDirective(ctx);
      break;
      }

      case STAGE_INGEST: {
      directive = await buildIngestDirective(this, ctx);
      break;
      }

      case STAGE_DISCOVERY: {
      directive = await buildDiscoveryDirective(this, ctx);
      break;
      }

      case STAGE_INTERVIEW: {
      directive = buildInterviewDirective(this, ctx);
      break;
      }

      case STAGE_PLAN: {
      directive = await buildPlanDirective(this, ctx);
      break;
      }

      case STAGE_APPROVAL: {
      directive = await buildApprovalDirective(this, ctx);
      break;
      }

      case STAGE_IMPLEMENT: {
      directive = await buildImplementDirective(this, ctx);
      break;
      }

      case STAGE_QUALITY_GATE: {
      directive = await buildQualityGateDirective(this, ctx);
      break;
      }

      case STAGE_REVIEW: {
      directive = await buildReviewDirective(this, ctx);
      break;
      }

      case STAGE_COMMIT: {
      directive = buildCommitDirective(this, ctx);
      break;
      }

      case STAGE_TRIAGE: {
      const hasPendingProposal =
        sm.triageProposal !== null && sm.triageProposal.approvedBy === null;
      if (!hasPendingProposal && writesEnabled) {
        const triageIssue = sm.issue ?? activeIssue;
        const triagePr = triageIssue
          ? await findPullRequestOrNull(this, triageIssue, cwd)
          : null;
        const openPr = triagePr && triagePr.state === 'OPEN' ? triagePr : null;
        const digestChanged = await enrichCiEvidenceForTriage(
          {
            githubGateway: this.githubGateway,
            ciLogDistiller: this.ciLogDistiller,
            configRepo: this.configRepo
          },
          { sm, config, cwd },
          { currentHeadSha: openPr?.headRefOid ?? null }
        );
        if (digestChanged) {
          await saveContext(
            this,
            sm,
            writesEnabled,
            'checkpoint: TRIAGE CI digest',
            wouldWrite
          );
        }
      }
      directive = buildTriageDirective(this, ctx);
      break;
      }

      case STAGE_AWAIT_CI: {
        const outcome = await evaluateAwaitCiGate(
          this,
          ctx,
          Date.now()
        );
        if (
          outcome.kind === 'wait' &&
          writesEnabled &&
          sm.ciWatch &&
          this.ciPoller
        ) {
          try {
            await ensureAwaitCiPoller(this.ciPoller, {
              sm,
              issue: sm.issue ?? activeIssue,
              workspaceDir: cwd,
              configPath: params.configPath ?? null,
              nowMs: Date.now(),
              intervalMs: resolveCiSettings(config).intervalMs
            });
          } catch {
            // Issue #601: a poller start failure never breaks `next`.
          }
        }
        const ciOutcome =
          buildCiOutcomeView(
            sm.ciWatch,
            outcome.kind === 'wait' ? 'pending' : null
          ) ?? outcome.ciOutcome;
        if (outcome.kind === 'wait') {
          await saveContext(
            this,
            sm,
            writesEnabled,
            'checkpoint: CI watch (waiting)',
            wouldWrite
          );
          const retry = outcome.retryAfterSeconds ?? 1;
          directive = {
            currentStage: STAGE_AWAIT_CI,
            nextStage: STAGE_AWAIT_CI,
            actionType: 'wait',
            retryAfterSeconds: retry,
            title: NOTE_WAITING_FOR_CI_DIRECTIVE_TITLE,
            description: `Waiting for CI checks to settle; retry in ${retry}s.`,
            humanSummary: `Waiting for CI checks to settle; retry in ${retry}s.`,
            baseBranch,
            taskBranch,
            worktreePath,
            ...(outcome.warning ? { warning: outcome.warning } : {}),
            ...(ciOutcome ? { ciOutcome } : {})
          };
        } else if (outcome.kind === 'completed') {
          await saveContext(
            this,
            sm,
            writesEnabled,
            'checkpoint: stage COMPLETED (CI watch)',
            wouldWrite
          );
          const completed = buildCompletedDirective(this, ctx);
          directive = {
            ...completed,
            ...(outcome.warning ? { warning: outcome.warning } : {}),
            ...(outcome.reason
              ? { humanSummary: `${completed.humanSummary} ${outcome.reason}` }
              : {}),
            ...(ciOutcome ? { ciOutcome } : {})
          };
        } else if (outcome.kind === 'triage') {
          if (writesEnabled) {
            await enrichCiEvidenceForTriage(
              {
                githubGateway: this.githubGateway,
                ciLogDistiller: this.ciLogDistiller,
                configRepo: this.configRepo
              },
              { sm, config, cwd },
              { currentHeadSha: sm.ciWatch?.headSha ?? outcome.headSha ?? null }
            );
          }
          await saveContext(
            this,
            sm,
            writesEnabled,
            'checkpoint: stage TRIAGE (CI evidence)',
            wouldWrite
          );
          directive = {
            ...buildTriageDirective(this, ctx),
            ...(ciOutcome ? { ciOutcome } : {})
          };
        } else if (outcome.kind === 'human_gate') {
          await saveContext(
            this,
            sm,
            writesEnabled,
            'checkpoint: AWAIT_CI human gate',
            wouldWrite
          );
          directive = {
            currentStage: STAGE_AWAIT_CI,
            nextStage: STAGE_TRIAGE,
            actionType: 'human_gate',
            title: outcome.title ?? NOTE_AWAIT_CI_GATE_TITLE,
            description: outcome.description ?? '',
            humanSummary: outcome.humanSummary ?? '',
            baseBranch,
            taskBranch,
            worktreePath,
            ...(ciOutcome ? { ciOutcome } : {})
          };
        } else {
          directive = buildCompletedDirective(this, ctx);
        }
        break;
      }

      case STAGE_COMPLETED:
      default: {
      directive = buildCompletedDirective(this, ctx);
      break;
      }
    }

    let finalDirective = directive;
    // A reclaimed lease's recovery payload travels with EVERY role's prompt.
    if (selfCorrectionPayload && finalDirective.invocationPayload) {
      const subagents = finalDirective.invocationPayload.Subagents.map((item) =>
        item.Prompt.includes(selfCorrectionPayload)
          ? item
          : { ...item, Prompt: `${item.Prompt}\n\n${selfCorrectionPayload}` }
      );
      finalDirective = {
        ...finalDirective,
        invocationPayload: {
          ...finalDirective.invocationPayload,
          Subagents: subagents
        }
      };
    }

    let leaseForResult: StageLease | null = sm.activeLease;
    if (finalDirective.actionType === 'subagent' && finalDirective.role) {
      const current = sm.activeLease;
      const reusable =
        current !== null &&
        !current.isExpired(now) &&
        current.stage === sm.currentStage &&
        current.role === finalDirective.role;
      if (!reusable) {
        const acquired = StageLease.acquire({
          issue: sm.issue ?? activeIssue ?? null,
          stage: sm.currentStage,
          role: finalDirective.role,
          attempt: sm.leaseAbandonCount + 1,
          now,
          ttlSeconds: leaseConfig.leaseTtlSeconds
        });
        sm.setActiveLease(acquired);
        await saveLeaseContext('checkpoint: stage lease');
        leaseForResult = acquired;
      } else {
        leaseForResult = current;
      }
    } else if (sm.activeLease) {
      sm.clearActiveLease();
      await saveLeaseContext('checkpoint: release stage lease');
      leaseForResult = null;
    }

    return {
      ...finalDirective,
      lease: toLeaseView(leaseForResult, now),
      leaseReclaimed,
      leaseAbandonCount: sm.leaseAbandonCount,
      selfCorrectionPayload,
      triageEvidence: sm.triageEvidence.map((evidence) => evidence.toJSON()),
      pendingProposal:
        sm.triageProposal && sm.triageProposal.approvedBy === null
          ? sm.triageProposal.toJSON()
          : null
    };
  }
}
