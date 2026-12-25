import { resolveCommandContext } from '../scope';
import { formatStaleWorktreeNote, mergeMeasuredPullRequest, formatPullRequestDelivery } from '../renderers';
import { readPersistedGatePause } from '../gate-pause';
import { formatStageBadge } from '../formatting';
import { RESUME_COMMAND } from '../parsing';
import type { RecordedPullRequest } from '../../../domain';
import { StateMachine, IssueNumber, EXIT_CODE_SUCCESS, EXIT_CODE_FAILURE, TriageDisposition, TriageProposal, TriageEntry, CiWatch, hydrateTriageEvidence, buildSimpleView, isInterviewSpecAnswered, STAGE_COMPLETED, STAGE_INTERVIEW, formatTriageDispositionLine, formatCiTimeoutWarning, formatCiPollStatusLine, formatCiCritiqueStateLine, GATE_CIRCUIT_BREAKER, LABEL_REVIEW_DISPATCHES, LABEL_DISCOVERY_DISPATCHES, LABEL_PLAN_DISPATCHES, LABEL_IMPLEMENT_DISPATCHES, LABEL_PLAN_EMPTY_PARKS, LABEL_TRIAGE_EVIDENCE, ROUTABLE_ROLES } from '../../../domain';
import { renderSimpleViewLines, simpleViewJson } from '../simple-view';
import { GetPipelineStatusUseCase, assessApprovedPlanIntegrity, ListModelsUseCase } from '../../../application';
import * as fs from 'fs';
import type { CliCommandContext } from '../context';

export async function runBranchInfoCommand(cliContext: CliCommandContext): Promise<number> {
  const { stateRepo, issueValue, worktreeManager, lifecycleWorkspaceDir, config, makeInferBaseBranchUseCase, options } = cliContext;

  // Issue #251 AC-251.4: same rendered failure as `status`/`resume`.
  try {
  // `branch-info` is a DIAGNOSTIC: it must perform ZERO checkpoint writes
  // (issue #250, AC A4). It used to write the inferred issue back into the
  // checkpoint AND let the base-branch inference persist its own result —
  // two hidden writes that made a read-only command mutate state (and made
  // the behaviour depend on the cwd, because the `/tmp` guard swallows the
  // write there).
  const ctx = await resolveCommandContext(stateRepo, issueValue);
  const snapshot = ctx.snapshot;
  // Issue #251 AC-251.4: a parseable-but-invalid checkpoint (`{"currentStage":
  // "GARBAGE"}`) must fail HERE too. `branch-info` never rehydrated the
  // snapshot, so it exited 0 while `status` crashed. This is a pure read and
  // does not weaken the zero-write guarantee.
  if (snapshot) {
    StateMachine.fromSnapshot(snapshot);
  }
  const currentBranch = await worktreeManager.resolveBaseBranch(lifecycleWorkspaceDir);
  // #333 AC4: a configured base is the milestone target, and the
  // "(none - direct from X)" line must name the branch worktrees are cut
  // from instead of claiming `main` unconditionally.
  const defaultBranch = config.git?.baseBranch?.trim() || 'main';

  let issue = ctx.issue ?? snapshot?.issue ?? null;
  if (!issue) {
    // Inference only — the result is REPORTED, never written back.
    issue =
      IssueNumber.inferFromPath(snapshot?.worktree?.worktreePath as string | undefined) ??
      IssueNumber.inferFromPath(lifecycleWorkspaceDir) ??
      IssueNumber.inferFromBranch(currentBranch);
  }

  let baseBranch = snapshot?.baseBranch || null;
  if (!baseBranch && issue) {
    try {
      const infer = makeInferBaseBranchUseCase(ctx.repo);
      const res = await infer.execute({ issueNumber: issue, persist: false });
      baseBranch = res.baseBranch;
    } catch {
      baseBranch = null;
    }
  }

  const activeTaskBranch = snapshot?.worktree?.branch || (currentBranch.startsWith('task/') || currentBranch.startsWith('fix/') ? currentBranch : null);
  const collectorBranch = baseBranch || (currentBranch.startsWith('phase/') || currentBranch.startsWith('feature/') ? currentBranch : null);
  const prTarget = collectorBranch || defaultBranch;

  // Issue #282: report a dead descriptor as stale; never advertise the path
  // as a live worktree, and never repair it here (AC A4, #250). The truth
  // comes from the resolved command context, classified once from the
  // snapshot's own descriptor.
  const worktreeTruth = ctx.worktreeTruth;

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          dryRun: false,
          baseBranch: collectorBranch,
          taskBranch: activeTaskBranch,
          worktreePath: worktreeTruth.livePath,
          // Additive (#282): `worktreePath` is null for a stale descriptor.
          worktreeStale: worktreeTruth.stalePath !== null,
          staleWorktreePath: worktreeTruth.stalePath,
          prBaseTarget: prTarget,
          milestoneTarget: defaultBranch,
          // Additive: the checkpoint this report was derived from (#250).
          checkpoint: ctx.path
        },
        null,
        2
      )
    );
    return EXIT_CODE_SUCCESS;
  }

  console.log('\n=== CodeLoop: Branch Lifecycle & Target Diagnostics ===');
  console.log(`Base Collector Branch : ${collectorBranch ? collectorBranch : '(none - direct from ' + defaultBranch + ')'}`);
  console.log(`Active Task Branch    : ${activeTaskBranch ? activeTaskBranch : '(none - worktree not active)'}`);
  console.log(`Milestone Target      : ${defaultBranch}`);
  console.log(`PR Creation Target    : ${prTarget}`);
  if (worktreeTruth.livePath) {
    console.log(`Isolated Worktree     : ${worktreeTruth.livePath}`);
  } else if (worktreeTruth.stalePath) {
    console.log(
      `Isolated Worktree     : ${worktreeTruth.stalePath} (MISSING — ${formatStaleWorktreeNote(
        worktreeTruth.stalePath,
        issue
      )})`
    );
  }
  console.log('');
  return EXIT_CODE_SUCCESS;
  } catch (err: unknown) {
    console.error(`✗ Branch info failed: ${err instanceof Error ? err.message : String(err)}`);
    return EXIT_CODE_FAILURE;
  }
}

export async function runStatusCommand(cliContext: CliCommandContext): Promise<number> {
  const { stateRepo, issueValue, planGenerator, githubGateway, lifecycleWorkspaceDir, options, worktreeManager, workspacePackage } = cliContext;

  // UNCHANGED except for the parsed issue: `status` resolves internally and
  // MUST keep the SAME repository the CLI constructed — re-resolving an
  // already-scoped repository would re-run the scan and could select a
  // different file (#250, R13).
  //
  // The local catch mirrors `resume` (#251 AC-251.2): a corrupt checkpoint
  // is a rendered `✗`, never `Fatal:` + stack from `main`.
  try {
    const getStatusUseCase = new GetPipelineStatusUseCase(stateRepo);
    const result = await getStatusUseCase.execute({ issue: issueValue });
    const statusPause = await readPersistedGatePause(stateRepo, result.resolvedSnapshot);
    // Issue #336 (Defect 2): the triage disposition is part of what the run
    // recorded. It is read through the DOMAIN validator, so a corrupt or
    // hand-edited field renders as "not recorded" instead of
    // `action=undefined`, and the text and JSON surfaces cannot disagree.
    const triageDisposition = TriageDisposition.fromJSON(
      result.resolvedSnapshot?.triageDisposition
    );
    // Issue #573: source-tagged TRIAGE evidence, read through the domain
    // hydrator so malformed records are dropped and a legacy checkpoint
    // reports an empty list.
    const triageEvidence = hydrateTriageEvidence(
      result.resolvedSnapshot?.triageEvidence
    );
    const ciWatch = CiWatch.fromJSON(result.resolvedSnapshot?.ciWatch);
    const triageEntry = TriageEntry.fromJSON(result.resolvedSnapshot?.triageEntry);
    // Issue #315 (AC-9 / G7): `stateFilePath` is the RESOLUTION TARGET, which
    // may not exist yet on a fresh install. Printing it as `Checkpoint :` was
    // a report naming a file that did not exist, so the text path says so and
    // the JSON path carries the existence explicitly (consumers that need the
    // target keep reading `stateFilePath`).
    const checkpointExists = fs.existsSync(result.stateFilePath);

    // Issue #525 (#457 AC6): compute (never persist) the approved plan's
    // integrity verdict. `status` stays a read: a later edit to a completed
    // run's plan is reported STALE, and the approved bytes remain
    // recoverable from the checkpoint snapshot.
    const planIntegrity = assessApprovedPlanIntegrity({
      snapshot: result.resolvedSnapshot?.approvedPlanSnapshot ?? null,
      expectedDigest: result.resolvedSnapshot?.approvedPlanDigest ?? null,
      planPath: result.resolvedSnapshot?.approvedPlanPath ?? null,
      planGenerator
    });

    // Issue #554, AC2: `status` is a READ. One delivery value feeds BOTH
    // surfaces: the recorded snapshot value, upgraded only when GitHub
    // MEASURES the PR merged (and only under the narrow gate). Every error
    // is swallowed — an offline operator still sees the recorded value —
    // and the checkpoint is never rewritten.
    let deliveryPullRequest: RecordedPullRequest | null =
      result.resolvedSnapshot?.pullRequest ?? null;
    if (
      result.status.currentStage === STAGE_COMPLETED &&
      (deliveryPullRequest?.status === 'created' ||
        deliveryPullRequest?.status === 'existing') &&
      result.status.issue !== null &&
      typeof githubGateway.findPullRequest === 'function'
    ) {
      try {
        const measured = await githubGateway.findPullRequest({
          issueNumber: result.status.issue,
          cwd: lifecycleWorkspaceDir
        });
        deliveryPullRequest = mergeMeasuredPullRequest(deliveryPullRequest, measured);
      } catch {
        // Keep the recorded value: `status` must still report.
      }
    }

    // A skipped row is a diagnostic, not a payload field to swallow: tell
    // the operator on stderr so stdout stays a single JSON document.
    for (const skipped of result.skippedCorrupt) {
      console.error(
        `⚠ Skipped unreadable checkpoint${skipped.issue !== null ? ` for issue #${skipped.issue}` : ''}` +
        `${skipped.path ? ` (${skipped.path})` : ''}: ${skipped.error}`
      );
    }

    const pendingProposalVo = TriageProposal.fromJSON(result.resolvedSnapshot?.triageProposal);
    const pendingProposal =
      pendingProposalVo && pendingProposalVo.approvedBy === null
        ? pendingProposalVo.toJSON()
        : null;
    const lastApprovalVo = TriageProposal.fromJSON(result.resolvedSnapshot?.lastTriageApproval);
    const lastTriageApproval =
      lastApprovalVo && lastApprovalVo.approvedBy !== null
        ? lastApprovalVo.toJSON()
        : null;

    // Issue #576: the plain-language four-step view. INTERVIEW spec state is
    // measured through the same predicate the directive uses.
    let interviewAnswered: boolean | null = null;
    if (result.status.currentStage === STAGE_INTERVIEW) {
      const resolvedSpec =
        planGenerator && typeof planGenerator.resolveSpecPath === 'function'
          ? planGenerator.resolveSpecPath({
              projectRoot: lifecycleWorkspaceDir,
              issue: result.status.issue,
              planPath: result.resolvedSnapshot?.planPath ?? null,
              planDir: result.resolvedSnapshot?.planDir ?? null
            })
          : null;
      let specContent: string | null = null;
      if (resolvedSpec && planGenerator) {
        try {
          specContent = planGenerator.readPlanDocument(resolvedSpec.path);
        } catch {
          specContent = null;
        }
      }
      interviewAnswered = specContent !== null && isInterviewSpecAnswered(specContent);
    }
    const simpleView = options.simple
      ? buildSimpleView({
          stage: result.status.currentStage,
          mode: result.status.mode,
          pausedAtGate: statusPause?.gate ?? result.resolvedSnapshot?.pausedAtGate ?? null,
          ciWatchStatus: ciWatch?.status ?? null,
          hasPendingTriageProposal: pendingProposal !== null,
          interviewAnswered
        })
      : null;

    if (options.json) {
      // RAW stage/mode strings — never `formatStageBadge`, which emits ANSI
      // and would corrupt a machine-readable document (#275, R10).
      console.log(
        JSON.stringify(
          {
            dryRun: false,
            currentStage: result.status.currentStage,
            mode: result.status.mode,
            issue: result.status.issue,
            updatedAt: result.status.updatedAt,
            stateFilePath: result.stateFilePath,
            stateFileExists: checkpointExists,
            ...(workspacePackage
              ? {
                  workspacePackage: workspacePackage.name,
                  workspacePackagePath: workspacePackage.path
                }
              : {}),
            resolvedIssue: result.resolvedIssue,
            pausedAtGate: statusPause?.gate ?? null,
            pause: statusPause,
            // Issue #315 (AC-24 / #332): what the run recorded about its
            // delivery PR, upgraded by the guarded live measurement
            // (issue #554, AC2). `null` means "not recorded" — never
            // "delivered".
            pullRequest: deliveryPullRequest,
            // Issue #336 (Defect 2): the disposition the checkpoint holds,
            // under the name the checkpoint uses. `next` already read this
            // field; `status` dropping it is how the two surfaces
            // disagreed about the same PR.
            triageDisposition: triageDisposition ? triageDisposition.toJSON() : null,
            // Issue #573: the source-tagged evidence records (always an array;
            // legacy checkpoints report []).
            triageEvidence: triageEvidence.map((evidence) => evidence.toJSON()),
            ciWatch: ciWatch ? ciWatch.toJSON() : null,
            triageEntry: triageEntry ? triageEntry.toJSON() : null,
            // Issue #604: additive token ledger and context-isolation savings
            // for CodeDeck; always present (legacy checkpoints report []/zeros).
            tokenLedger: result.status.tokenLedger,
            tokenSavings: result.status.tokenSavings,
            // Issue #609: per-source ingest status always present (legacy []).
            ingestSources: result.status.ingestSources,
            ...(simpleView ? { simple: simpleViewJson(simpleView) } : {}),
            pendingProposal,
            lastTriageApproval,
            reviewDispatchCount: result.status.reviewDispatchCount,
            discoveryDispatchCount: result.status.discoveryDispatchCount,
            planDispatchCount: result.status.planDispatchCount,
            // Issue #315 (AC-11): the fourth counter, under the name the
            // checkpoint uses. The text renderer and `next --json` already
            // reported it; the machine-readable status silently omitted it.
            implementationDispatchCount: result.status.implementationDispatchCount,
            planEmptyParkCount: result.status.planEmptyParkCount,
            // Issue #525 (#457 AC6): the approved plan's live integrity.
            // The content itself is never JSON output.
            planIntegrity: {
              status: planIntegrity.status,
              reason: planIntegrity.reason,
              planPath: planIntegrity.planPath,
              expectedDigest: planIntegrity.expectedDigest,
              liveDigest: planIntegrity.liveDigest
            },
            activeTasks: result.activeTasks.map((task) => ({
              issue: task.issue,
              currentStage: task.status.currentStage,
              mode: task.status.mode,
              updatedAt: task.status.updatedAt,
              stateFilePath: task.stateFilePath ?? null,
              tokenLedger: task.status.tokenLedger,
              tokenSavings: task.status.tokenSavings,
              ingestSources: task.status.ingestSources
            })),
            skippedCorrupt: result.skippedCorrupt.map((skipped) => ({
              issue: skipped.issue,
              path: skipped.path,
              error: skipped.error
            })),
            history: result.history.map((entry) => ({
              stage: entry.stage,
              timestamp: entry.timestamp
            }))
          },
          null,
          2
        )
      );
      return EXIT_CODE_SUCCESS;
    }

    if (simpleView) {
      console.log('\n=== CodeLoop: Status ===');
      for (const line of renderSimpleViewLines(simpleView)) {
        console.log(line);
      }
      console.log('');
      return EXIT_CODE_SUCCESS;
    }

    console.log('\n=== CodeLoop: Pipeline Status ===');
    console.log(`Current Stage : ${formatStageBadge(result.status.currentStage)}`);
    console.log(`Execution Mode: ${result.status.mode}`);
    console.log(`Active Issue  : ${result.status.issue ? '#' + result.status.issue : 'None'}`);
    if (workspacePackage) {
      console.log(`Workspace Package: ${workspacePackage.name} (${workspacePackage.path})`);
    }
    console.log(`Updated At    : ${result.status.updatedAt}`);
    console.log(`Checkpoint    : ${checkpointExists ? result.stateFilePath : '(not created yet)'}`);
    if (result.resolvedIssue !== null) {
      // Without this the `Checkpoint` line read like an assertion that the run
      // uses the root file, which is exactly what it did NOT use: the root
      // `.agyloop/state.json` is not read or written by task runs (#226 D5).
      console.log(`              (authoritative for issue #${result.resolvedIssue} — the root .agyloop/state.json is not used by task runs)`);
    }

    // Issue #315 (AC-24 / #332): a COMPLETED run states whether it was
    // DELIVERED. Before this, the terminal badge was the only signal, and a
    // pushed branch with no PR looked exactly like a merged one.
    if (result.status.currentStage === STAGE_COMPLETED) {
      console.log(`Delivery      : ${formatPullRequestDelivery(deliveryPullRequest, triageDisposition)}`);
    }

    // Issue #336 (Defect 2): a disposition is recorded by every routing
    // action, not only at the terminal stage, so it is rendered wherever
    // it exists. It follows the Delivery line so a COMPLETED run reads the
    // two facts in the order the operator cares about them.
    if (triageDisposition) {
      console.log(formatTriageDispositionLine(triageDisposition, 'status-report'));
    }

    // Issue #573: source, source-qualified key and a one-line summary of each
    // recorded evidence item.
    for (const evidence of triageEvidence) {
      const summary = evidence.summary.replace(/\s+/g, ' ').trim();
      console.log(
        `${LABEL_TRIAGE_EVIDENCE} : ${evidence.source} ${evidence.key} — ${summary}`
      );
    }

    if (ciWatch) {
      console.log(
        `CI Watch      : status=${ciWatch.status}, headSha=${ciWatch.headSha ?? 'none'}, checks=${ciWatch.checks.length}, timedOut=${ciWatch.timedOut}`
      );
      if (ciWatch.timedOut || ciWatch.lastError) {
        console.log(
          `CI Warning    : ${
            ciWatch.timedOut
              ? formatCiTimeoutWarning(ciWatch.status, ciWatch.lastError)
              : ciWatch.lastError
          }`
        );
      }
      // Issue #601: additive poll/Critique lines render only when recorded,
      // so legacy ciWatch text output stays byte-identical.
      if (ciWatch.poll) {
        console.log(formatCiPollStatusLine(ciWatch.poll));
      }
      if (ciWatch.critique) {
        console.log(formatCiCritiqueStateLine(ciWatch.critique));
      }
    }

    if (triageEntry) {
      console.log(
        `Triage Entry  : ${triageEntry.decision} (keys: ${triageEntry.evidenceKeys.length}, recordedAt: ${triageEntry.recordedAt})`
      );
    }

    if (pendingProposal) {
      console.log(
        `Pending Proposal: ${pendingProposal.action} (evidence keys: ${pendingProposal.evidenceKeys.length || 0} — review and approve with codeloop triage approve)`
      );
    }

    if (statusPause) {
      console.log(`Paused At Gate: ${statusPause.gate}`);
      console.log(`Paused At     : ${statusPause.pausedAt ?? '(unknown)'}`);
      if (statusPause.gate === GATE_CIRCUIT_BREAKER) {
        console.log('Recovery      : resolve the blocking condition (e.g. wait for the provider quota window),');
        console.log(`                then run \`${RESUME_COMMAND}\`.`);
      }
    }

    // Additive (issue #272): a REVIEW round that has been re-dispatched is
    // observable in `status`, not only in the checkpoint file.
    if (result.status.reviewDispatchCount > 0) {
      console.log(`${LABEL_REVIEW_DISPATCHES} : ${result.status.reviewDispatchCount}`);
    }
    // Additive (issue #292/#267): the early-stage re-dispatch records and
    // the blank-plan park count are observable in `status`, not only in the
    // checkpoint file.
    if (result.status.discoveryDispatchCount > 0) {
      console.log(`${LABEL_DISCOVERY_DISPATCHES} : ${result.status.discoveryDispatchCount}`);
    }
    if (result.status.planDispatchCount > 0) {
      console.log(`${LABEL_PLAN_DISPATCHES} : ${result.status.planDispatchCount}`);
    }
    // Issue #327: the IMPLEMENT re-dispatch record, so a run that keeps
    // reading `next` at IMPLEMENT is observable in `status`.
    if (result.status.implementationDispatchCount > 0) {
      console.log(`${LABEL_IMPLEMENT_DISPATCHES} : ${result.status.implementationDispatchCount}`);
    }
    if (result.status.planEmptyParkCount > 0) {
      console.log(`${LABEL_PLAN_EMPTY_PARKS} : ${result.status.planEmptyParkCount}`);
    }
    // Issue #525 (#457 AC6): only a run that recorded an approval has a
    // plan record to verify; legacy checkpoints report UNVERIFIED.
    if (planIntegrity.expectedDigest) {
      console.log(
        `Plan Record   : ${planIntegrity.status.toUpperCase()}${planIntegrity.reason ? ` — ${planIntegrity.reason}` : ''}`
      );
    }

    // Issue #604: token usage and context-isolation savings. Legacy/empty
    // ledgers print nothing new, preserving existing text output byte-for-byte.
    if (result.status.tokenLedger.length > 0) {
      console.log(
        `Token Usage   : ${result.status.tokenSavings.observedTokens} tokens (estimated cost: $${result.status.tokenSavings.estimatedCostUsd.toFixed(6)})`
      );
      for (const entry of result.status.tokenLedger) {
        console.log(
          `  - ${entry.stage} | ${entry.tier} | ${entry.model} | ${entry.provider} | in=${entry.inputTokens} out=${entry.outputTokens} cached=${entry.cachedTokens} | est=$${entry.estimatedCostUsd.toFixed(6)}`
        );
      }
      console.log(
        `Context-Isolation Savings: ${result.status.tokenSavings.contextIsolationSavedTokens} tokens (estimated saved: $${result.status.tokenSavings.estimatedSavedUsd.toFixed(6)})`
      );
    }

    if (result.status.ingestSources.length > 0) {
      console.log('Ingest Sources:');
      for (const source of result.status.ingestSources) {
        const target =
          source.status === 'COMPLETED'
            ? (source.digestPath ?? '-')
            : (source.error ?? '-');
        console.log(`  - ${source.name} (${source.type}) ${source.status} — ${target}`);
      }
    }

    if (result.activeTasks && result.activeTasks.length > 0) {
      console.log(`\nActive Tasks Matrix (${result.activeTasks.length}):`);
      console.log('--------------------------------------------------------------------------------');
      console.log('Issue       Stage                Mode            Updated At');
      console.log('--------------------------------------------------------------------------------');
      for (const task of result.activeTasks) {
        const issueStr = task.issue ? `#${task.issue}` : 'Root';
        const issuePad = issueStr.padEnd(11);
        const rawStage = `[${task.status.currentStage}]`;
        const stageBadge = formatStageBadge(task.status.currentStage);
        const stagePaddingNeeded = Math.max(0, 20 - rawStage.length);
        const stagePad = stageBadge + ' '.repeat(stagePaddingNeeded);
        const modePad = task.status.mode.padEnd(15);
        console.log(`${issuePad} ${stagePad} ${modePad} ${task.status.updatedAt}`);
      }
      console.log('--------------------------------------------------------------------------------');
    }

    const worktrees = await worktreeManager.listWorktrees();
    if (worktrees.length > 0) {
      console.log(`\nIsolated Git Worktrees (${worktrees.length}):`);
      for (const wt of worktrees) {
        console.log(`  - Task ${wt.taskId}: ${wt.worktreePath} (branch: ${wt.branch})`);
      }
    }

    console.log('\nTransition History:');
    result.history.forEach((entry, idx) => {
      console.log(`  ${idx + 1}. ${formatStageBadge(entry.stage)} at ${entry.timestamp}`);
    });
    console.log('');
    return EXIT_CODE_SUCCESS;
  } catch (err: unknown) {
    console.error(`✗ Status failed: ${err instanceof Error ? err.message : String(err)}`);
    return EXIT_CODE_FAILURE;
  }
}

export async function runConfigCommand(cliContext: CliCommandContext): Promise<number> {
  const { config, hostVocabulary, configRepo } = cliContext;

  console.log('\n=== CodeLoop: Configuration & Model Routing ===');
  // Issue #290 (AC6): the operator must be able to see which host selected
  // the tool vocabulary; `unresolved` is `auto`, never a guess.
  console.log(`\nRunner / Host : ${config.runner} (${hostVocabulary?.displayName ?? 'unresolved'})`);
  const roles = ['planner', 'implementer', 'gate', 'reviewer', 'triage'];
  console.log('\nSubagent Model Routing Table:');
  console.log('----------------------------------------------------------------------');
  console.log('Role         Configured           AGY Subagent Tier   Canonical API Model');
  console.log('----------------------------------------------------------------------');
  for (const role of roles) {
    const resolved = configRepo.resolveModel(role, config);
    const rPad = role.padEnd(12);
    const cPad = resolved.configured.padEnd(20);
    const tPad = resolved.tier.padEnd(19);
    console.log(`${rPad} ${cPad} ${tPad} ${resolved.apiModel}`);
  }
  console.log('----------------------------------------------------------------------');
  console.log('\nPipeline Options:');
  console.log(`  Commit After Passes   : ${config.options.commitAfter}`);
  console.log(`  Gate Timeout (seconds): ${config.options.gateTimeoutSeconds}`);
  console.log(`  Auto-Approve In YOLO  : ${config.options.autoApproveInYolo}`);

  const configuredRoles = Object.keys(config.routing?.roles ?? {});
  const routingConfigured = Boolean(
    config.routing && (config.routing.localFirst === true || configuredRoles.length > 0)
  );
  if (routingConfigured && typeof configRepo.resolveRunnerRoute === 'function') {
    const routeLines: string[] = [];
    for (const role of ROUTABLE_ROLES) {
      const route = configRepo.resolveRunnerRoute(role, config);
      if (!route || route.hops.length === 0) {
        continue;
      }
      const chain = route.hops.map((hop) => `${hop.runner}:${hop.model}`).join(' -> ');
      routeLines.push(`  ${role.padEnd(12)} : ${chain} (${route.source})`);
    }
    if (routeLines.length > 0) {
      console.log('\nResolved Runner Routing:');
      console.log(`  localFirst   : ${config.routing?.localFirst === true}`);
      for (const line of routeLines) {
        console.log(line);
      }
    }
  }

  console.log('');
  return EXIT_CODE_SUCCESS;
}

export async function runModelsCommand(cliContext: CliCommandContext): Promise<number> {
  const { modelCatalog, options } = cliContext;

  console.log('\n=== CodeLoop: Discovering Available Gemini Models ===');
  const listModelsUseCase = new ListModelsUseCase(modelCatalog);
  const models = await listModelsUseCase.execute({ forceRefresh: options.refresh });
  console.log(`Found ${models.length} candidate models:\n`);
  console.log('----------------------------------------------------------------------');
  console.log('Model ID                               Antigravity Tier Mapping');
  console.log('----------------------------------------------------------------------');
  models.forEach((m) => {
    const idPad = m.id.padEnd(38);
    console.log(`${idPad} ${m.tier}`);
  });
  console.log('----------------------------------------------------------------------');
  console.log('Tip: Run with --refresh to re-fetch live models from Gemini API.\n');
  return EXIT_CODE_SUCCESS;
}
