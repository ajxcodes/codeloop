import { resolveCommandContext } from '../scope';
import { printTriageRefusal, formatStageBadge, printTriageDismissOutcome } from '../formatting';
import { EXIT_CODE_SUCCESS, EXIT_CODE_FAILURE, TRIAGE_DISPOSITION_ACTIONS, formatTriageActionList, STAGE_TRIAGE, MSG_TRIAGE_ROUTING_REQUIRES_GATE, formatTriageActionSideEffects, NOTE_TRIAGE_REFUSAL_NO_TRANSITION, NOTE_TRIAGE_STATE_UNCHANGED, LABEL_TRIAGE_DISPOSITION, NOTE_TRIAGE_DISPOSITION_REFUSED, NOTE_TRIAGE_DRY_RUN_DISMISS, formatTriageDispositionLine, NOTE_TRIAGE_DISPOSITION_NOT_RECORDED, NOTE_TRIAGE_GATE_EXIT_CONDITION } from '../../../domain';
import { TriageAction, TriagePrCommentsUseCase, ManageTriageUseCase } from '../../../application';
import type { ManageTriageResult } from '../../../application';
import { MSG_TRIAGE_FEEDBACK_EMPTY } from '../../../domain';
import type { CliCommandContext } from '../context';

export async function runCritiqueCommand(cliContext: CliCommandContext): Promise<number> {
  const { options, manageCritiqueUseCase } = cliContext;

  const sub = options.critiqueSubcommand || 'status';
  switch (sub) {
    case 'status': {
      const status = await manageCritiqueUseCase.getStatus(process.cwd());
      if (options.json) {
        console.log(JSON.stringify({ dryRun: false, ...status }, null, 2));
        return EXIT_CODE_SUCCESS;
      }

      console.log('\n=== CodeLoop: Critique CLI Status ===');
      console.log(`Resolution Source : ${status.resolution.source}`);
      console.log(`Resolved Path     : ${status.resolution.path || 'Not found'}`);
      console.log(`Installed Version : ${status.versionInfo.currentVersion ? `v${status.versionInfo.currentVersion}` : 'Not installed'}`);
      console.log(`Latest Version    : ${status.versionInfo.latestVersion ? `v${status.versionInfo.latestVersion}` : 'Unknown (offline or pending)'}`);
      if (status.versionInfo.lastCheckedAt) {
        console.log(`Last Checked At   : ${new Date(status.versionInfo.lastCheckedAt).toLocaleString()}`);
      }
      console.log(`Update Available  : ${status.versionInfo.isOutdated ? 'YES ⚠️' : 'NO ✓'}`);

      if (status.versionInfo.isOutdated) {
        console.log(`\n💡 A new version of critique is available (v${status.versionInfo.currentVersion} -> v${status.versionInfo.latestVersion}).`);
        console.log('   Run `codeloop critique update` to upgrade.\n');
      } else if (!status.resolution.isAvailable) {
        console.log('\n⚠️  Critique CLI is not installed.');
        console.log('   Run `codeloop critique install` to install it automatically.\n');
      } else {
        console.log('\n✓ Critique CLI is installed and up to date.\n');
      }
      return EXIT_CODE_SUCCESS;
    }

    case 'install': {
      console.log(
        options.dryRun ? '\n📥 Simulating Critique CLI installation...' : '\n📥 Installing Critique CLI...'
      );
      const result = await manageCritiqueUseCase.install({
        force: options.force,
        dryRun: options.dryRun
      });
      if (result.success) {
        if (options.dryRun) {
          console.log(`[dry-run] Would install critique v${result.version} to:`);
          console.log(`  ${result.targetPath}`);
          console.log('  Nothing was downloaded or written.\n');
          return EXIT_CODE_SUCCESS;
        }
        console.log(`✓ Successfully installed critique v${result.version} to:`);
        console.log(`  ${result.targetPath}\n`);
        return EXIT_CODE_SUCCESS;
      } else {
        console.error(`✗ Installation failed: ${result.error || 'Unknown error'}\n`);
        return EXIT_CODE_FAILURE;
      }
    }

    case 'update': {
      console.log(
        options.dryRun ? '\n🔄 Simulating Critique CLI update...' : '\n🔄 Updating Critique CLI...'
      );
      const result = await manageCritiqueUseCase.update({ dryRun: options.dryRun });
      if (result.success) {
        if (options.dryRun) {
          console.log(`[dry-run] Would update critique to v${result.version} at:`);
          console.log(`  ${result.targetPath}`);
          console.log('  Nothing was downloaded or written.\n');
          return EXIT_CODE_SUCCESS;
        }
        console.log(`✓ Successfully updated critique to v${result.version} at:`);
        console.log(`  ${result.targetPath}\n`);
        return EXIT_CODE_SUCCESS;
      } else {
        console.error(`✗ Update failed: ${result.error || 'Unknown error'}\n`);
        return EXIT_CODE_FAILURE;
      }
    }

    default: {
      console.error(`Error: Unknown critique subcommand "${sub}". Available: status, install, update.\n`);
      return EXIT_CODE_FAILURE;
    }
  }
}

export async function runTriageCommand(cliContext: CliCommandContext): Promise<number> {
  const { options, stateRepo, issueValue, githubGateway, planGenerator, worktreeManager, makeInferBaseBranchUseCase, config, lifecycleWorkspaceDir } = cliContext;

  const rawAction = options.triageAction ? options.triageAction.toLowerCase() : null;
  // ONE source: the parser validates against the same frozen action list the
  // prompts, the help text and the hint render (issue #241, D4).
  const validActions: readonly TriageAction[] = TRIAGE_DISPOSITION_ACTIONS;
  const proposalSubcommands = ['propose', 'approve'];
  if (
    rawAction &&
    !(validActions as readonly string[]).includes(rawAction) &&
    !proposalSubcommands.includes(rawAction)
  ) {
    console.error(`Error: Unrecognized triage action '${options.triageAction}'. Available: ${formatTriageActionList(', ')}.`);
    return EXIT_CODE_FAILURE;
  }
  const action = (rawAction && (validActions as readonly string[]).includes(rawAction) ? rawAction : undefined) as TriageAction | undefined;

  try {
    // The scope resolution lives INSIDE the try (issue #250, review N1): an
    // unreadable NAMED checkpoint must be REPORTED as a triage failure,
    // not thrown out of `runCli` as a raw stack. Before #250 the checkpoint
    // was read inside the use case, i.e. inside this try — that contract is
    // restored here.
    const ctx = await resolveCommandContext(stateRepo, issueValue);

    const failEarly = (cause: string, text: string): number => {
      if (options.json) {
        console.log(
          JSON.stringify(
            {
              success: false,
              dryRun: options.dryRun === true,
              stateUpdated: false,
              currentStage: ctx.snapshot?.currentStage ?? null,
              targetStage: ctx.snapshot?.currentStage ?? null,
              deduplicated: false,
              proposal: null,
              pendingProposal: null,
              approvedProposal: null,
              disposition: null,
              dispositionRecorded: false,
              refused: { cause, reason: text },
              message: text
            },
            null,
            2
          )
        );
        return EXIT_CODE_FAILURE;
      }
      console.error('✗ ' + text);
      return EXIT_CODE_FAILURE;
    };

    if (
      options.feedbackRequested &&
      (rawAction !== null ||
        options.actionRequested ||
        options.notesRequested ||
        options.message !== null)
    ) {
      return failEarly(
        'invalid-input',
        '--feedback cannot be combined with a triage action, propose/approve, --action, --notes or -m. Nothing was written.'
      );
    }
    if (
      options.feedbackRequested &&
      (options.feedback === null || options.feedback.trim().length === 0)
    ) {
      return failEarly('invalid-input', MSG_TRIAGE_FEEDBACK_EMPTY);
    }
    if (rawAction === 'propose') {
      if (
        !options.actionRequested ||
        options.action === null ||
        !(TRIAGE_DISPOSITION_ACTIONS as readonly string[]).includes(
          options.action.trim().toLowerCase()
        )
      ) {
        return failEarly(
          'invalid-input',
          'Error: triage propose requires --action <action> where <action> is one of: ' +
            formatTriageActionList(', ') +
            '. Nothing was written.'
        );
      }
    }
    if (
      rawAction === 'approve' &&
      (options.actionRequested || options.notesRequested || options.message !== null)
    ) {
      return failEarly(
        'invalid-input',
        'triage approve applies the recorded proposal without --action, --notes or -m flags. Nothing was written.'
      );
    }
    if (options.actionRequested && rawAction !== 'propose') {
      return failEarly(
        'invalid-input',
        '--action is only valid with triage propose --action <action>. Nothing was written.'
      );
    }

    // Stage protection (issue #241, §4.1): a direct routing action may only
    // route a checkpoint that is actually AT the TRIAGE gate.
    if (action && ctx.snapshot?.currentStage !== STAGE_TRIAGE) {
      console.error(MSG_TRIAGE_ROUTING_REQUIRES_GATE);
      return EXIT_CODE_FAILURE;
    }

    const manageTriage = new ManageTriageUseCase(
      ctx.repo,
      githubGateway,
      planGenerator,
      worktreeManager,
      makeInferBaseBranchUseCase(ctx.repo)
    );

    const renderManageOutcome = (result: ManageTriageResult): number => {
      if (options.json) {
        console.log(
          JSON.stringify(
            {
              success: result.success,
              dryRun: result.dryRun === true,
              stateUpdated: result.stateUpdated === true,
              currentStage: result.currentStage,
              targetStage: result.targetStage,
              deduplicated: result.deduplicated === true,
              proposal: result.proposal ?? null,
              pendingProposal: result.pendingProposal ?? null,
              approvedProposal: result.approvedProposal ?? null,
              ...(result.proposalPreview ? { proposalPreview: result.proposalPreview } : {}),
              disposition: result.disposition ?? null,
              dispositionRecorded: result.dispositionRecorded === true,
              refused: result.refused ?? null,
              message: result.message
            },
            null,
            2
          )
        );
        return result.success ? EXIT_CODE_SUCCESS : EXIT_CODE_FAILURE;
      }

      if (!result.success || result.refused) {
        console.error(`${result.dryRun ? '[dry-run] ' : ''}✗ ${result.message}`);
        return EXIT_CODE_FAILURE;
      }

      if (result.dryRun) {
        console.log(
          result.message.startsWith('[dry-run]')
            ? result.message
            : '[dry-run] ' + result.message
        );
        if (result.proposalPreview) {
          console.log(
            `[dry-run] Proposal action: ${result.proposalPreview.action} (evidence keys: ${result.proposalPreview.evidenceKeys.length})`
          );
        }
        console.log('[dry-run] Nothing was written.');
        return EXIT_CODE_SUCCESS;
      }

      if (rawAction === 'propose') {
        const actionName = result.pendingProposal?.action ?? result.proposal?.action ?? '';
        console.log(`✓ Triage Proposal : ${actionName} proposed (pending human approval)`);
        console.log('  Pending at TRIAGE — approve with codeloop triage approve');
      } else if (rawAction === 'approve') {
        const actionName = result.approvedProposal?.action ?? '';
        const approvedBy = result.approvedProposal?.approvedBy ?? 'human';
        console.log(`✓ Approved Proposal : ${actionName} (approvedBy: ${approvedBy})`);
        console.log(`✓ Next Stage : ${result.targetStage}`);
        if (result.dispositionRecorded && result.disposition) {
          console.log(`✓ ${formatTriageDispositionLine(result.disposition, 'triage-cli')}`);
        }
      } else if (result.deduplicated) {
        console.log('✓ Feedback Unchanged : identical operator note already recorded (no-op, nothing written)');
      } else {
        const keys = result.pendingProposal?.evidenceKeys ?? [];
        console.log(`✓ Operator Feedback : recorded (${keys.length} proposal key(s) pending; note evidence stored)`);
        console.log(`✓ Next Stage : ${result.targetStage}`);
      }
      return EXIT_CODE_SUCCESS;
    };

    if (options.feedbackRequested) {
      const result = await manageTriage.submitFeedback({
        issue: issueValue ?? ctx.issue ?? undefined,
        text: options.feedback,
        workspaceDir: lifecycleWorkspaceDir,
        dryRun: options.dryRun,
        config
      });
      return renderManageOutcome(result);
    }

    if (rawAction === 'propose') {
      const result = await manageTriage.propose({
        issue: issueValue ?? ctx.issue ?? undefined,
        action: options.action,
        notes: options.notesRequested
          ? (options.notes ?? undefined)
          : (options.message ?? undefined),
        workspaceDir: lifecycleWorkspaceDir,
        dryRun: options.dryRun,
        config
      });
      return renderManageOutcome(result);
    }

    if (rawAction === 'approve') {
      const result = await manageTriage.approve({
        issue: issueValue ?? ctx.issue ?? undefined,
        workspaceDir: lifecycleWorkspaceDir,
        dryRun: options.dryRun,
        config
      });
      return renderManageOutcome(result);
    }

    if (!action) {
      const triageUseCase = new TriagePrCommentsUseCase(
        ctx.repo,
        githubGateway,
        planGenerator,
        worktreeManager,
        makeInferBaseBranchUseCase(ctx.repo)
      );
      const result = await triageUseCase.execute({
        issue: issueValue,
        action: undefined,
        notes: options.message || undefined,
        workspaceDir: lifecycleWorkspaceDir,
        dryRun: options.dryRun
      });

      if (options.json) {
        console.log(
          JSON.stringify(
            {
              success: result.success,
              dryRun: result.dryRun === true,
              stateUpdated: result.stateUpdated === true,
              targetStage: result.targetStage,
              wouldTransitionTo: result.wouldTransitionTo ?? null,
              wouldCreateWorktree: result.wouldCreateWorktree === true,
              wouldDismiss: result.wouldDismiss === true,
              wouldRecordDisposition: result.wouldRecordDisposition === true,
              prNumber: result.prNumber ?? null,
              comments: result.comments,
              ...(result.dismissal ? { dismissal: result.dismissal } : {}),
              refused: result.refused ?? null,
              disposition: result.disposition ?? null,
              dispositionRecorded: result.dispositionRecorded === true,
              message: result.message
            },
            null,
            2
          )
        );
        return result.success ? EXIT_CODE_SUCCESS : EXIT_CODE_FAILURE;
      }

      console.log('\n=== CodeLoop: PR Review Comments Triage ===');
      if (result.comments && result.comments.length > 0) {
        console.log(`Found ${result.comments.length} PR review comment(s):\n`);
        result.comments.forEach((c, idx) => {
          const cat = c.category ? ` [${c.category.toUpperCase()}]` : '';
          const loc = c.path ? ` (${c.path}${c.line ? `:${c.line}` : ''})` : '';
          console.log(`  ${idx + 1}.${cat} @${c.author}${loc}:`);
          const firstLine = (c.body || '').split('\n')[0].slice(0, 100);
          console.log(`     "${firstLine}${firstLine.length >= 100 ? '...' : ''}"`);
        });
        console.log('');
      } else {
        console.log('No PR review comments found.\n');
      }
      console.log(`(Read-only list mode: no state changes. Provide an action: ${formatTriageActionList('|')}.)`);
      console.log(`  ${formatTriageActionSideEffects()}.\n`);
      return EXIT_CODE_SUCCESS;
    }

    const result = await manageTriage.directRoute({
      issue: issueValue ?? ctx.issue ?? undefined,
      action,
      notes: options.notesRequested
        ? (options.notes ?? options.message ?? undefined)
        : (options.message || undefined),
      workspaceDir: lifecycleWorkspaceDir,
      dryRun: options.dryRun,
      config
    });

    if (options.json) {
      console.log(
        JSON.stringify(
          {
            success: result.success,
            dryRun: result.dryRun === true,
            stateUpdated: result.stateUpdated === true,
            targetStage: result.targetStage,
            currentStage: result.currentStage,
            wouldTransitionTo: result.wouldTransitionTo ?? null,
            wouldCreateWorktree: result.wouldCreateWorktree === true,
            wouldDismiss: result.wouldDismiss === true,
            wouldRecordDisposition: result.wouldRecordDisposition === true,
            prNumber: result.prNumber ?? null,
            comments: result.comments ?? [],
            ...(result.dismissal ? { dismissal: result.dismissal } : {}),
            refused: result.refused ?? null,
            disposition: result.disposition ?? null,
            dispositionRecorded: result.dispositionRecorded === true,
            pendingProposal: result.pendingProposal ?? null,
            approvedProposal: result.approvedProposal ?? null,
            message: result.message
          },
          null,
          2
        )
      );
      return result.success ? EXIT_CODE_SUCCESS : EXIT_CODE_FAILURE;
    }

    console.log('\n=== CodeLoop: PR Review Comments Triage ===');
    if (result.comments && result.comments.length > 0) {
      console.log(`Found ${result.comments.length} PR review comment(s):\n`);
      result.comments.forEach((c, idx) => {
        const cat = c.category ? ` [${c.category.toUpperCase()}]` : '';
        const loc = c.path ? ` (${c.path}${c.line ? `:${c.line}` : ''})` : '';
        console.log(`  ${idx + 1}.${cat} @${c.author}${loc}:`);
        const firstLine = (c.body || '').split('\n')[0].slice(0, 100);
        console.log(`     "${firstLine}${firstLine.length >= 100 ? '...' : ''}"`);
      });
      console.log('');
    } else {
      console.log('No PR review comments found.\n');
    }

    if (result.refused || !result.success) {
      if (result.refused) {
        printTriageRefusal(result.refused, result.dismissal, result.dryRun === true);
      } else {
        console.log(`${result.dryRun ? '[dry-run] ' : ''}✗ ${result.message}`);
      }
      if (result.dryRun) {
        console.log('[dry-run] Would NOT transition — the checkpoint stays at its current stage.');
        console.log('[dry-run] Nothing was written.\n');
      } else {
        console.log(`✗ Next Stage    : ${NOTE_TRIAGE_REFUSAL_NO_TRANSITION}`);
        console.log(`✗ State Updated : ${NOTE_TRIAGE_STATE_UNCHANGED}`);
        console.log(`⚠ ${LABEL_TRIAGE_DISPOSITION} : ${NOTE_TRIAGE_DISPOSITION_REFUSED}\n`);
      }
      return EXIT_CODE_FAILURE;
    }

    if (result.dryRun) {
      console.log(`[dry-run] Triage Action : ${action.toUpperCase()}`);
      console.log(`[dry-run] Would transition to ${formatStageBadge(result.wouldTransitionTo ?? result.targetStage)}`);
      if (result.wouldCreateWorktree) {
        console.log('[dry-run] Would create a worktree');
      }
      if (result.wouldDismiss) {
        console.log(`[dry-run] ${NOTE_TRIAGE_DRY_RUN_DISMISS}`);
      }
      console.log('[dry-run] Nothing was written.\n');
      return EXIT_CODE_SUCCESS;
    }

    if (action === 'dismiss') {
      const dismissalPerformedCount = result.dismissal
        ? result.dismissal.threadsReplied +
          result.dismissal.threadsResolved +
          result.dismissal.conversationsReplied
        : 0;
      if (
        result.dispositionRecorded &&
        (!result.dismissal || dismissalPerformedCount === 0)
      ) {
        console.log('✓ Triage Action : DISMISS (recorded evidence disposition)');
      } else {
        printTriageDismissOutcome(result.dismissal);
      }
    } else {
      console.log(`✓ Triage Action : ${action.toUpperCase()}`);
    }
    if (result.approvedProposal) {
      console.log(`✓ Approved By    : ${result.approvedProposal.approvedBy}`);
    }
    console.log(`✓ Next Stage    : ${formatStageBadge(result.targetStage)}`);
    console.log(`✓ State Updated : Pipeline transitioned to ${result.targetStage}\n`);

    if (result.dispositionRecorded && result.disposition) {
      console.log(`✓ ${formatTriageDispositionLine(result.disposition, 'triage-cli')}`);
    } else {
      console.log(`⚠ ${LABEL_TRIAGE_DISPOSITION} : ${NOTE_TRIAGE_DISPOSITION_NOT_RECORDED}`);
    }
    console.log(`  ${NOTE_TRIAGE_GATE_EXIT_CONDITION}\n`);
    return EXIT_CODE_SUCCESS;
  } catch (err: unknown) {
    console.error(`✗ Triage failed: ${err instanceof Error ? err.message : String(err)}\n`);
    return EXIT_CODE_FAILURE;
  }
}
