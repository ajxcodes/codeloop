import { resolveCommandContext } from '../scope';
import { formatStageBadge } from '../formatting';
import { ROLE_PLANNER, SUBAGENT_ROLES, EXIT_CODE_FAILURE, DEFAULT_PROMPTS_DIR, EXIT_CODE_SUCCESS, NOTE_RELEASE_NOTES_DEPENDENCY, MilestoneReleaseError, StateMachine, STAGE_AWAIT_CI } from '../../../domain';
import { ResolveSubagentUseCase, MilestoneReleaseUseCase, DraftCommitUseCase, ExecuteCommitUseCase } from '../../../application';
import { paint } from '../../color-policy';
import { ensureCiPollerAfterCommand } from '../ci-poller-bootstrap';
import * as fs from 'fs';
import type { CliCommandContext } from '../context';

export async function runPromptCommand(cliContext: CliCommandContext): Promise<number> {
  const { options, configRepo, githubGateway, promptRepo, config, hostVocabulary } = cliContext;

  const role = options.roleArg || ROLE_PLANNER;
  // Issue #290 (AC6): every real subagent role is inspectable, `discovery`
  // included. The list is the domain's own role registry, never a re-typed
  // literal that can omit a member.
  const validPromptRoles: readonly string[] = Object.values(SUBAGENT_ROLES);
  if (!validPromptRoles.includes(role)) {
    console.error(`Valid prompt roles: ${validPromptRoles.map((name) => `'${name}'`).join(', ')}. Received: '${role}'.`);
    return EXIT_CODE_FAILURE;
  }

  const resolveSubagentUseCase = new ResolveSubagentUseCase(
    configRepo,
    githubGateway,
    promptRepo
  );
  const def = resolveSubagentUseCase.execute({ role, customConfig: config });
  // The label names the source actually read (issue #290, AC6): the
  // repository shares one resolver with `loadPrompt`, so an absent asset is
  // reported as the built-in default instead of inventing a path.
  const promptSource = promptRepo.resolvePromptPath(role, { cwd: process.cwd() });
  const hostLabel = hostVocabulary
    ? `${config.runner} (${hostVocabulary.displayName})`
    : `${config.runner} unresolved — Antigravity vocabulary is the default`;
  const writeToolsLabel = def.capabilities.enable_write_tools
    ? `ENABLED (${def.writeCapabilitySummary})`
    : 'DISABLED (Read-Only)';
  console.log('\n=== CodeLoop: Subagent Definition ===');
  console.log(`Subagent Name : ${def.name}`);
  console.log(`Subagent Role : ${def.role}`);
  console.log(`Resolved Tier : ${def.model} (API default: ${def.apiModel})`);
  console.log(`Host          : ${hostLabel}`);
  console.log(`Write Tools   : ${writeToolsLabel}`);
  console.log(`Tool Whitelist: ${def.tools.join(', ')}`);
  console.log(
    `Capabilities  : write_tools=${def.capabilities.enable_write_tools}, mcp_tools=${def.capabilities.enable_mcp_tools}`
  );
  console.log(
    `\n=== CodeLoop: System Prompt (${promptSource ? `${DEFAULT_PROMPTS_DIR}/${role}.md` : 'built-in default'}) ===\n`
  );
  console.log(def.system_prompt);
  console.log('');
  return EXIT_CODE_SUCCESS;
}

export async function runReleaseCommand(cliContext: CliCommandContext): Promise<number> {
  const { worktreeManager, githubGateway, configRepo, commandExecutor, options, lifecycleWorkspaceDir } = cliContext;

  console.log('\n🚀 CodeLoop: Milestone Release PR Orchestrator');
  try {
    const milestoneReleaseUseCase = new MilestoneReleaseUseCase(
      worktreeManager,
      githubGateway,
      configRepo,
      commandExecutor
    );

    const result = await milestoneReleaseUseCase.execute({
      phaseBranch: options.phaseBranch || undefined,
      baseBranch: options.baseBranch || undefined,
      dryRun: options.dryRun,
      refresh: options.refresh,
      configPath: options.configPath,
      workspaceDir: lifecycleWorkspaceDir
    });

    // Issue #315 (AC-30) / #339 (items 8/9): ANSI is for a terminal only.
    // The local `isTTY`-only closure is gone — `paint` is now the ONE
    // colour policy (`color-policy.ts`), so this renderer also honours
    // NO_COLOR and TERM=dumb like every other one.

    // Issue #315 (AC-30): name the RANGE that was validated, and the exact
    // ref it was computed against, before any metrics.
    console.log(`\nCollector Branch : ${paint('35', result.phaseBranch)}`);
    console.log(`Target Base      : ${paint('32', result.baseBranch)}`);
    console.log(
      `Range            : ${result.evaluation.commitObjects} commits from ${result.baseRefUsed}..${result.phaseBranch}`
    );
    console.log(`Predicted SemVer : ${paint('1', result.evaluation.bump.toUpperCase())} (Label: ${paint('36', result.evaluation.releaseLabel)})`);
    // Issue #315 (AC-27): the headline counts DELIVERABLES; the git
    // topology is reported separately so the two can never be confused.
    console.log(`Commit Metrics   : ${result.evaluation.totalCommits} deliverables (${result.evaluation.featuresCount} feats, ${result.evaluation.fixesCount} fixes, ${result.evaluation.breakingCount} breaking; ${result.evaluation.commitObjects} commit objects)`);
    if (result.labelPrecondition) {
      const precondition = result.labelPrecondition;
      const state = precondition.existed
        ? `verified${precondition.repo ? ` in ${precondition.repo}` : ''}`
        : precondition.provisioned
          ? 'missing; created just now'
          : 'missing; the real run will create it';
      console.log(`Release Label    : ${paint('36', precondition.label)} (${state})`);
    }
    // Issue #315 (AC-32): the GitHub Release-notes half lives in another
    // repository. Say so, so this in-repo change never implies it closed it.
    console.log(`⚠ ${NOTE_RELEASE_NOTES_DEPENDENCY}`);

    if (result.openInFlightPrsCount > 0) {
      console.log(`\n⚠️  Warning: In-flight PRs detected targeting '${result.phaseBranch}'. Ensure all tasks are merged before final release.`);
    }

    if (result.dryRun) {
      console.log(`\n[DRY RUN] Generated Changelog Preview:\n`);
      console.log(result.evaluation.changelog);
      console.log(`\n${result.message}\n`);
      return EXIT_CODE_SUCCESS;
    }

    if (result.pullRequest) {
      if (result.labelPrecondition && result.labelPrecondition.provisioned) {
        console.log(`✓ Release Label Created  : ${paint('36', result.labelPrecondition.label)} (was missing; created with: ${result.labelPrecondition.remedyCommand})`);
      }
      console.log(`\n✓ Milestone Pull Request: ${paint('1', result.pullRequest.url || '#' + result.pullRequest.number)}`);
      console.log(`✓ Release Label Applied : ${paint('36', result.evaluation.releaseLabel)} (Triggers ajxcodes/auto-tag@v1 upon merge)`);
    }

    console.log(`\n✓ ${result.message}\n`);
    return EXIT_CODE_SUCCESS;
  } catch (err: unknown) {
    if (err instanceof MilestoneReleaseError) {
      console.error(`\n✗ ${err.message}\n`);
      return EXIT_CODE_FAILURE;
    }
    console.error(`✗ ${err instanceof Error ? err.message : String(err)}`);
    return EXIT_CODE_FAILURE;
  }
}

export async function runCommitCommand(cliContext: CliCommandContext): Promise<number> {
  const { stateRepo, issueValue, options, commandExecutor, githubGateway, planGenerator, promptsAllowed, confirmationPrompt, worktreeManager, lifecycleWorkspaceDir } = cliContext;

  console.log(`\n📦 CodeLoop: Semantic Conventional Commit Gate`);
  try {
    // The scope decides the FILE: `commit` used to read the root checkpoint
    // and refuse with "Cannot draft commit: Pipeline is at '<other stage>'"
    // while the live run sat in `tasks/<n>.json` (#250, Scope A).
    const ctx = await resolveCommandContext(stateRepo, issueValue);
    const snapshot = ctx.snapshot;
    const sm = snapshot ? StateMachine.fromSnapshot(snapshot) : null;
    const rootWorkspaceDir = lifecycleWorkspaceDir;
    const effectiveWorkspaceDir = sm?.worktree?.worktreePath || rootWorkspaceDir;

    let finalMessage = options.message;
    if (options.messageFile) {
      finalMessage = fs.readFileSync(options.messageFile, 'utf8').trim();
    }

    const draftCommitUseCase = new DraftCommitUseCase(
      ctx.repo,
      commandExecutor,
      githubGateway,
      planGenerator
    );

    const draftResult = await draftCommitUseCase.execute({
      issue: issueValue,
      staged: options.staged,
      userMessage: finalMessage,
      workspaceDir: effectiveWorkspaceDir
    });

    console.log(`\nProposed Conventional Commit:`);
    console.log(`  ${paint('32', draftResult.commitMessage.toSingleLine())}`);
    if (draftResult.commitMessage.body) {
      console.log(`\nBody:\n${draftResult.commitMessage.body}`);
    }
    if (draftResult.commitMessage.isBreaking) {
      // #382 D1: the warning follows the FINAL message, not the analysis
      // result. `--message-file`/`-m` can replace the plan's message with a
      // non-breaking one (or a different breaking one), and a warning that
      // contradicted the subject printed directly above it is worse than no
      // warning at all. `draftResult.plan.isBreaking` stays for JSON and
      // reporting only.
      console.log(`\n⚠️  BREAKING CHANGE detected!`);
    }
    console.log(`\nFiles to commit (${draftResult.listedFiles.length}):`);
    draftResult.listedFiles.forEach((f) =>
      console.log(`  - ${f}${draftResult.untrackedFiles.includes(f) ? ' (untracked)' : ''}`)
    );
    if (draftResult.excludedFiles.length > 0) {
      // Issue #301: the same exclusion list the commit applies. The list
      // above never contains these, so saying so cannot contradict itself.
      console.log(`   (excluded from the commit: .agyloop, node_modules, artifacts)`);
    }

    if (options.dryRun) {
      console.log(`\n[DRY RUN] Simulated commit. No changes were committed.\n`);
      return EXIT_CODE_SUCCESS;
    }

    if (!options.yes && !promptsAllowed) {
      // `commit` refuses `--json` at the capability gate (#248), so the only
      // way to reach this guard is a genuinely non-interactive terminal.
      // Saying "non-interactive terminal" about a fully interactive TTY is
      // factually false and sends the user hunting for a TTY problem they
      // do not have, so the refusal stays non-zero and names the fix.
      console.error(
        `\n[codeloop] Non-interactive terminal detected. Re-run with -y/--yes to confirm, or run interactively.\n`
      );
      return EXIT_CODE_FAILURE;
    }

    const executeCommitUseCase = new ExecuteCommitUseCase(
      ctx.repo,
      commandExecutor,
      planGenerator,
      confirmationPrompt,
      worktreeManager
    );

    const execResult = await executeCommitUseCase.execute({
      commitMessage: draftResult.commitMessage,
      // Only assert explicit confirmation when the user passed -y/--yes. A literal
      // `false` short-circuits the gate in the use case and silently cancels the
      // commit instead of prompting, which diverged from the lifecycle entry point.
      confirmed: options.yes ? true : undefined,
      bypassConfirmation: options.yes,
      interactive: promptsAllowed,
      staged: options.staged,
      dryRun: options.dryRun,
      issue: issueValue,
      keepWorktree: options.keepWorktree,
      workspaceDir: effectiveWorkspaceDir,
      rootWorkspaceDir: rootWorkspaceDir,
      createPr: options.createPr
    });

    if (execResult.confirmed && execResult.success) {
      if (execResult.currentStage === STAGE_AWAIT_CI) {
        // Issue #601: entering AWAIT_CI ensures the durable background poller.
        await ensureCiPollerAfterCommand(cliContext, ctx.repo, issueValue ?? ctx.issue, {
          dryRun: options.dryRun,
          configPath: options.configPath
        });
      }
      console.log(`\n✓ Successfully committed: ${paint('1', String(execResult.commitHash))}`);
      // Issue #315 (AC-24): a terminal stage is not the same claim as
      // delivery. When the checkpoint recorded no PR, say so on the advance
      // line instead of letting COMPLETED imply the work shipped.
      const deliveryRecord = execResult.stateMachine.pullRequest;
      const noPrRecorded = !deliveryRecord || deliveryRecord.status === 'missing';
      const waitingCi = execResult.currentStage === STAGE_AWAIT_CI;
      console.log(
        `✓ Pipeline advanced to ${formatStageBadge(execResult.currentStage)}.${noPrRecorded ? ' — no PR (see below)' : ''}`
      );
      // Issue #301/#307: name the tree the commit actually landed in.
      console.log(
        `   ✓ Committed in: ${execResult.commitCwd} (${execResult.worktreeMode === 'isolated' ? 'isolated worktree' : 'workspace root'})`
      );
      if (execResult.fallbackUsed) {
        console.log(`✓ Remote push succeeded via HTTPS token fallback.`);
      }
      if (execResult.pushError) {
        console.log(`\n⚠️  Remote push failed. Worktree preserved for manual recovery.\n   Error: ${execResult.pushError}`);
      }
      if (execResult.worktreeTornDown) {
        // Issue #247: descriptor-accurate reporting — never claim "Isolated"
        // for a non-isolated worktree descriptor.
        console.log(`✓ Git worktree torn down and pruned: ${execResult.worktreeTornDownPath ?? '(unknown)'}${execResult.worktreeTornDownIsolated === true ? ' (isolated)' : ''}.`);
      }
      if (execResult.prCreated) {
        // Issue #240/Defect 1: report the PR this run CREATED. The manual
        // script below is printed only when no PR was created.
        const headBranch = execResult.stateMachine.worktree?.branch ?? '';
        console.log(
          execResult.prUrl
            ? `\n✓ PR created${waitingCi ? '; waiting for CI' : ''}: ${execResult.prUrl}`
            : `\n✓ PR created${waitingCi ? '; waiting for CI' : ''} for branch '${headBranch}' (URL unavailable).`
        );
      } else if (execResult.prExists) {
        const headBranch = execResult.stateMachine.worktree?.branch ?? '';
        console.log(`\n✓ PR already exists${waitingCi ? '; waiting for CI' : ''} for branch '${headBranch}'.`);
      } else if (execResult.prCommand) {
        // Issue #315 (AC-25 / #332): one copy-pasteable command AND the
        // reason it exists. "Commit succeeded" is not "run delivered".
        const headBranch = execResult.stateMachine.worktree?.branch ?? '<task branch>';
        console.log(
          `\n⚠ Branch '${headBranch}' is pushed but NOT delivered — no PR exists. Run:\n  ${execResult.prCommand}\n`
        );
      }
      // Issue #376 (Defect 1): GitHub's documented closing-keyword rule
      // covers the DEFAULT branch only, but delivery here has NOT been
      // consistent — some collector-branch merges auto-close the issue
      // (#369 closed 12 s after merge, `sync` then a no-op) and some do not
      // (#401 stayed open until `sync` ran). A pre-merge read of the PR's
      // closing-issue links cannot discriminate: the list is empty on both
      // shapes. So the caveat states ONLY what the tool measured — the PR's
      // base and that it is not the default branch — and phrases the remedy
      // conditionally. It is printed only when a PR exists: on the
      // push-without-PR path there is no PR to make the claim about.
      //
      // Issue #351: `resolvedIssue` is the value that produced the body's
      // `Closes #N`, so the warning can no longer describe a keyword the
      // PR does not carry, nor stay silent when it does.
      const caveatIssue = execResult.resolvedIssue ?? issueValue;
      const prDelivered = execResult.prCreated === true || execResult.prExists === true;
      if (prDelivered && execResult.prBaseIsCollector && caveatIssue) {
        console.log(
          `\n⚠ Closing keyword caveat: this PR targets the collector branch '${execResult.prBaseBranch}' (not the default branch).`
        );
        console.log(
          `  If \`Closes #${caveatIssue}\` does not close the issue on merge, run \`codeloop sync\` to close it.`
        );
      }
      if (execResult.summaryUpdated) {
        console.log(`✓ CodeLoop Summary.md updated with commit hash and timestamp.\n`);
      }
      return EXIT_CODE_SUCCESS;
    } else {
      console.log(`\nCommit cancelled by user. Working tree remains uncommitted.\n`);
      return EXIT_CODE_SUCCESS;
    }
  } catch (err: unknown) {
    console.error(`\n✗ ${err instanceof Error ? err.message : String(err)}\n`);
    return EXIT_CODE_FAILURE;
  }
}
