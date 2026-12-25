/**
 * codeloop - ManageTriageUseCase (Application Layer, issue #574)
 *
 * Single orchestrator for operator triage input and routing decisions:
 * - `submitFeedback`: records an `operator-note` evidence item at COMPLETED /
 *   AWAIT_CI (when representable) / TRIAGE with an OPEN PR, deduplicating by key;
 * - `propose`: records a pending `TriageProposal` at TRIAGE without transitioning;
 * - `approve`: applies a non-stale pending proposal once as `approvedBy: human`;
 * - `directRoute`: policy-gated direct `<action>` — refuses when human approval
 *   is required, otherwise atomically proposes + approves + applies once.
 *
 * Strict Hexagonal Architecture: zero filesystem, path or child-process I/O.
 */

import {
  StateMachine,
  TriageProposal,
  TriageEvidence,
  TriageDisposition,
  TriageEntry,
  TriageDispositionAction,
  TriageProposalSerialized,
  TriageDispositionSerialized,
  StageName,
  STAGES,
  STAGE_TRIAGE,
  STAGE_AWAIT_CI,
  TRIAGE_DISPOSITION_ACTIONS,
  TRIAGE_FEEDBACK_STAGES,
  parseIssueToken,
  IssueNumber,
  ValidationError,
  MSG_TRIAGE_ROUTING_REQUIRES_GATE,
  MSG_TRIAGE_FEEDBACK_EMPTY,
  MSG_TRIAGE_FEEDBACK_NO_CHECKPOINT,
  MSG_TRIAGE_PROPOSAL_MISSING,
  MSG_TRIAGE_PROPOSE_DISMISS_NOTES,
  formatTriageFeedbackStageRefusal,
  formatTriageFeedbackNoOpenPrMessage,
  formatTriageProposalStageMessage,
  formatTriageProposalStaleMessage,
  formatTriageApprovalRequiredMessage
} from '../domain';
import type {
  StateRepository,
  GitHubGateway,
  PlanGeneratorPort,
  WorktreeManagerPort,
  PullRequestReviewComment,
  CodeLoopConfig,
  GitHubPullRequestData
} from '../ports';
import type { InferBaseBranchUseCase } from './infer-base-branch';
import {
  TriagePrCommentsUseCase,
  TriageRefusal,
  TriageRefusalCause,
  TriageDismissReport,
  TriageAction,
  TriagePrCommentsResult,
  TriagePrCommentsParams
} from './triage-pr-comments';
import { operatorNoteEvidenceKey } from './triage-feedback';
import {
  readCurrentTriageEvidence,
  resolveEffectiveTriageApproval
} from './triage-policy';

export interface ManageTriageResult {
  readonly success: boolean;
  readonly dryRun: boolean;
  readonly stateUpdated: boolean;
  readonly deduplicated: boolean;
  readonly currentStage: string | null;
  readonly targetStage: string;
  readonly wouldTransitionTo?: StageName;
  readonly wouldCreateWorktree?: boolean;
  readonly wouldDismiss?: boolean;
  readonly wouldRecordDisposition?: boolean;
  readonly prNumber?: number | null;
  readonly comments?: readonly PullRequestReviewComment[];
  readonly dismissal?: TriageDismissReport;
  readonly refused?: TriageRefusal | null;
  readonly disposition?: TriageDispositionSerialized | null;
  readonly dispositionRecorded?: boolean;
  readonly proposal?: TriageProposalSerialized | null;
  readonly pendingProposal?: TriageProposalSerialized | null;
  readonly approvedProposal?: TriageProposalSerialized | null;
  readonly proposalPreview?: {
    readonly action: TriageDispositionAction;
    readonly notes: string;
    readonly evidenceKeys: readonly string[];
  } | null;
  readonly message: string;
}

interface ManageTriageBaseInput {
  readonly success: boolean;
  readonly currentStage: string | null;
  readonly targetStage: string;
  readonly message: string;
  readonly dryRun?: boolean;
  readonly stateUpdated?: boolean;
  readonly deduplicated?: boolean;
}

function buildResult(input: ManageTriageBaseInput & Partial<ManageTriageResult>): ManageTriageResult {
  return {
    success: input.success,
    dryRun: input.dryRun === true,
    stateUpdated: input.stateUpdated === true,
    deduplicated: input.deduplicated === true,
    currentStage: input.currentStage,
    targetStage: input.targetStage,
    ...(input.wouldTransitionTo !== undefined ? { wouldTransitionTo: input.wouldTransitionTo } : {}),
    ...(input.wouldCreateWorktree !== undefined
      ? { wouldCreateWorktree: input.wouldCreateWorktree }
      : {}),
    ...(input.wouldDismiss !== undefined ? { wouldDismiss: input.wouldDismiss } : {}),
    ...(input.wouldRecordDisposition !== undefined
      ? { wouldRecordDisposition: input.wouldRecordDisposition }
      : {}),
    ...(input.prNumber !== undefined ? { prNumber: input.prNumber } : {}),
    ...(input.comments !== undefined ? { comments: input.comments } : {}),
    ...(input.dismissal !== undefined ? { dismissal: input.dismissal } : {}),
    refused: input.refused ?? null,
    disposition: input.disposition !== undefined ? input.disposition : null,
    dispositionRecorded: input.dispositionRecorded === true,
    proposal: input.proposal !== undefined ? input.proposal : null,
    pendingProposal: input.pendingProposal !== undefined ? input.pendingProposal : null,
    approvedProposal:
      input.approvedProposal !== undefined ? input.approvedProposal : null,
    ...(input.proposalPreview !== undefined ? { proposalPreview: input.proposalPreview } : {}),
    message: input.message
  };
}

function pendingJsonFromRaw(raw: unknown): TriageProposalSerialized | null {
  const vo = TriageProposal.fromJSON(raw);
  return vo && vo.approvedBy === null ? vo.toJSON() : null;
}

export class ManageTriageUseCase {
  private readonly stateRepo: StateRepository;
  private readonly githubGateway?: GitHubGateway;
  private readonly triagePrComments: TriagePrCommentsUseCase;

  constructor(
    stateRepo: StateRepository,
    githubGateway?: GitHubGateway,
    planGenerator?: PlanGeneratorPort,
    worktreeManager?: WorktreeManagerPort,
    inferBaseBranchUseCase?: InferBaseBranchUseCase
  ) {
    this.stateRepo = stateRepo;
    this.githubGateway = githubGateway;
    this.triagePrComments = new TriagePrCommentsUseCase(
      stateRepo,
      githubGateway,
      planGenerator,
      worktreeManager,
      inferBaseBranchUseCase
    );
  }

  private explicitIssueOrThrow(issue?: number | string | null): number | null {
    const token = parseIssueToken(issue);
    if (token.kind === 'invalid') {
      throw new ValidationError('issue', token.raw, token.message);
    }
    return token.kind === 'valid' ? token.issue : null;
  }

  private refusal(params: {
    readonly cause: TriageRefusalCause;
    readonly reason: string;
    readonly currentStage: string | null;
    readonly targetStage: string;
    readonly dryRun?: boolean;
    readonly pendingProposal?: TriageProposalSerialized | null;
    readonly message?: string;
  }): ManageTriageResult {
    const dryRun = params.dryRun === true;
    const refused: TriageRefusal = { cause: params.cause, reason: params.reason };
    return buildResult({
      success: false,
      dryRun,
      stateUpdated: false,
      currentStage: params.currentStage,
      targetStage: params.targetStage,
      refused,
      pendingProposal: dryRun ? null : (params.pendingProposal ?? null),
      disposition: null,
      dispositionRecorded: false,
      proposal: null,
      approvedProposal: null,
      message:
        params.message ??
        `${dryRun ? '[dry-run] ' : ''}Triage refused: ${params.reason}`
    });
  }

  private mapApplyResult(params: {
    readonly result: TriagePrCommentsResult;
    readonly dryRun: boolean;
    readonly approved: TriageProposal;
    readonly notes: string;
    readonly evidenceKeys: readonly string[];
    readonly fallbackPendingProposal: TriageProposalSerialized | null;
    readonly dryRunMessage: string;
  }): ManageTriageResult {
    const { result, dryRun, approved } = params;
    const currentStage = result.stateMachine.currentStage;

    if (!result.success) {
      return buildResult({
        success: false,
        dryRun: result.dryRun === true || dryRun,
        stateUpdated: false,
        currentStage,
        targetStage: result.targetStage,
        wouldTransitionTo: result.wouldTransitionTo,
        wouldCreateWorktree: result.wouldCreateWorktree,
        wouldDismiss: result.wouldDismiss,
        wouldRecordDisposition: result.wouldRecordDisposition,
        prNumber: result.prNumber ?? null,
        comments: result.comments ?? [],
        ...(result.dismissal ? { dismissal: result.dismissal } : {}),
        refused: result.refused ?? null,
        disposition: result.disposition ?? null,
        dispositionRecorded: result.dispositionRecorded === true,
        proposal: null,
        pendingProposal: dryRun ? null : params.fallbackPendingProposal,
        approvedProposal: null,
        message: result.message
      });
    }

    if (dryRun) {
      return buildResult({
        success: true,
        dryRun: true,
        stateUpdated: false,
        currentStage,
        targetStage: result.targetStage,
        wouldTransitionTo: result.wouldTransitionTo ?? result.targetStage,
        wouldCreateWorktree: result.wouldCreateWorktree === true,
        wouldDismiss: result.wouldDismiss === true,
        wouldRecordDisposition: result.wouldRecordDisposition === true,
        prNumber: result.prNumber ?? null,
        comments: result.comments ?? [],
        disposition: null,
        dispositionRecorded: false,
        proposal: null,
        pendingProposal: null,
        approvedProposal: null,
        proposalPreview: {
          action: approved.action,
          notes: params.notes,
          evidenceKeys: [...params.evidenceKeys]
        },
        message: params.dryRunMessage.replace('{stage}', result.targetStage)
      });
    }

    return buildResult({
      success: true,
      dryRun: false,
      stateUpdated: result.stateUpdated === true,
      currentStage,
      targetStage: result.targetStage,
      prNumber: result.prNumber ?? null,
      comments: result.comments ?? [],
      ...(result.dismissal ? { dismissal: result.dismissal } : {}),
      refused: null,
      disposition: result.disposition ?? null,
      dispositionRecorded: result.dispositionRecorded === true,
      proposal: null,
      pendingProposal: null,
      approvedProposal: approved.toJSON(),
      message: result.message
    });
  }

  public async submitFeedback(params: {
    issue?: number | string | null;
    text?: string | null;
    workspaceDir?: string;
    dryRun?: boolean;
    config?: CodeLoopConfig;
  }): Promise<ManageTriageResult> {
    const dryRun = params.dryRun === true;
    const cwd = params.workspaceDir || process.cwd();
    const explicitIssue = this.explicitIssueOrThrow(params.issue);
    const snapshot = await this.stateRepo.load();

    if (!snapshot) {
      return this.refusal({
        cause: 'no-checkpoint',
        reason: MSG_TRIAGE_FEEDBACK_NO_CHECKPOINT,
        currentStage: null,
        targetStage: '',
        dryRun
      });
    }

    const rawStage = snapshot.currentStage;
    if (
      !(TRIAGE_FEEDBACK_STAGES as readonly string[]).includes(rawStage) ||
      !(Object.values(STAGES) as string[]).includes(rawStage)
    ) {
      return this.refusal({
        cause: 'wrong-stage',
        reason: formatTriageFeedbackStageRefusal(rawStage),
        currentStage: rawStage,
        targetStage: rawStage,
        dryRun,
        pendingProposal: pendingJsonFromRaw(snapshot.triageProposal)
      });
    }

    const rawText = params.text ?? '';
    if (!rawText.trim()) {
      return this.refusal({
        cause: 'invalid-input',
        reason: MSG_TRIAGE_FEEDBACK_EMPTY,
        currentStage: rawStage,
        targetStage: rawStage,
        dryRun,
        pendingProposal: pendingJsonFromRaw(snapshot.triageProposal)
      });
    }

    const activeIssue =
      explicitIssue ?? snapshot.issue ?? IssueNumber.inferFromPath(cwd) ?? null;
    if (!activeIssue) {
      return this.refusal({
        cause: 'invalid-input',
        reason:
          'Operator triage --feedback requires a task issue number and none could be resolved. Nothing was written.',
        currentStage: rawStage,
        targetStage: rawStage,
        dryRun
      });
    }

    let pr: GitHubPullRequestData | null;
    try {
      pr = this.githubGateway?.findPullRequest
        ? ((await this.githubGateway.findPullRequest({
            issueNumber: activeIssue,
            cwd
          })) as GitHubPullRequestData | null)
        : null;
    } catch {
      pr = null;
    }
    if (
      !pr ||
      String(pr.state).toUpperCase() !== 'OPEN' ||
      typeof pr.number !== 'number' ||
      pr.number <= 0
    ) {
      return this.refusal({
        cause: 'no-open-pr',
        reason: formatTriageFeedbackNoOpenPrMessage(activeIssue),
        currentStage: rawStage,
        targetStage: rawStage,
        dryRun,
        pendingProposal: pendingJsonFromRaw(snapshot.triageProposal)
      });
    }

    const noteKey = operatorNoteEvidenceKey(rawText);
    const sm = StateMachine.fromSnapshot(snapshot);
    const alreadyRecorded = sm.triageEvidence.some(
      (evidence) => evidence.source === 'operator-note' && evidence.key === noteKey
    );

    if (
      alreadyRecorded &&
      (sm.currentStage === STAGE_TRIAGE || sm.triageDisposition?.covers(noteKey) === true)
    ) {
      return buildResult({
        success: true,
        dryRun,
        stateUpdated: false,
        deduplicated: true,
        currentStage: sm.currentStage,
        targetStage: sm.currentStage,
        pendingProposal: dryRun
          ? null
          : sm.triageProposal
            ? sm.triageProposal.toJSON()
            : null,
        disposition: dryRun
          ? null
          : sm.triageDisposition
            ? sm.triageDisposition.toJSON()
            : null,
        dispositionRecorded: false,
        message: dryRun
          ? '[dry-run] Identical operator feedback is already recorded; nothing would be written.'
          : 'Identical operator note already recorded (no-op, nothing written).'
      });
    }

    const openingTriage = sm.currentStage !== STAGE_TRIAGE;
    if (openingTriage && !sm.canTransition(STAGE_TRIAGE)) {
      return this.refusal({
        cause: 'wrong-stage',
        reason: `Cannot open TRIAGE from ${sm.currentStage} to record operator feedback (plan deviation / PLAN_DEVIATION handling applies outside COMPLETED, AWAIT_CI and TRIAGE). Nothing was written.`,
        currentStage: sm.currentStage,
        targetStage: sm.currentStage,
        dryRun
      });
    }

    if (dryRun) {
      return buildResult({
        success: true,
        dryRun: true,
        stateUpdated: false,
        deduplicated: false,
        currentStage: sm.currentStage,
        targetStage: STAGE_TRIAGE,
        ...(openingTriage ? { wouldTransitionTo: STAGE_TRIAGE } : {}),
        proposal: null,
        approvedProposal: null,
        pendingProposal: null,
        disposition: null,
        dispositionRecorded: false,
        message:
          '[dry-run] Would record operator feedback note at TRIAGE without creating a task; nothing was written.'
      });
    }

    if (sm.issue !== activeIssue) {
      sm.setIssue(activeIssue);
    }
    if (!alreadyRecorded) {
      const noteEvidence = new TriageEvidence({
        source: 'operator-note',
        key: noteKey,
        summary: 'operator note: ' + rawText.trim().replace(/\s+/g, ' '),
        issue: activeIssue,
        prNumber: pr.number,
        headSha: null,
        meta: { note: rawText.trim() },
        recordedAt: new Date().toISOString()
      });
      sm.setTriageEvidence([...sm.triageEvidence, noteEvidence]);
      const existingPayload = (sm.triagePayload ?? '').trim();
      if (!existingPayload) {
        sm.setTriagePayload(noteEvidence.summary);
      } else if (!existingPayload.includes(noteEvidence.summary)) {
        sm.setTriagePayload(`${existingPayload}\n${noteEvidence.summary}`);
      }
    }
    if (sm.currentStage === STAGE_AWAIT_CI) {
      const keys = [...new Set(sm.triageEvidence.map((evidence) => evidence.key))];
      sm.setTriageEntry(
        new TriageEntry({
          decision: 'accepted',
          evidenceKeys: keys,
          recordedAt: new Date().toISOString()
        })
      );
    }
    if (openingTriage) {
      sm.transition(STAGE_TRIAGE, {
        note: 'Operator feedback recorded via triage --feedback',
        prNumber: pr.number,
        source: 'operator-feedback'
      });
      if (sm.pausedAtGate) {
        sm.resumeFromGate();
      }
    }

    await this.stateRepo.save(sm.toSnapshot());

    return buildResult({
      success: true,
      dryRun: false,
      stateUpdated: true,
      deduplicated: false,
      currentStage: sm.currentStage,
      targetStage: STAGE_TRIAGE,
      pendingProposal: sm.triageProposal ? sm.triageProposal.toJSON() : null,
      disposition: sm.triageDisposition ? sm.triageDisposition.toJSON() : null,
      dispositionRecorded: false,
      message: 'Operator feedback recorded as note evidence at TRIAGE.'
    });
  }

  public async propose(params: {
    issue?: number | string | null;
    action?: string | null;
    notes?: string;
    workspaceDir?: string;
    dryRun?: boolean;
    config?: CodeLoopConfig;
  }): Promise<ManageTriageResult> {
    const dryRun = params.dryRun === true;
    const cwd = params.workspaceDir || process.cwd();
    const explicitIssue = this.explicitIssueOrThrow(params.issue);
    const snapshot = await this.stateRepo.load();

    if (!snapshot || snapshot.currentStage !== STAGE_TRIAGE) {
      const stage = snapshot?.currentStage ?? 'none';
      return this.refusal({
        cause: 'wrong-stage',
        reason: formatTriageProposalStageMessage(stage),
        currentStage: snapshot?.currentStage ?? null,
        targetStage: snapshot?.currentStage ?? STAGE_TRIAGE,
        dryRun,
        pendingProposal: snapshot ? pendingJsonFromRaw(snapshot.triageProposal) : null
      });
    }

    const action = (params.action ?? '').trim().toLowerCase();
    if (!(TRIAGE_DISPOSITION_ACTIONS as readonly string[]).includes(action)) {
      return this.refusal({
        cause: 'invalid-input',
        reason: `Invalid triage proposal action '${params.action ?? ''}'. Must be one of: ${TRIAGE_DISPOSITION_ACTIONS.join(', ')}. Nothing was written.`,
        currentStage: STAGE_TRIAGE,
        targetStage: STAGE_TRIAGE,
        dryRun,
        pendingProposal: pendingJsonFromRaw(snapshot.triageProposal)
      });
    }

    const notes = (params.notes ?? '').trim();
    if (action === 'dismiss' && !notes) {
      return this.refusal({
        cause: 'missing-notes',
        reason: MSG_TRIAGE_PROPOSE_DISMISS_NOTES,
        currentStage: STAGE_TRIAGE,
        targetStage: STAGE_TRIAGE,
        dryRun,
        pendingProposal: pendingJsonFromRaw(snapshot.triageProposal)
      });
    }

    const activeIssue =
      explicitIssue ?? snapshot.issue ?? IssueNumber.inferFromPath(cwd) ?? null;
    if (!activeIssue) {
      return this.refusal({
        cause: 'invalid-input',
        reason:
          'Triage propose requires a task issue number and none could be resolved. Nothing was written.',
        currentStage: STAGE_TRIAGE,
        targetStage: STAGE_TRIAGE,
        dryRun
      });
    }

    const sm = StateMachine.fromSnapshot(snapshot);
    const current = await readCurrentTriageEvidence(
      { githubGateway: this.githubGateway },
      {
        issue: activeIssue,
        cwd,
        disposition: sm.triageDisposition,
        triageEvidence: sm.triageEvidence
      }
    );

    if (dryRun) {
      return buildResult({
        success: true,
        dryRun: true,
        stateUpdated: false,
        currentStage: STAGE_TRIAGE,
        targetStage: STAGE_TRIAGE,
        proposal: null,
        approvedProposal: null,
        pendingProposal: null,
        disposition: null,
        dispositionRecorded: false,
        proposalPreview: {
          action: action as TriageDispositionAction,
          notes,
          evidenceKeys: [...current.keys]
        },
        message:
          '[dry-run] Would record pending triage proposal without transitioning; nothing was written.'
      });
    }

    const proposal = new TriageProposal({
      action: action as TriageDispositionAction,
      notes,
      evidenceKeys: current.keys,
      proposedAt: new Date().toISOString()
    });
    if (sm.issue !== activeIssue) {
      sm.setIssue(activeIssue);
    }
    sm.setTriageProposal(proposal);
    await this.stateRepo.save(sm.toSnapshot());

    return buildResult({
      success: true,
      dryRun: false,
      stateUpdated: true,
      currentStage: STAGE_TRIAGE,
      targetStage: STAGE_TRIAGE,
      proposal: proposal.toJSON(),
      pendingProposal: proposal.toJSON(),
      approvedProposal: null,
      disposition: sm.triageDisposition ? sm.triageDisposition.toJSON() : null,
      dispositionRecorded: false,
      message:
        'Pending triage proposal saved at TRIAGE (no transition). A human approves with codeloop triage approve.'
    });
  }

  public async approve(params: {
    issue?: number | string | null;
    workspaceDir?: string;
    dryRun?: boolean;
    config?: CodeLoopConfig;
  }): Promise<ManageTriageResult> {
    const dryRun = params.dryRun === true;
    const cwd = params.workspaceDir || process.cwd();
    const explicitIssue = this.explicitIssueOrThrow(params.issue);
    const snapshot = await this.stateRepo.load();

    if (!snapshot || snapshot.currentStage !== STAGE_TRIAGE) {
      const stage = snapshot?.currentStage ?? 'none';
      return this.refusal({
        cause: 'wrong-stage',
        reason: formatTriageProposalStageMessage(stage),
        currentStage: snapshot?.currentStage ?? null,
        targetStage: snapshot?.currentStage ?? STAGE_TRIAGE,
        dryRun,
        pendingProposal: snapshot ? pendingJsonFromRaw(snapshot.triageProposal) : null
      });
    }

    const proposal = TriageProposal.fromJSON(snapshot.triageProposal);
    if (!proposal || proposal.approvedBy !== null) {
      return this.refusal({
        cause: 'proposal-missing',
        reason: MSG_TRIAGE_PROPOSAL_MISSING,
        currentStage: STAGE_TRIAGE,
        targetStage: STAGE_TRIAGE,
        dryRun,
        pendingProposal: proposal && proposal.approvedBy === null ? proposal.toJSON() : null
      });
    }

    const activeIssue = explicitIssue ?? snapshot.issue ?? null;
    if (!activeIssue) {
      return this.refusal({
        cause: 'invalid-input',
        reason:
          'Triage approve requires a task issue number and none could be resolved. Nothing was written.',
        currentStage: STAGE_TRIAGE,
        targetStage: STAGE_TRIAGE,
        dryRun,
        pendingProposal: proposal.toJSON()
      });
    }

    const sm = StateMachine.fromSnapshot(snapshot);
    const current = await readCurrentTriageEvidence(
      { githubGateway: this.githubGateway },
      {
        issue: activeIssue,
        cwd,
        disposition: TriageDisposition.fromJSON(snapshot.triageDisposition ?? null),
        triageEvidence: sm.triageEvidence
      }
    );

    if (proposal.isStale(current.keys)) {
      const newKeys = current.keys.filter((key) => !proposal.evidenceKeys.includes(key));
      const removedKeys = proposal.evidenceKeys.filter(
        (key) => !current.keys.includes(key)
      );
      const details: string[] = [];
      if (newKeys.length > 0) {
        details.push(`new evidence keys: ${newKeys.join(', ')}`);
      }
      if (removedKeys.length > 0) {
        details.push(`no longer current keys: ${removedKeys.join(', ')}`);
      }
      const reason = formatTriageProposalStaleMessage(details.join('; '));
      return buildResult({
        success: false,
        dryRun,
        stateUpdated: false,
        currentStage: STAGE_TRIAGE,
        targetStage: STAGE_TRIAGE,
        refused: { cause: 'proposal-stale', reason },
        proposal: null,
        approvedProposal: null,
        pendingProposal: dryRun ? null : proposal.toJSON(),
        disposition: null,
        dispositionRecorded: false,
        message: `${dryRun ? '[dry-run] ' : ''}Triage refused: ${reason}`
      });
    }

    const approved = proposal.approve('human', new Date().toISOString());
    const nonPr = proposal.evidenceKeys.filter(
      (key) => !key.startsWith('id:') && !key.startsWith('body:')
    );
    const payloadOverride =
      current.payload +
      (proposal.notes ? (current.payload ? '\n' : '') + proposal.notes : '');

    const delegateParams: TriagePrCommentsParams = {
      issue: activeIssue,
      action: proposal.action,
      notes: proposal.notes,
      workspaceDir: cwd,
      dryRun,
      dispositionEvidenceKeys: proposal.evidenceKeys,
      nonPrEvidenceKeys: nonPr,
      triagePayloadOverride: payloadOverride,
      approvedProposal: approved
    };
    const result = await this.triagePrComments.execute(delegateParams);

    return this.mapApplyResult({
      result,
      dryRun,
      approved,
      notes: proposal.notes,
      evidenceKeys: proposal.evidenceKeys,
      fallbackPendingProposal: proposal.toJSON(),
      dryRunMessage:
        '[dry-run] Would apply approved triage proposal to {stage}; nothing was written.'
    });
  }

  public async directRoute(params: {
    issue?: number | string | null;
    action: TriageAction;
    notes?: string;
    workspaceDir?: string;
    dryRun?: boolean;
    config?: CodeLoopConfig;
  }): Promise<ManageTriageResult> {
    const dryRun = params.dryRun === true;
    const cwd = params.workspaceDir || process.cwd();
    const explicitIssue = this.explicitIssueOrThrow(params.issue);
    const snapshot = await this.stateRepo.load();

    if (!snapshot || snapshot.currentStage !== STAGE_TRIAGE) {
      return buildResult({
        success: false,
        dryRun,
        stateUpdated: false,
        currentStage: snapshot?.currentStage ?? null,
        targetStage: snapshot?.currentStage ?? STAGE_TRIAGE,
        refused: { cause: 'wrong-stage', reason: MSG_TRIAGE_ROUTING_REQUIRES_GATE },
        proposal: null,
        pendingProposal: dryRun
          ? null
          : snapshot
            ? pendingJsonFromRaw(snapshot.triageProposal)
            : null,
        approvedProposal: null,
        disposition: null,
        dispositionRecorded: false,
        message: MSG_TRIAGE_ROUTING_REQUIRES_GATE
      });
    }

    if (!(TRIAGE_DISPOSITION_ACTIONS as readonly string[]).includes(params.action)) {
      return this.refusal({
        cause: 'invalid-input',
        reason: `Invalid triage action '${String(params.action)}'. Must be one of: ${TRIAGE_DISPOSITION_ACTIONS.join(', ')}. Nothing was written.`,
        currentStage: STAGE_TRIAGE,
        targetStage: STAGE_TRIAGE,
        dryRun
      });
    }

    const sm = StateMachine.fromSnapshot(snapshot);
    const activeIssue =
      explicitIssue ?? sm.issue ?? IssueNumber.inferFromPath(cwd) ?? null;

    const current = activeIssue
      ? await readCurrentTriageEvidence(
          { githubGateway: this.githubGateway },
          {
            issue: activeIssue,
            cwd,
            disposition: sm.triageDisposition,
            triageEvidence: sm.triageEvidence
          }
        )
      : {
          keys: [] as readonly string[],
          evidence: [],
          hasOperatorNotes: false,
          payload: '',
          prNumber: null
        };
    const policy = resolveEffectiveTriageApproval({
      config: params.config,
      mode: sm.mode,
      hasOperatorNotes: current.hasOperatorNotes
    });

    if (policy.requiresHumanApproval || policy.autoApprovedBy === null) {
      const reason = formatTriageApprovalRequiredMessage(params.action);
      return buildResult({
        success: false,
        dryRun,
        stateUpdated: false,
        currentStage: STAGE_TRIAGE,
        targetStage: STAGE_TRIAGE,
        refused: { cause: 'approval-required', reason },
        proposal: null,
        approvedProposal: null,
        pendingProposal: null,
        disposition: null,
        dispositionRecorded: false,
        wouldRecordDisposition: false,
        wouldTransitionTo: undefined,
        message: `${dryRun ? '[dry-run] ' : ''}Triage refused: ${reason}`
      });
    }

    const notes = (params.notes ?? '').trim();
    const approved = new TriageProposal({
      action: params.action,
      notes,
      evidenceKeys: current.keys,
      proposedAt: new Date().toISOString()
    }).approve(policy.autoApprovedBy, new Date().toISOString());

    const nonPr = current.keys.filter(
      (key) => !key.startsWith('id:') && !key.startsWith('body:')
    );
    const result = await this.triagePrComments.execute({
      issue: activeIssue ?? undefined,
      action: params.action,
      notes: params.notes,
      workspaceDir: cwd,
      dryRun,
      dispositionEvidenceKeys: current.keys,
      nonPrEvidenceKeys: nonPr,
      triagePayloadOverride: current.keys.length > 0 ? current.payload : undefined,
      approvedProposal: approved
    });

    return this.mapApplyResult({
      result,
      dryRun,
      approved,
      notes,
      evidenceKeys: current.keys,
      fallbackPendingProposal: null,
      dryRunMessage:
        '[dry-run] Would route to {stage} under auto-approved triage policy; nothing was written.'
    });
  }
}
