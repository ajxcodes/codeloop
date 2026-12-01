import { resolveCommandContext } from '../scope';
import { printTriageRefusal, formatStageBadge, printTriageDismissOutcome } from '../formatting';
import { EXIT_CODE_SUCCESS, EXIT_CODE_FAILURE, TRIAGE_DISPOSITION_ACTIONS, formatTriageActionList, STAGE_TRIAGE, MSG_TRIAGE_ROUTING_REQUIRES_GATE, formatTriageActionSideEffects, NOTE_TRIAGE_REFUSAL_NO_TRANSITION, NOTE_TRIAGE_STATE_UNCHANGED, LABEL_TRIAGE_DISPOSITION, NOTE_TRIAGE_DISPOSITION_REFUSED, NOTE_TRIAGE_DRY_RUN_DISMISS, formatTriageDispositionLine, NOTE_TRIAGE_DISPOSITION_NOT_RECORDED, NOTE_TRIAGE_GATE_EXIT_CONDITION } from '../../../domain';
import { TriageAction, TriagePrCommentsUseCase } from '../../../application';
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
  const { options, stateRepo, issueValue, githubGateway, planGenerator, worktreeManager, makeInferBaseBranchUseCase } = cliContext;

  const rawAction = options.triageAction ? options.triageAction.toLowerCase() : null;
  // ONE source: the parser validates against the same frozen action list the
  // prompts, the help text and the hint render (issue #241, D4).
  const validActions: readonly TriageAction[] = TRIAGE_DISPOSITION_ACTIONS;
  if (rawAction && !(validActions as readonly string[]).includes(rawAction)) {
    console.error(`Error: Unrecognized triage action '${options.triageAction}'. Available: ${formatTriageActionList(', ')}.`);
    return EXIT_CODE_FAILURE;
  }
  const action = (rawAction || undefined) as TriageAction | undefined;

  try {
    // The scope resolution lives INSIDE the try (issue #250, review N1): an
    // unreadable NAMED checkpoint must be REPORTED as a triage failure,
    // not thrown out of `runCli` as a raw stack. Before #250 the checkpoint
    // was read inside the use case, i.e. inside this try — that contract is
    // restored here.
    const ctx = await resolveCommandContext(stateRepo, issueValue);

    // The replacement protection for the removed `AGY_SUBAGENT` marker
    // (issue #241, §4.1): a routing action may only route a checkpoint that
    // is actually AT the TRIAGE gate. This prevents routing the WRONG
    // checkpoint; it is not a claim that a root actor is distinguishable
    // from a subagent. List mode is unaffected.
    if (action && ctx.snapshot?.currentStage !== STAGE_TRIAGE) {
      console.error(MSG_TRIAGE_ROUTING_REQUIRES_GATE);
      return EXIT_CODE_FAILURE;
    }

    const triageUseCase = new TriagePrCommentsUseCase(
      ctx.repo,
      githubGateway,
      planGenerator,
      worktreeManager,
      makeInferBaseBranchUseCase(ctx.repo)
    );

    const result = await triageUseCase.execute({
      issue: issueValue,
      action,
      notes: options.message || undefined,
      workspaceDir: process.cwd(),
      dryRun: options.dryRun
    });

    if (options.json) {
      // A machine-readable projection, never the rehydrated StateMachine
      // entity, and — critically — a SINGLE document on stdout: the human
      // banner is printed below, after this branch returns (#275 Defect A).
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

    if (!action) {
      console.log(`(Read-only list mode: no state changes. Provide an action: ${formatTriageActionList('|')}.)`);
      console.log(`  ${formatTriageActionSideEffects()}.\n`);
      return EXIT_CODE_SUCCESS;
    }

    if (result.refused) {
      // A refusal writes NOTHING, so the report must never print the
      // success lines (#336). This branch runs before the dry-run block so
      // a predicted refusal renders identically to the real one.
      printTriageRefusal(result.refused, result.dismissal, result.dryRun === true);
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
      // A simulation never says "State Updated" (#248 AC-248.5).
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
      // The dismissal route reports what it really achieved — a partial
      // dismissal must never be rendered as an unqualified success.
      printTriageDismissOutcome(result.dismissal);
    } else {
      console.log(`✓ Triage Action : ${action.toUpperCase()}`);
    }
    console.log(`✓ Next Stage    : ${formatStageBadge(result.targetStage)}`);
    console.log(`✓ State Updated : Pipeline transitioned to ${result.targetStage}\n`);

    // Issue #269: the disposition line and the exit condition. The gate
    // re-opens on every read while the PR is open, so the operator must be
    // told what was recorded and what ends the loop. The line itself is
    // rendered by the ONE shared renderer (issue #269, R5).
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
