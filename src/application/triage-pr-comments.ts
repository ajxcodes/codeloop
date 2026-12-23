/**
 * codeloop - TriagePrCommentsUseCase (Application Layer)
 *
 * Implements interactive and programmatic PR review comment triage and routing.
 * When PR review comments exist (or are fetched from GitHub), developers can inspect
 * comments categorized by severity and route the pipeline to:
 * - IMPLEMENT (Accept & Fix)
 * - PLAN (Architectural changes needed)
 * - DISCOVERY (Investigate root causes)
 * - COMPLETED (Dismiss/Defer)
 *
 * Strict Hexagonal Architecture: Zero direct I/O, depends only on Domain and Ports.
 */

import {
  StateMachine,
  STAGE_TRIAGE,
  STAGE_IMPLEMENT,
  STAGE_COMPLETED,
  triageTargetStageForAction,
  TriageProposal,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  GATE_TRIAGE,
  NOTE_TRIAGE_ROUTED,
  // Issue #269 (R5): the history note is rendered by the ONE shared
  // renderer, exactly like the operator-facing lines.
  formatTriageDispositionLine,
  StageName,
  IssueNumber,
  ValidationError,
  parseIssueToken,
  NOTE_DISMISS_NO_NOTES,
  NOTE_DISMISS_NO_PR,
  NOTE_DISMISS_NO_GATEWAY,
  NOTE_DISMISS_REFUSED_NOTHING,
  NOTE_DISMISS_REFUSED_SUFFIX,
  DISMISS_CONVERSATION_REPLY_FOOTER,
  DISMISS_INLINE_REPLY_MARKER,
  DISMISS_FAILURE_DETAIL_LIMIT,
  LABEL_DISMISS_THREADS,
  LABEL_DISMISS_CONVERSATION,
  PR_CATEGORY_GENERAL,
  REGEX_DISMISS_CONVERSATION_REFERENCE,
  MSG_DISMISS_NO_THREAD_SUPPORT,
  MSG_DISMISS_NO_CONVERSATION_ID,
  MSG_DISMISS_NO_CONVERSATION_SUPPORT,
  TriageDisposition,
  TriageDispositionAction,
  TriageDispositionSerialized
} from '../domain';
import {
  StateRepository,
  GitHubGateway,
  GitHubGatewayOptions,
  PullRequestReviewComment,
  PlanGeneratorPort,
  WorktreeManagerPort,
  ReviewThread
} from '../ports';
import type { InferBaseBranchUseCase } from './infer-base-branch';
import {
  actionableReviewFeedback,
  feedbackKeyOf,
  feedbackKeysOf,
  prFeedbackKey,
  isDismissalReply,
  isAutomatedSummaryPost,
  isInlineDismissalReply
} from './triage-feedback';

/**
 * The three helpers were MOVED to `./triage-feedback` (issue #269). They are
 * re-exported here so `dist/application` keeps its public API.
 */
export { prFeedbackKey, isDismissalReply, isInlineDismissalReply } from './triage-feedback';

export type TriageAction = TriageDispositionAction;

/**
 * Which GitHub surface a dismissal failure happened on.
 */
export type TriageDismissScope = 'thread' | 'conversation';

export interface TriageDismissFailure {
  readonly scope: TriageDismissScope;
  /** The thread id or the conversation comment id the failure happened on. */
  readonly target: string;
  readonly error: string;
}

/**
 * What the dismissal route actually achieved.
 *
 * The route used to return nothing about its outcome, so the CLI printed an
 * unqualified success line even when a single rejected thread had aborted the
 * whole batch. Every count below is what was really performed.
 */
export interface TriageDismissReport {
  /** False when there was nothing to dismiss (no notes, no PR, no gateway). */
  readonly attempted: boolean;
  /** Why nothing was dismissed, when `attempted` is false. */
  readonly skippedReason?: string;
  readonly threadsReplied: number;
  readonly threadsResolved: number;
  /** Inline threads skipped because the tool's own dismissal reply is already in them. */
  readonly threadsSkipped: number;
  readonly conversationsReplied: number;
  /** Conversation comments that were not answered because they were answered already. */
  readonly conversationsSkipped: number;
  /**
   * The subset of `conversationsSkipped` the PR's own state proves were
   * answered: another comment references their id, or their inline review
   * thread carries the tool's dismissal MARKER. A resolved thread is only
   * closed — the review bot auto-resolves the threads it creates — so its
   * resolution state is not that proof.
   */
  readonly conversationsAlreadyAnswered: number;
  /**
   * The subset of `conversationsSkipped` whose feedback was answered inline in
   * THIS run.
   */
  readonly conversationsDuplicate: number;
  /** Conversation comments ignored because they are not review feedback — the tool's own dismissal reply or the repository's automated summary. */
  readonly conversationsIgnored: number;
  /**
   * Conversation comments ignored because they are prior answers the tool
   * cannot attribute (they carry neither the tool's footer nor its reference).
   * They are reported rather than silently dropped.
   */
  readonly conversationsPriorAnswers: number;
  readonly failures: readonly TriageDismissFailure[];
  /** The GitHub surfaces the dismissal actually acted on. */
  readonly surfaces: readonly string[];
  /**
   * The feedback keys this dismissal actually disposed of, in `feedbackKeyOf`
   * form (`id:<n>` / `body:<text>`) so they are directly comparable with the
   * disposition's `feedbackKeys` and with the detector's key set.
   *
   * A key is here when the route replied to it, resolved it, skipped it because
   * the PR proves it was answered (the tool's own marker, an id-bearing
   * reference, or duplicate inline feedback), or ignored it as one of the tool's
   * own replies / an unattributable prior answer — no run will ever act on those,
   * so excluding them would keep the disposition permanently incomplete.
   *
   * A key is NOT here when its reply or resolve FAILED, or when its thread was
   * never listed: the feedback was not disposed of, and the gate must re-open
   * for it (#336, AC-2).
   */
  readonly handledFeedbackKeys: readonly string[];
}

/**
 * Why a dismissal was refused (#336).
 *
 * A refusal is a NON-write: no disposition, no transition, no save. It is
 * reported on the result instead of thrown so the `--json` document still
 * describes the run and a dry run can predict the same refusal.
 */
export type TriageRefusalCause =
  | 'missing-notes'
  | 'no-pull-request'
  | 'no-gateway'
  | 'nothing-handled'
  | 'approval-required'
  | 'wrong-stage'
  | 'proposal-missing'
  | 'proposal-stale'
  | 'no-open-pr'
  | 'no-checkpoint'
  | 'invalid-input';

export interface TriageRefusal {
  readonly cause: TriageRefusalCause;
  /** Operator-facing; NOTE_DISMISS_REFUSED_SUFFIX applies to dismissal refusals only. */
  readonly reason: string;
}

/**
 * Why a dismissal cannot possibly achieve anything, or null when it can.
 *
 * Pure, and shared by the real path and the dry-run prediction: a simulation
 * that predicted a dismissal the real run refuses would be the same class of
 * lie this issue is about (AC-3).
 */
export function dismissalPreconditionReason(params: {
  readonly notes?: string;
  readonly prNumber: number | null;
  readonly hasGateway: boolean;
  readonly comments: readonly PullRequestReviewComment[];
}): { readonly cause: TriageRefusalCause; readonly note: string } | null {
  if (!params.notes || params.notes.trim().length === 0) {
    return { cause: 'missing-notes', note: NOTE_DISMISS_NO_NOTES };
  }
  if (!params.prNumber) {
    return { cause: 'no-pull-request', note: NOTE_DISMISS_NO_PR };
  }
  if (!params.hasGateway) {
    return { cause: 'no-gateway', note: NOTE_DISMISS_NO_GATEWAY };
  }
  if (params.comments.length === 0) {
    return { cause: 'nothing-handled', note: NOTE_DISMISS_REFUSED_NOTHING };
  }
  return null;
}

/**
 * What a dismissal really performed — the ONE definition (#336, AC-2).
 *
 * The use case refuses a dismissal that performed zero items, and the CLI
 * renders the outcome; if the two computed "performed" differently, "refused
 * for zero items" and "rendered as NOTHING DISMISSED" could disagree.
 */
export function dismissalPerformed(report: {
  readonly threadsReplied: number;
  readonly threadsResolved: number;
  readonly conversationsReplied: number;
}): number {
  return report.threadsReplied + report.threadsResolved + report.conversationsReplied;
}

/**
 * The state the two dismissal jobs share.
 *
 * The inline-thread job WRITES the feedback keys it answered inline and the
 * keys whose thread needs no further answer (the ones that already carry the
 * tool's dismissal marker); the conversation job READS both, so the same
 * feedback is never answered twice. The two sets and the two collections are
 * therefore shared BY REFERENCE, never copied, so an update made by one job
 * is seen by the other.
 */
interface TriageDismissContext {
  readonly gw: GitHubGateway;
  readonly gwOptions: GitHubGatewayOptions;
  readonly prNumber: number;
  readonly notes: string;
  readonly inlineComments: readonly PullRequestReviewComment[];
  readonly conversationComments: readonly PullRequestReviewComment[];
  readonly inlineById: ReadonlyMap<number, PullRequestReviewComment>;
  /** The ids of the conversation comments the PR's state proves were answered. */
  readonly answeredIds: ReadonlySet<number>;
  /** The moment the newest dismissal answer was posted, or null. */
  readonly newestAnswerAt: number | null;
  /** The feedback keys of the inline comments that were answered inline in this run. */
  readonly answeredInlineKeys: Set<string>;
  /**
   * The feedback keys of the inline comments whose thread needs no further
   * answer: the thread carries the tool's dismissal marker, so the feedback
   * was answered — whatever the thread's resolution state says.
   */
  readonly resolvedInlineKeys: Set<string>;
  /**
   * The feedback keys the dismissal actually disposed of (#336, AC-2). A key
   * enters only when its feedback was answered or proven answered; a failure
   * or an unlisted thread contributes nothing.
   */
  readonly handledKeys: Set<string>;
  /** The failures of both jobs, in the order they happened. */
  readonly failures: TriageDismissFailure[];
  /** The GitHub surfaces the dismissal acted on, in the order they were met. */
  readonly surfaces: string[];
}

/**
 * What the inline review-thread job achieved.
 */
type TriageDismissThreadOutcome = Pick<
  TriageDismissReport,
  'threadsReplied' | 'threadsResolved' | 'threadsSkipped'
>;

/**
 * What the PR conversation-comment job achieved.
 */
type TriageDismissConversationOutcome = Pick<
  TriageDismissReport,
  | 'conversationsReplied'
  | 'conversationsSkipped'
  | 'conversationsAlreadyAnswered'
  | 'conversationsDuplicate'
  | 'conversationsIgnored'
  | 'conversationsPriorAnswers'
>;

export interface TriagePrCommentsParams {
  readonly issue?: number | string | null;
  readonly prNumber?: number | null;
  readonly action?: TriageAction;
  readonly notes?: string;
  readonly workspaceDir?: string;
  readonly trackerRepo?: string;
  readonly comments?: readonly PullRequestReviewComment[];
  /**
   * When true, resolve the routing decision and report it, but write nothing:
   * no dismissal, no persisted branch inference, no worktree, no checkpoint
   * save (issue #248 AC-248.5).
   */
  readonly dryRun?: boolean;
  /** Source-qualified evidence keys to cover in `triageDisposition` (issue #574). */
  readonly dispositionEvidenceKeys?: readonly string[];
  /** Non-PR keys (`note:`/`ci:`) among `dispositionEvidenceKeys` (issue #574). */
  readonly nonPrEvidenceKeys?: readonly string[];
  /** Payload override carrying note summaries + proposal notes (issue #574). */
  readonly triagePayloadOverride?: string | null;
  /** An ALREADY APPROVED proposal; presence activates proposal-apply mode. */
  readonly approvedProposal?: TriageProposal;
}

export interface TriagePrCommentsResult {
  readonly success: boolean;
  readonly targetStage: StageName;
  readonly stateMachine: StateMachine;
  readonly prNumber?: number | null;
  readonly comments: readonly PullRequestReviewComment[];
  readonly message: string;
  /** True when this was a simulation (#248). */
  readonly dryRun?: boolean;
  /** True when the checkpoint was written. Always false on a dry run. */
  readonly stateUpdated?: boolean;
  /** The stage a real run would have routed to (#248 dry run). */
  readonly wouldTransitionTo?: StageName;
  /** True when a real run would have provisioned a worktree (#248 dry run). */
  readonly wouldCreateWorktree?: boolean;
  /** True when a real run would have posted dismissal replies (#248 dry run). */
  readonly wouldDismiss?: boolean;
  /**
   * True when a real run would have recorded a disposition (#248 dry run).
   *
   * A dry run reports the disposition as a PREDICTION: it never serialises a
   * `TriageDisposition` (whose `recordedAt` would be a timestamp of a write
   * that never happened), and `dispositionRecorded` stays `false`.
   */
  readonly wouldRecordDisposition?: boolean;
  /** Present for the `dismiss` action: what the dismissal really achieved. */
  readonly dismissal?: TriageDismissReport;
  /**
   * Why the action was refused (#336), or null/absent when it was not.
   *
   * A refusal means NOTHING was written: no disposition, no transition, no
   * save, and the checkpoint stays where it is.
   */
  readonly refused?: TriageRefusal | null;
  /**
   * The recorded triage disposition (issue #269), or `null` when none was
   * recorded (no PR feedback could be read — or this was a dry run).
   */
  readonly disposition?: TriageDispositionSerialized | null;
  /**
   * Whether a disposition was actually WRITTEN. `false` means either the
   * feedback could not be read (the reason is in the CLI's output) or this was
   * a dry run, where the would-be disposition is reported by
   * {@link wouldRecordDisposition} instead.
   */
  readonly dispositionRecorded?: boolean;
}

/**
 * The headline of a comment — the line a reader recognises it by.
 */
function feedbackHeadline(body: string): string {
  for (const line of (body || '').split('\n')) {
    const trimmed = line.trim();
    if (trimmed) return trimmed.length > 200 ? `${trimmed.slice(0, 200)}...` : trimmed;
  }
  return '';
}

/**
 * The reply posted on the PR conversation surface. GitHub has no threaded
 * reply for conversation comments, so the reply quotes the comment it answers.
 */
function buildConversationReply(notes: string, body: string): string {
  return `${notes}\n\n${DISMISS_CONVERSATION_REPLY_FOOTER}\n> ${feedbackHeadline(body)}`;
}

/**
 * Whether a comment is a reply the TOOL posted.
 *
 * MOVED to `./triage-feedback` (issue #269) and re-exported above.
 */

/**
 * The reply posted on an INLINE review thread.
 *
 * It carries the tool's marker: the thread's resolution state is not proof
 * that the feedback was answered (the review bot auto-resolves the threads it
 * creates), so the marker is the only evidence that survives the process.
 */
function buildInlineReply(notes: string): string {
  return `${notes}\n\n${DISMISS_INLINE_REPLY_MARKER}`;
}

/**
 * The ids of the conversation comments the PR's conversation already answers.
 *
 * Every dismissal reply the tool posts carries a reference to the comment it
 * answers (`...#issuecomment-<id>`), so the ids of the comments that were
 * answered can be read back off the PR. This is the dismissal route's ONLY
 * cross-run memory on the conversation surface: it survives the process,
 * because it is derived from the PR's current state.
 */
export function answeredConversationCommentIds(
  comments: readonly PullRequestReviewComment[]
): Set<number> {
  const answered = new Set<number>();
  for (const comment of comments) {
    for (const match of (comment.body || '').matchAll(REGEX_DISMISS_CONVERSATION_REFERENCE)) {
      const id = Number.parseInt(match[1], 10);
      if (Number.isFinite(id)) {
        answered.add(id);
      }
    }
  }
  return answered;
}

/**
 * The moment a comment was posted, or null when it cannot be determined.
 */
function timestampOf(createdAt?: string): number | null {
  if (!createdAt) {
    return null;
  }
  const parsed = Date.parse(createdAt);
  return Number.isNaN(parsed) ? null : parsed;
}

/**
 * The moment the newest dismissal answer on the PR was posted.
 *
 * A dismissal answer is a reply the TOOL posted: it carries the tool's own
 * marker. Replies posted before the tool carried a marker carry none, so they
 * cannot be recognised as answers — see {@link isUnattributablePriorAnswer}.
 */
function newestDismissalAnswerAt(comments: readonly PullRequestReviewComment[]): number | null {
  let newest: number | null = null;
  for (const comment of comments) {
    if (!isDismissalReply(comment.body)) {
      continue;
    }
    const at = timestampOf(comment.createdAt);
    if (at === null) {
      continue;
    }
    if (newest === null || at > newest) {
      newest = at;
    }
  }
  return newest;
}

/**
 * Whether a comment carries review feedback.
 *
 * The gateway classifies every comment it fetches; a comment that carries no
 * review marker at all is classified as GENERAL. Such a comment is not review
 * feedback — it is a note in the conversation.
 */
function carriesReviewFeedback(comment: PullRequestReviewComment): boolean {
  return comment.category !== undefined && comment.category !== PR_CATEGORY_GENERAL;
}

/**
 * Whether a conversation comment is an UNATTRIBUTABLE PRIOR ANSWER.
 *
 * The tool posts as the same account as the human operator, so neither the
 * author nor the content can separate "the tool's own earlier answer" from
 * "the operator's own note". The only reliable discriminator is the tool's
 * marker — and an answer posted before the tool carried one carries none (the
 * 24 replies of the pre-`b36de99` build on PR #261 are exactly that).
 *
 * Such a comment is therefore treated as a PRIOR ANSWER: it is not answered
 * again, because answering it would be a third reply to the same feedback.
 * The rule stays SAFE for genuine human feedback:
 *
 * - it only applies to comments that PREDATE the newest dismissal answer on
 *   the PR — a comment posted after it is new feedback and is answered;
 * - before the tool has dismissed anything on a PR, there is no dismissal
 *   answer to compare against, so every comment is answered;
 * - a comment whose position in time cannot be determined is answered.
 *
 * Every prior answer is reported, so nothing disappears silently.
 */
function isUnattributablePriorAnswer(
  comment: PullRequestReviewComment,
  newestAnswerAt: number | null
): boolean {
  if (newestAnswerAt === null) {
    return false;
  }
  if (carriesReviewFeedback(comment)) {
    return false;
  }
  const at = timestampOf(comment.createdAt);
  if (at === null) {
    return false;
  }
  return at < newestAnswerAt;
}

function failureMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class TriagePrCommentsUseCase {
  private readonly stateRepo: StateRepository;
  private readonly githubGateway?: GitHubGateway;
  private readonly planGenerator?: PlanGeneratorPort;
  private readonly worktreeManager?: WorktreeManagerPort;
  private readonly inferBaseBranchUseCase?: InferBaseBranchUseCase;

  constructor(
    stateRepo: StateRepository,
    githubGateway?: GitHubGateway,
    planGenerator?: PlanGeneratorPort,
    worktreeManager?: WorktreeManagerPort,
    inferBaseBranchUseCase?: InferBaseBranchUseCase
  ) {
    this.stateRepo = stateRepo;
    this.githubGateway = githubGateway;
    this.planGenerator = planGenerator;
    this.worktreeManager = worktreeManager;
    this.inferBaseBranchUseCase = inferBaseBranchUseCase;
  }

  public async execute(params: TriagePrCommentsParams = {}): Promise<TriagePrCommentsResult> {
    const cwd = params.workspaceDir || process.cwd();
    const dryRun = params.dryRun === true;
    const snapshot = await this.stateRepo.load();
    const sm = snapshot ? StateMachine.fromSnapshot(snapshot) : StateMachine.createInitial();

    // The ONE shared grammar (issue #250). The lenient `IssueNumber.tryFrom`
    // silently degraded a garbage token to "no issue named", which is how a
    // bad `--issue` could end up routing a DIFFERENT task's PR feedback.
    const explicitToken = parseIssueToken(params.issue);
    if (explicitToken.kind === 'invalid') {
      throw new ValidationError('issue', explicitToken.raw, explicitToken.message);
    }
    const explicitIssue = explicitToken.kind === 'valid' ? explicitToken.issue : null;
    let inferredIssue = sm.issue;
    if (!explicitIssue && !inferredIssue) {
      inferredIssue = IssueNumber.inferFromPath(cwd);
    }
    const activeIssue = explicitIssue ?? inferredIssue;
    if (activeIssue && sm.issue !== activeIssue) {
      sm.setIssue(activeIssue);
    }

    // Resolve PR Number
    let prNumber = params.prNumber || null;
    if (!prNumber && this.githubGateway?.findPullRequest && activeIssue) {
      try {
        const pr = await this.githubGateway.findPullRequest({
          issueNumber: activeIssue,
          cwd,
          repo: params.trackerRepo
        });
        if (pr && pr.number) {
          prNumber = pr.number;
        }
      } catch {
        // Non-fatal
      }
    }

    // Fetch or use provided comments
    let comments: PullRequestReviewComment[] = params.comments ? [...params.comments] : [];
    if (comments.length === 0 && prNumber && this.githubGateway?.fetchPullRequestComments) {
      try {
        const fetched = await this.githubGateway.fetchPullRequestComments(prNumber, {
          cwd,
          repo: params.trackerRepo
        });
        if (fetched) {
          comments = fetched;
        }
      } catch {
        // Non-fatal
      }
    }

    // Issue #397: the command acts on the SAME set the dispatcher handed the
    // subagent. `comments` stays the RAW fetch because it is also EVIDENCE
    // (own replies prove "already answered"); `actionable` is the set the
    // subagent saw and the only set this command may answer or count.
    const actionable = actionableReviewFeedback(comments);

    // Read-only list mode: no action means display comments without mutating state
    if (!params.action) {
      return {
        success: true,
        targetStage: sm.currentStage,
        stateMachine: sm,
        prNumber,
        comments: actionable,
        dryRun,
        stateUpdated: false,
        message: `Listed ${actionable.length} PR review comment(s) (read-only).`
      };
    }

    const selectedAction: TriageAction = params.action;

    // The dismissal route runs BEFORE the state transition so its outcome can
    // be reported truthfully. It never blocks the transition when it did
    // something: a partial dismissal is reported as partial, not as a failure
    // of the routing. It DOES refuse — writing nothing — when it cannot
    // possibly dismiss anything (#336): a dismissal that posted nothing must
    // never be recorded as a dismissal.
    // On a dry run it does not post at all (#248); it predicts the same
    // precondition the real run enforces, so a simulation cannot promise a
    // dismissal the real run refuses.
    const clearedNotes = (params.notes ?? '').trim();
    const nonPrEvidenceKeys = params.nonPrEvidenceKeys ?? [];
    const hasNonPrEvidence = nonPrEvidenceKeys.length > 0;
    let dismissal: TriageDismissReport | undefined;
    let refused: TriageRefusal | null = null;

    if (selectedAction === 'dismiss') {
      if (!hasNonPrEvidence) {
        const precondition = dismissalPreconditionReason({
          notes: params.notes,
          prNumber,
          hasGateway: this.githubGateway !== undefined,
          comments
        });

        if (precondition) {
          refused = {
            cause: precondition.cause,
            reason: `${precondition.note}${NOTE_DISMISS_REFUSED_SUFFIX}`
          };
        } else if (!dryRun) {
          dismissal = await this.performDismissal({
            prNumber,
            notes: clearedNotes,
            comments,
            cwd,
            repo: params.trackerRepo
          });
          if (!dismissal.attempted || dismissalPerformed(dismissal) === 0) {
            // AC-2: a dismissal that handled zero items is not a dismissal. The
            // report keeps its counts and failures so the operator sees WHY.
            refused = {
              cause: 'nothing-handled',
              reason: `${NOTE_DISMISS_REFUSED_NOTHING}${NOTE_DISMISS_REFUSED_SUFFIX}`
            };
          }
        }
      } else if (!clearedNotes) {
        refused = {
          cause: 'missing-notes',
          reason: `${NOTE_DISMISS_NO_NOTES}${NOTE_DISMISS_REFUSED_SUFFIX}`
        };
      } else if (!dryRun && prNumber && this.githubGateway && actionable.length > 0) {
        dismissal = await this.performDismissal({
          prNumber,
          notes: clearedNotes,
          comments,
          cwd,
          repo: params.trackerRepo
        });
        if (
          !dismissal.attempted ||
          (dismissalPerformed(dismissal) === 0 && dismissal.handledFeedbackKeys.length === 0)
        ) {
          refused = {
            cause: 'nothing-handled',
            reason: `${NOTE_DISMISS_REFUSED_NOTHING}${NOTE_DISMISS_REFUSED_SUFFIX}`
          };
        }
      }
    }

    if (refused) {
      // A refusal writes NOTHING: no transition, no disposition, no save, no
      // worktree. The returned StateMachine is the untouched one.
      return {
        success: false,
        targetStage: sm.currentStage,
        stateMachine: sm,
        prNumber,
        comments: actionable,
        dismissal,
        refused,
        dryRun,
        stateUpdated: false,
        wouldDismiss: false,
        disposition: null,
        dispositionRecorded: false,
        wouldRecordDisposition: false,
        message: dryRun ? `Triage simulated: ${refused.reason}` : `Triage refused: ${refused.reason}`
      };
    }

    const targetStage: StageName = triageTargetStageForAction(selectedAction);

    if (targetStage === STAGE_COMPLETED) {
      sm.setTriagePayload(null);
    } else if (params.triagePayloadOverride !== undefined) {
      sm.setTriagePayload(params.triagePayloadOverride);
    } else if (actionable.length > 0) {
      const formattedComments = actionable
        .map((c) => `- [${c.author || 'Unknown'}]: ${c.body}`)
        .join('\n');
      sm.setTriagePayload(formattedComments);
    } else if (!sm.triagePayload && params.notes) {
      sm.setTriagePayload(params.notes);
    }

    // Ensure state machine is in STAGE_TRIAGE or can transition
    if (sm.currentStage !== STAGE_TRIAGE && sm.canTransition(STAGE_TRIAGE)) {
      sm.transition(STAGE_TRIAGE, {
        note: 'Entering PR comment triage',
        prNumber,
        commentCount: actionable.length
      });
    } else if (sm.currentStage !== STAGE_TRIAGE) {
      throw new Error(`Cannot transition to TRIAGE from ${sm.currentStage}`);
    }

    if (sm.pausedAtGate) {
      sm.resumeFromGate();
    }

    // The DISPOSITION (issue #269): the fact that this pull request's feedback
    // was disposed of. Without it the TRIAGE detector re-detects the very same
    // comments on the next read and routes to TRIAGE again — the livelock.
    //
    // It is recorded for EVERY routing action (the feedback was triaged in all
    // of them), and it is NOT recorded at all when no feedback could be read:
    // an empty key set must never masquerade as "everything was dispositioned".
    //
    // A DRY RUN writes nothing, so it must not shape a `recordedAt` timestamp
    // and call it a recorded fact (issue #248, AC-275.6): it predicts whether a
    // disposition WOULD be recorded instead of serialising one.
    let disposition: TriageDisposition | null = null;
    let dispositionRecorded = false;
    const hasDispositionAnchor = prNumber !== null || activeIssue !== null;

    // A dismissal records ONLY the feedback it actually disposed of (#336,
    // AC-2), plus any non-PR evidence keys it covered (issue #574). The other
    // actions triaged every actionable item (plus covered proposal keys).
    const prKeys =
      selectedAction === 'dismiss' && !dryRun
        ? (dismissal?.handledFeedbackKeys ?? [])
        : feedbackKeysOf(actionable);
    const extraKeys =
      selectedAction === 'dismiss'
        ? (params.dispositionEvidenceKeys ?? []).filter(
            (key) => nonPrEvidenceKeys.includes(key) || prKeys.includes(key)
          )
        : (params.dispositionEvidenceKeys ?? []);
    const coveredKeys = [...new Set([...extraKeys, ...prKeys])];
    const wouldRecordDisposition = hasDispositionAnchor && coveredKeys.length > 0;

    if (!dryRun && hasDispositionAnchor && coveredKeys.length > 0) {
      disposition = TriageDisposition.merge(sm.triageDisposition, {
        prNumber,
        issue: activeIssue ?? null,
        action: selectedAction,
        recordedAt: new Date().toISOString(),
        feedbackKeys: coveredKeys
      });
      dispositionRecorded = true;
    }

    // Transition from STAGE_TRIAGE to targetStage
    let wouldCreateWorktree = false;
    if (sm.canTransition(targetStage)) {
      if (targetStage === STAGE_IMPLEMENT && this.worktreeManager) {
        wouldCreateWorktree = dryRun;
        let baseBranch = sm.baseBranch;
        if (!baseBranch && activeIssue && this.inferBaseBranchUseCase) {
           try {
             const inference = await this.inferBaseBranchUseCase.execute({
               issueNumber: activeIssue,
               workspaceDir: cwd,
               // The default is `persist: true` — a hidden checkpoint write.
               // A dry run must not take it (#248, R14).
               persist: !dryRun && !params.approvedProposal
             });
             if (inference.baseBranch) {
               baseBranch = inference.baseBranch;
               sm.setBaseBranch(baseBranch);
             }
           } catch {
             // Non-fatal
           }
        }
        if (!dryRun) {
          try {
            const worktreeRes = await this.worktreeManager.createWorktree({
              taskId: activeIssue || 'adhoc',
              workspaceDir: cwd,
              baseBranch: baseBranch || 'main'
            });
            sm.setWorktree(worktreeRes);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            return {
              success: false,
              targetStage: sm.currentStage,
              stateMachine: sm,
              prNumber,
              comments: actionable,
              dryRun,
              stateUpdated: false,
              message: `Failed to construct worktree for implementation: ${msg}`
            };
          }
        }
      }

      const ap = params.approvedProposal;
      sm.transition(targetStage, {
        note: ap
          ? ap.approvedBy === 'human'
            ? (params.notes || NOTE_TRIAGE_ROUTED)
            : ('ASSUMED: auto-approved triage ' +
              selectedAction +
              ' (' +
              String(ap.approvedBy) +
              ')' +
              (params.notes ? ' — ' + params.notes : ''))
          : (params.notes || NOTE_TRIAGE_ROUTED),
        prNumber,
        triageAction: selectedAction,
        commentCount: actionable.length,
        ...(ap && ap.approvedBy !== null
          ? {
              approvedBy: ap.approvedBy,
              approvedAt: ap.approvedAt,
              triageApproval: ap.toJSON()
            }
          : {}),
        // Data only: the history records THAT a disposition was taken, and the
        // note says which one. The authoritative copy is the snapshot field.
        ...(dispositionRecorded && disposition
          ? {
              triageDisposition: true,
              dispositionNote: formatTriageDispositionLine(disposition, 'history-note')
            }
          : {})
      });
    }

    if (disposition) {
      sm.setTriageDisposition(disposition);
    }

    if (params.approvedProposal) {
      sm.setLastTriageApproval(params.approvedProposal);
      sm.setTriageProposal(null);
    }

    // A dry run stops before the write: the transition above is in MEMORY only,
    // so the report describes what WOULD be routed (#248).
    if (dryRun) {
      return {
        success: true,
        targetStage,
        stateMachine: sm,
        prNumber,
        comments: actionable,
        dismissal,
        // A prediction, never a written fact: no `disposition` (its
        // `recordedAt` would timestamp a write that did not happen) and
        // `dispositionRecorded` stays false (#248, AC-275.6).
        disposition: null,
        dispositionRecorded: false,
        wouldRecordDisposition,
        dryRun: true,
        stateUpdated: false,
        wouldTransitionTo: targetStage,
        wouldCreateWorktree,
        wouldDismiss: selectedAction === 'dismiss',
        message: `Triage simulated: would route to ${targetStage} with ${actionable.length} comment(s); nothing was written.`
      };
    }

    await this.stateRepo.save(sm.toSnapshot());

    return {
      success: true,
      targetStage,
      stateMachine: sm,
      prNumber,
      comments: actionable,
      dismissal,
      disposition: disposition ? disposition.toJSON() : null,
      dispositionRecorded,
      dryRun: false,
      stateUpdated: true,
      message: `Triage complete: routed to ${targetStage} with ${actionable.length} comment(s).`
    };
  }

  /**
   * Dismisses the triaged feedback on a pull request.
   *
   * Two surfaces carry review feedback: inline review threads (which can be
   * replied to AND resolved) and PR conversation comments (which can only be
   * answered with a comment — GitHub has no "resolve" for them). Both are
   * handled, and each failure is isolated so one rejected comment cannot abort
   * the batch: the report says what was really achieved.
   *
   * The route has NO memory of its own between runs — the in-run set of
   * answered inline comments died with the process, so every run re-answered
   * everything. What the route remembers is therefore derived from the PR's
   * CURRENT state, which survives the process:
   *
   * - an inline comment whose review thread already carries a DISMISSAL MARKER
   *   was answered by an earlier run, so it is skipped. The thread's
   *   resolution state is NOT that proof: the review bot auto-resolves the
   *   threads it creates, so a resolved thread can be unanswered;
   * - a conversation comment whose id another comment REFERENCES was answered
   *   by an earlier run, so it is skipped.
   */
  private async performDismissal(params: {
    prNumber: number | null;
    notes?: string;
    comments: readonly PullRequestReviewComment[];
    cwd: string;
    repo?: string;
  }): Promise<TriageDismissReport> {
    const empty = (attempted: boolean, skippedReason?: string): TriageDismissReport => ({
      attempted,
      skippedReason,
      threadsReplied: 0,
      threadsResolved: 0,
      threadsSkipped: 0,
      conversationsReplied: 0,
      conversationsSkipped: 0,
      conversationsAlreadyAnswered: 0,
      conversationsDuplicate: 0,
      conversationsIgnored: 0,
      conversationsPriorAnswers: 0,
      failures: [],
      surfaces: [],
      handledFeedbackKeys: []
    });

    if (!params.notes) {
      return empty(false, NOTE_DISMISS_NO_NOTES);
    }
    if (!params.prNumber) {
      return empty(false, NOTE_DISMISS_NO_PR);
    }
    const gw = this.githubGateway;
    if (!gw) {
      return empty(false, NOTE_DISMISS_NO_GATEWAY);
    }

    const gwOptions = { cwd: params.cwd, repo: params.repo };
    const failures: TriageDismissFailure[] = [];
    const surfaces: string[] = [];

    // Inline comments are the ones that can belong to a review thread. A
    // comment without a surface is inline — the historical meaning of `id`.
    const inlineComments = params.comments.filter((c) => (c.surface ?? 'inline') !== 'conversation');
    const conversationComments = params.comments.filter((c) => c.surface === 'conversation');

    const inlineById = new Map<number, PullRequestReviewComment>();
    for (const comment of inlineComments) {
      if (typeof comment.id === 'number') {
        inlineById.set(comment.id, comment);
      }
    }

    // --- The PR's current state: what has already been answered --------------
    // Every dismissal reply the tool posts on the conversation surface carries
    // a reference to the comment it answers, so the ids of the comments that
    // were answered can be read back off the PR.
    const answeredIds = answeredConversationCommentIds(params.comments);
    const newestAnswerAt = newestDismissalAnswerAt(params.comments);

    /** The feedback keys of the inline comments that were answered inline. */
    const answeredInlineKeys = new Set<string>();
    /** The feedback keys of the inline comments whose thread needs no further answer. */
    const resolvedInlineKeys = new Set<string>();
    /** The feedback keys this dismissal actually disposed of (#336, AC-2). */
    const handledKeys = new Set<string>();

    // The two jobs below share this context: the inline job fills the two
    // feedback-key sets, the conversation job reads them.
    const context: TriageDismissContext = {
      gw,
      gwOptions,
      prNumber: params.prNumber,
      notes: params.notes,
      inlineComments,
      conversationComments,
      inlineById,
      answeredIds,
      newestAnswerAt,
      answeredInlineKeys,
      resolvedInlineKeys,
      handledKeys,
      failures,
      surfaces
    };

    const threads = await this.triageInlineThreads(context);
    const conversations = await this.dismissConversationComments(context);

    if (failures.length > 0) {
      // The failure details are in the report; the warning keeps the
      // long-standing "failures never block the transition" behaviour visible
      // to a caller that only reads stderr. The detail list is truncated so a
      // run that hit one rate limit on every thread stays readable.
      const shown = failures.slice(0, DISMISS_FAILURE_DETAIL_LIMIT);
      const details = shown.map((f) => `${f.scope} ${f.target}: ${f.error}`).join('; ');
      const rest = failures.length - shown.length;
      console.warn(
        `Warning: failed to dismiss all feedback on PR #${params.prNumber}: ${failures.length} failure(s): ${details}${rest > 0 ? `; ... and ${rest} more` : ''}`
      );
    }

    return {
      attempted: true,
      threadsReplied: threads.threadsReplied,
      threadsResolved: threads.threadsResolved,
      threadsSkipped: threads.threadsSkipped,
      conversationsReplied: conversations.conversationsReplied,
      conversationsSkipped: conversations.conversationsSkipped,
      conversationsAlreadyAnswered: conversations.conversationsAlreadyAnswered,
      conversationsDuplicate: conversations.conversationsDuplicate,
      conversationsIgnored: conversations.conversationsIgnored,
      conversationsPriorAnswers: conversations.conversationsPriorAnswers,
      failures,
      surfaces,
      handledFeedbackKeys: [...handledKeys]
    };
  }

  /**
   * Dismisses the INLINE review threads of the pull request.
   *
   * The inline surface is the only one that can be replied to AND resolved.
   *
   * "Already answered" is decided by EVIDENCE THAT A REPLY WAS MADE — a
   * dismissal marker in the thread — and NEVER by the thread's resolution
   * state: the review bot auto-resolves the threads it creates, so on PR #261
   * 34 of the 64 resolved threads had never been answered by anyone. A
   * resolved thread without a marker is therefore UNANSWERED: it is replied
   * to, and it is not resolved again (it is already closed).
   *
   * The job records the feedback keys it answered inline and the keys whose
   * thread was already answered; the conversation job reads both, so the two
   * sets are shared by reference (see {@link TriageDismissContext}).
   */
  private async triageInlineThreads(
    context: TriageDismissContext
  ): Promise<TriageDismissThreadOutcome> {
    const { gw, gwOptions, prNumber, notes, inlineComments, inlineById, failures, surfaces } = context;
    let threadsReplied = 0;
    let threadsResolved = 0;
    let threadsSkipped = 0;

    const canListThreads = Boolean(gw.listReviewThreads || gw.listUnresolvedReviewThreads);
    if (canListThreads && gw.replyToThread && gw.resolveReviewThread) {
      let threads: ReviewThread[] = [];
      try {
        if (gw.listReviewThreads) {
          // The RESOLVED threads are listed too: a resolved thread that
          // nobody answered still needs its reply.
          threads = await gw.listReviewThreads(prNumber, gwOptions);
        } else {
          threads = (await gw.listUnresolvedReviewThreads!(prNumber, gwOptions)).map((t) => ({
            ...t,
            isResolved: false
          }));
        }
      } catch (err: unknown) {
        failures.push({
          scope: 'thread',
          target: 'review-threads',
          error: failureMessage(err)
        });
      }

      for (const thread of threads) {
        const matched = thread.commentIds.filter((id) => inlineById.has(id));
        if (matched.length === 0) {
          // Not part of the triaged feedback: the thread stays untouched.
          continue;
        }

        // The tool's own replies are EVIDENCE, not feedback: they are never
        // answered, and they never contribute a feedback key.
        const ownReplies = matched.filter((id) =>
          isInlineDismissalReply(inlineById.get(id)?.body || '')
        );
        const feedback = matched.filter(
          (id) => !ownReplies.includes(id) && !isAutomatedSummaryPost(inlineById.get(id)?.body || '')
        );

        if (ownReplies.length > 0) {
          // A reply the TOOL posted is the proof that the feedback was
          // answered — no reply, no resolve: the feedback is dismissed, not
          // dismissed twice.
          threadsSkipped++;
          for (const id of feedback) {
            const comment = inlineById.get(id);
            if (comment) {
              context.resolvedInlineKeys.add(prFeedbackKey(comment.body));
              context.handledKeys.add(feedbackKeyOf(comment));
            }
          }
          continue;
        }

        // Issue #397: every comment this thread matched was a status post (an
        // automated summary), so there is no dispatched feedback to answer.
        // Without this guard the empty `feedback` loop would still post a
        // reply — the same public side effect the conversation surface is
        // being fixed for.
        if (feedback.length === 0) {
          continue;
        }

        try {
          await gw.replyToThread(thread.id, buildInlineReply(notes), gwOptions);
        } catch (err: unknown) {
          // One rejected thread must not abort the batch, and the thread is
          // left open because it was never answered.
          failures.push({ scope: 'thread', target: thread.id, error: failureMessage(err) });
          continue;
        }

        threadsReplied++;
        for (const id of feedback) {
          const comment = inlineById.get(id);
          if (comment) {
            context.answeredInlineKeys.add(prFeedbackKey(comment.body));
            // The reply landed, so the feedback IS disposed of — this is the
            // key the disposition may claim (#336, AC-2).
            context.handledKeys.add(feedbackKeyOf(comment));
            if (thread.isResolved) {
              // The thread is already closed: a reply was what was missing,
              // not a resolve.
              context.resolvedInlineKeys.add(prFeedbackKey(comment.body));
            }
          }
        }

        if (thread.isResolved) {
          // Already resolved by whoever closed it: resolving it again is not
          // required, and the counter must not claim a resolve that did not
          // happen.
          continue;
        }

        try {
          await gw.resolveReviewThread(thread.id, gwOptions);
          threadsResolved++;
        } catch (err: unknown) {
          failures.push({ scope: 'thread', target: thread.id, error: failureMessage(err) });
        }
      }

      if (threadsReplied > 0 || failures.some((f) => f.scope === 'thread')) {
        surfaces.push(LABEL_DISMISS_THREADS);
      }
    } else if (inlineComments.length > 0) {
      failures.push({
        scope: 'thread',
        target: 'unresolved-review-threads',
        error: MSG_DISMISS_NO_THREAD_SUPPORT
      });
    }

    return { threadsReplied, threadsResolved, threadsSkipped };
  }

  /**
   * Dismisses the PR CONVERSATION comments.
   *
   * GitHub has no "resolve" for a conversation comment, so the only way to
   * dismiss one is to answer it with a comment. The job reads the feedback
   * keys the inline job recorded, so the same feedback is never answered
   * twice — neither inline nor on the conversation surface.
   */
  private async dismissConversationComments(
    context: TriageDismissContext
  ): Promise<TriageDismissConversationOutcome> {
    const {
      gw,
      gwOptions,
      prNumber,
      notes,
      conversationComments,
      answeredIds,
      newestAnswerAt,
      answeredInlineKeys,
      resolvedInlineKeys,
      failures,
      surfaces
    } = context;
    let conversationsReplied = 0;
    let conversationsSkipped = 0;
    let conversationsAlreadyAnswered = 0;
    let conversationsDuplicate = 0;
    let conversationsIgnored = 0;
    let conversationsPriorAnswers = 0;

    if (gw.replyToConversationComment) {
      for (const comment of conversationComments) {
        // The tool's own dismissal replies are not review feedback: answering
        // them would make the tool talk to itself.
        if (isDismissalReply(comment.body)) {
          conversationsIgnored++;
          continue;
        }

        // Issue #397, AC3: the repository's own automated summary is a STATUS
        // POST, not feedback. Answering it posts a public reply on a bot
        // banner the subagent was never shown. This guard is independent of
        // the boundary filter in `execute`: a caller that hands us an
        // unfiltered list still cannot make the tool talk to its own build
        // output.
        if (isAutomatedSummaryPost(comment.body)) {
          conversationsIgnored++;
          continue;
        }

        if (typeof comment.id !== 'number') {
          failures.push({
            scope: 'conversation',
            target: 'unknown',
            error: MSG_DISMISS_NO_CONVERSATION_ID
          });
          continue;
        }

        // The PR's state proves this comment was already answered: another
        // comment on the PR references its id.
        if (answeredIds.has(comment.id)) {
          conversationsAlreadyAnswered++;
          conversationsSkipped++;
          context.handledKeys.add(feedbackKeyOf(comment));
          continue;
        }

        // The review bot posts the same feedback inline AND as a conversation
        // summary. Answering it twice would be noise, so a conversation comment
        // whose feedback was already answered inline is skipped — by an
        // earlier run (its thread carries the tool's dismissal marker) or by
        // this one.
        const feedbackKey = prFeedbackKey(comment.body);
        if (resolvedInlineKeys.has(feedbackKey)) {
          conversationsAlreadyAnswered++;
          conversationsSkipped++;
          context.handledKeys.add(feedbackKeyOf(comment));
          continue;
        }
        if (answeredInlineKeys.has(feedbackKey)) {
          conversationsDuplicate++;
          conversationsSkipped++;
          context.handledKeys.add(feedbackKeyOf(comment));
          continue;
        }

        // A prior answer the tool cannot attribute (it carries neither the
        // tool's footer nor its reference). Answering it again would be a
        // third reply to the same feedback. No later run can answer it either,
        // so recording it is what makes the disposition terminal (#336).
        if (isUnattributablePriorAnswer(comment, newestAnswerAt)) {
          conversationsPriorAnswers++;
          context.handledKeys.add(feedbackKeyOf(comment));
          continue;
        }

        try {
          await gw.replyToConversationComment(
            prNumber,
            comment.id,
            buildConversationReply(notes, comment.body),
            gwOptions
          );
          conversationsReplied++;
          context.handledKeys.add(feedbackKeyOf(comment));
        } catch (err: unknown) {
          failures.push({
            scope: 'conversation',
            target: String(comment.id),
            error: failureMessage(err)
          });
        }
      }

      if (
        conversationsReplied > 0 ||
        conversationsSkipped > 0 ||
        conversationsIgnored > 0 ||
        conversationsPriorAnswers > 0 ||
        failures.some((f) => f.scope === 'conversation')
      ) {
        surfaces.push(LABEL_DISMISS_CONVERSATION);
      }
    } else if (conversationComments.length > 0) {
      failures.push({
        scope: 'conversation',
        target: 'conversation-comments',
        error: MSG_DISMISS_NO_CONVERSATION_SUPPORT
      });
    }

    return {
      conversationsReplied,
      conversationsSkipped,
      conversationsAlreadyAnswered,
      conversationsDuplicate,
      conversationsIgnored,
      conversationsPriorAnswers
    };
  }
}
