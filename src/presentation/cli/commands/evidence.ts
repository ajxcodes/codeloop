import { resolveCommandContext } from '../scope';
import { FLAG_REPORT_FILE, EXIT_CODE_FAILURE, FLAG_REPORT_STDIN, STAGE_QUALITY_GATE, MODE_STANDARD, formatTransitionRecoveryCommands, findLegalTransitionPath, STAGE_PLAN, formatGateReportChannelCommand, resolveGateRound, GateResultReport, formatGateTargetCoverageRefusal, formatGateSmokeCoverageRefusal, gateTestEvidenceRefusal, formatGateZeroTestRefusal, EXIT_CODE_SUCCESS, formatGateReportAdvanceCommand, FLAG_DEVIATION_FILE, FLAG_DEVIATION_STDIN, FLAG_ACK } from '../../../domain';
import * as fs from 'fs';
import * as path from 'path';
import { assessGateEvidenceCoverage, ManagePlanDeviationsUseCase } from '../../../application';
import { FileGateReportRepository } from '../../../infrastructure';
import type { CliCommandContext } from '../context';

export async function runGateReportCommand(cliContext: CliCommandContext): Promise<number> {
  const { options, stateRepo, issueValue, planGenerator } = cliContext;

  // The INBOUND CHANNEL for a dispatched GATE subagent's evidence
  // (issue #284). The gate emits a `GATE_REPORT_JSON:` block; until this
  // command existed nothing persisted it, so the summary's gate metrics
  // kept the template's `PENDING` forever.
  //
  // It NEVER transitions and NEVER saves the checkpoint: it files one
  // evidence record, which `codeloop transition REVIEW` then ingests and
  // consumes. A subagent cannot reach this command (it is in
  // `STATE_MUTATING_COMMANDS`, with no carve-out): the gate emits text, the
  // orchestrator files it.
  try {
    if (options.reportFileRequested && options.reportFile === null) {
      console.error(
        `✗ '${FLAG_REPORT_FILE}' was provided without a value. Nothing was recorded; supply a path, '-' for stdin, or remove the flag.`
      );
      return EXIT_CODE_FAILURE;
    }
    if (options.reportFile !== null && options.reportStdin) {
      console.error(
        `✗ '${FLAG_REPORT_FILE}' and '${FLAG_REPORT_STDIN}' both supply a report. Use one of them.`
      );
      return EXIT_CODE_FAILURE;
    }
    if (options.reportFile === null && !options.reportStdin) {
      console.error(
        `✗ Gate evidence refused: no report supplied. Pass '${FLAG_REPORT_FILE} <path>' or '${FLAG_REPORT_STDIN}'.`
      );
      return EXIT_CODE_FAILURE;
    }

    const ctx = await resolveCommandContext(stateRepo, issueValue);
    const stage = ctx.snapshot?.currentStage ?? null;
    // Issue #311: only the QUALITY_GATE exit consumes gate evidence
    // (`transition-stage.ts`). Accepting REVIEW here wrote a record no
    // transition could ever ingest, which the clear-on-enter hook then
    // deleted as stale — an accepted filing path that was silently orphaned.
    //
    // Issue #327 (Defect 3, AC-5): the refusal used to state only that
    // filing was impossible, which left the operator with no way back after
    // the gate had already exited. It now names the LEGAL walk-back,
    // computed from the transition table, plus the filing command it ends
    // with — so the advice is executable from the stage that prints it.
    if (stage !== STAGE_QUALITY_GATE) {
      const lateIssue = ctx.issue ?? issueValue ?? null;
      const mode = ctx.snapshot?.mode ?? MODE_STANDARD;
      const walkBack = formatTransitionRecoveryCommands(
        stage,
        STAGE_QUALITY_GATE,
        lateIssue,
        mode
      );
      const crossesPlan =
        stage !== null &&
        (findLegalTransitionPath(stage, STAGE_QUALITY_GATE, mode) ?? []).includes(STAGE_PLAN);
      const planPrerequisite =
        crossesPlan && !ctx.snapshot?.planDir
          ? `\`codeloop plan --issue ${lateIssue ?? '<n>'} --plan-dir <dir>\` first (the checkpoint records no plan directory), then `
          : '';
      const recovery =
        walkBack === null
          ? ''
          : ` To file it, ${planPrerequisite}walk back: ${walkBack}, then re-run \`${formatGateReportChannelCommand(lateIssue)}\`.`;
      console.error(
        `✗ Gate evidence refused: checkpoint is at ${stage ?? '(none)'}; evidence can only be filed at ${STAGE_QUALITY_GATE}, the one stage whose exit consumes it.${recovery} Nothing was written.`
      );
      return EXIT_CODE_FAILURE;
    }

    let rawReport: string;
    try {
      rawReport =
        options.reportFile !== null && options.reportFile !== '-'
          ? fs.readFileSync(path.resolve(options.reportFile), 'utf8')
          : fs.readFileSync(0, 'utf8');
    } catch (err: unknown) {
      console.error(
        `✗ Could not read the gate report: ${err instanceof Error ? err.message : String(err)}`
      );
      return EXIT_CODE_FAILURE;
    }

    // The round is stamped FROM THE CHECKPOINT: a block that certifies a
    // different round is refused, so a stale PASSED can never certify a
    // later run. One formula, shared with the ingest side (issue #311).
    const gateRound = resolveGateRound(ctx.snapshot?.history);

    let report: GateResultReport;
    try {
      report = GateResultReport.parseBlock(rawReport, gateRound);
    } catch (err: unknown) {
      console.error(`✗ ${err instanceof Error ? err.message : String(err)}`);
      return EXIT_CODE_FAILURE;
    }

    // Issue #408 (D2): a PASSED report certifies the gate only when its
    // commands cover the plan's declared Quality Gate Targets. Issue #444:
    // the SAME assessment also adjudicates the plan's declared smoke
    // protocol. Both are read from ONE plan document and assessed BEFORE the
    // `--dry-run` branch so a preview reports the SAME findings a real
    // filing would raise — and writes nothing in either case.
    const coverage = assessGateEvidenceCoverage({
      planGenerator,
      workspaceDir: options.workspaceDir || process.cwd(),
      issue: ctx.issue ?? issueValue ?? null,
      planPath:
        ctx.snapshot?.planPath ??
        ctx.snapshot?.approvedPlanPath ??
        options.planPath ??
        null,
      planDir: ctx.snapshot?.planDir ?? options.planDir ?? null,
      report
    });
    if (coverage.assessed && !coverage.covered) {
      const refusal = formatGateTargetCoverageRefusal(
        coverage.missing,
        coverage.declared.length,
        ctx.issue ?? issueValue ?? null,
        'filing'
      );
      if (options.dryRun) {
        console.error(`[dry-run] ${refusal}`);
        console.error('[dry-run] Nothing was written.');
      } else {
        console.error(`✗ ${refusal}`);
      }
      return EXIT_CODE_FAILURE;
    }

    // Issue #444: a PASSED report that declares NOT_DECLARED, omits the
    // protocol, or reports a subset / renamed / duplicated / skipped check
    // does not evidence the plan's frozen Manual Smoke Test Protocol.
    {
      const smoke = coverage.smoke;
      if (smoke.assessed && !smoke.covered) {
        const refusal = formatGateSmokeCoverageRefusal({
          reason: smoke.reason,
          protocol: report.smokeProtocol,
          declaredCount: smoke.declared.length,
          missing: smoke.missing,
          skipped: smoke.skipped,
          failed: smoke.failed,
          unknown: smoke.unknown,
          duplicate: smoke.duplicate,
          issue: ctx.issue ?? issueValue ?? null,
          channel: 'filing'
        });
        if (options.dryRun) {
          console.error(`[dry-run] ${refusal}`);
          console.error('[dry-run] Nothing was written.');
        } else {
          console.error(`✗ ${refusal}`);
        }
        return EXIT_CODE_FAILURE;
      }
    }

    // Issues #412/#415: a PASSED block that names a test command but records
    // testsPassed = 0 (executed nothing) or null (never measured) is not
    // evidence. Assessed BEFORE the `--dry-run` branch so a preview reports
    // the SAME finding a real filing would raise — and writes nothing.
    {
      const refusal = gateTestEvidenceRefusal(report);
      if (refusal) {
        const rendered = formatGateZeroTestRefusal(
          refusal.commands,
          ctx.issue ?? issueValue ?? null,
          'filing',
          refusal.gap
        );
        if (options.dryRun) {
          console.error(`[dry-run] ${rendered}`);
          console.error('[dry-run] Nothing was written.');
        } else {
          console.error(`✗ ${rendered}`);
        }
        return EXIT_CODE_FAILURE;
      }
    }

    if (options.dryRun) {
      if (options.json) {
        console.log(
          JSON.stringify(
            {
              dryRun: true,
              recorded: false,
              verdict: report.verdict,
              testsStatus: report.testsStatus,
              durationMs: report.durationMs
            },
            null,
            2
          )
        );
        return EXIT_CODE_SUCCESS;
      }
      console.log(`[dry-run] Would record gate evidence: ${report.formatConfirmation()}`);
      console.log('[dry-run] Nothing was written.');
      return EXIT_CODE_SUCCESS;
    }

    const issueForEvidence = ctx.issue ?? issueValue ?? null;
    const gateReportRepo = new FileGateReportRepository({
      workspaceDir: options.workspaceDir || process.cwd(),
      issue: issueForEvidence
    });
    // Issue #606: a repeated filing for the SAME gate round is idempotent —
    // leave the evidence file and ledger untouched and report a deduplicated
    // success. A different round keeps the existing overwrite behaviour.
    const existingReport = gateReportRepo.load(issueForEvidence);
    if (existingReport && existingReport.gateRound === report.gateRound) {
      const existingPath = gateReportRepo.getEvidencePath(issueForEvidence);
      if (options.json) {
        console.log(
          JSON.stringify(
            {
              dryRun: false,
              recorded: false,
              alreadyRecorded: true,
              deduped: true,
              verdict: existingReport.verdict,
              testsStatus: existingReport.testsStatus,
              durationMs: existingReport.durationMs,
              evidencePath: existingPath
            },
            null,
            2
          )
        );
        return EXIT_CODE_SUCCESS;
      }
      console.log(
        `✓ Gate evidence already recorded for round ${report.gateRound} (deduplicated): ${existingReport.formatConfirmation()}`
      );
      console.log(`  Evidence: ${existingPath}`);
      return EXIT_CODE_SUCCESS;
    }
    const evidencePath = gateReportRepo.save(issueForEvidence, report);

    // Issue #595: append the audit-only GATE_REPORT event (best-effort; never
    // masks a successful filing or a refusal).
    if (stateRepo.appendEvent) {
      try {
        const reportRecord = report.toJSON() as unknown as Record<string, unknown>;
        stateRepo.appendEvent({
          type: 'GATE_REPORT',
          actor: 'cli:gate-report',
          stage: ctx.snapshot?.currentStage ?? stage ?? 'UNKNOWN',
          payload: { ...reportRecord, issue: issueForEvidence, evidencePath }
        });
      } catch {
        // Audit logging is best effort.
      }
    }

    if (options.json) {
      console.log(
        JSON.stringify(
          {
            dryRun: false,
            recorded: true,
            verdict: report.verdict,
            testsStatus: report.testsStatus,
            durationMs: report.durationMs,
            evidencePath
          },
          null,
          2
        )
      );
      return EXIT_CODE_SUCCESS;
    }

    console.log(`✓ Gate evidence recorded: ${report.formatConfirmation()}`);
    console.log(`  Evidence: ${evidencePath}`);
    // Issue #311: the advice is a state-machine query, not a literal. At
    // any non-filing stage the formatter returns null and no line prints,
    // so the command can never advise a self-transition.
    const nextStep = formatGateReportAdvanceCommand(stage, issueForEvidence);
    if (nextStep !== null) {
      console.log(`  Next: ${nextStep}`);
    }
    return EXIT_CODE_SUCCESS;
  } catch (err: unknown) {
    console.error(`✗ ${err instanceof Error ? err.message : String(err)}`);
    return EXIT_CODE_FAILURE;
  }
}

export async function runDeviationCommand(cliContext: CliCommandContext): Promise<number> {
  const { options, stateRepo, issueValue } = cliContext;

  // The INBOUND CHANNEL for an implementer's plan deviation (issue #432).
  // The implementer emits `PLAN_DEVIATION:` blocks; the orchestrator files
  // them here, acknowledges them with a mandatory reason, or lists them.
  try {
    if (options.deviationFileRequested && options.deviationFile === null) {
      console.error(
        `✗ '${FLAG_DEVIATION_FILE}' was provided without a value. Nothing was recorded; supply a path, '-' for stdin, or remove the flag.`
      );
      return EXIT_CODE_FAILURE;
    }
    if (options.deviationFile !== null && options.deviationStdin) {
      console.error(
        `✗ '${FLAG_DEVIATION_FILE}' and '${FLAG_DEVIATION_STDIN}' both supply a deviation. Use one of them.`
      );
      return EXIT_CODE_FAILURE;
    }
    if (options.ackRequested && options.ack === null) {
      console.error(
        `✗ '${FLAG_ACK}' was provided without a deviation id. Nothing was acknowledged.`
      );
      return EXIT_CODE_FAILURE;
    }

    const ctx = await resolveCommandContext(stateRepo, issueValue);
    const useCase = new ManagePlanDeviationsUseCase(ctx.repo);

    if (options.ack !== null) {
      const result = await useCase.acknowledge({
        id: options.ack,
        reason: options.reason,
        dryRun: options.dryRun
      });
      if (options.json) {
        console.log(
          JSON.stringify(
            {
              dryRun: options.dryRun === true,
              acknowledged: options.dryRun !== true,
              id: result.id,
              planDeviations: result.planDeviations
            },
            null,
            2
          )
        );
        return EXIT_CODE_SUCCESS;
      }
      console.log(
        `${options.dryRun ? '[dry-run] Would acknowledge' : '✓ Acknowledged'} plan deviation ${result.id}.`
      );
      if (options.dryRun) console.log('[dry-run] Nothing was written.');
      return EXIT_CODE_SUCCESS;
    }

    if (options.deviationFile !== null || options.deviationStdin) {
      let rawText: string;
      try {
        rawText =
          options.deviationFile !== null && options.deviationFile !== '-'
            ? fs.readFileSync(path.resolve(options.deviationFile), 'utf8')
            : fs.readFileSync(0, 'utf8');
      } catch (err: unknown) {
        console.error(
          `✗ Could not read the plan deviation: ${err instanceof Error ? err.message : String(err)}`
        );
        return EXIT_CODE_FAILURE;
      }
      if (rawText.trim().length === 0) {
        console.error('✗ Plan deviation refused: the supplied block is empty.');
        return EXIT_CODE_FAILURE;
      }

      const result = await useCase.file({ text: rawText, dryRun: options.dryRun });
      if (options.json) {
        console.log(
          JSON.stringify(
            {
              dryRun: options.dryRun === true,
              recorded: options.dryRun !== true,
              id: result.id,
              planDeviations: result.planDeviations
            },
            null,
            2
          )
        );
        return EXIT_CODE_SUCCESS;
      }
      console.log(
        `${options.dryRun ? '[dry-run] Would record' : '✓ Plan deviation recorded'}: ${result.id} (unacknowledged).`
      );
      if (options.dryRun) console.log('[dry-run] Nothing was written.');
      return EXIT_CODE_SUCCESS;
    }

    const result = await useCase.list();
    if (options.json) {
      console.log(
        JSON.stringify({ dryRun: true, planDeviations: result.planDeviations }, null, 2)
      );
      return EXIT_CODE_SUCCESS;
    }
    if (result.planDeviations.length === 0) {
      console.log('No plan deviations are recorded.');
      return EXIT_CODE_SUCCESS;
    }
    for (const record of result.planDeviations) {
      console.log(
        `${record.id} (${record.acknowledged ? 'acknowledged' : 'unacknowledged'}) — plan section "${record.planSection}" pins "${record.planLiteral}"; the implementation asserts "${record.implementedAssertion}"`
      );
    }
    return EXIT_CODE_SUCCESS;
  } catch (err: unknown) {
    console.error(`✗ ${err instanceof Error ? err.message : String(err)}`);
    return EXIT_CODE_FAILURE;
  }
}
