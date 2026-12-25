import { formatVerdictInputMissing, formatStageBadge } from '../formatting';
import { resolveCommandContext } from '../scope';
import type { CritiqueProvenance } from '../../../domain';
import { FLAG_VERDICT_FILE, HINT_VERDICT_FILE_INPUT, EXIT_CODE_FAILURE, FLAG_REVIEW_OUTPUT, HINT_REVIEW_OUTPUT_INPUT, formatCritiqueReportInputMissing, FLAG_CRITIQUE_REPORT, CRITIQUE_REPORT_STDIN, FLAG_VERDICT_STDIN, VERDICT_INPUT_SOURCE_STDIN, HINT_VERDICT_STDIN_INPUT, ReviewVerdict, AiReviewReport, formatCritiqueReportUnreadable, formatCritiqueReportEmpty, formatCritiqueReportParseFailure, parseCritiqueProvenance, CRITIQUE_PROVENANCE_SUFFIX, formatNonActionableFindingsNote, formatRefutedFindingsNote, STAGE_IMPLEMENT, EXIT_CODE_SUCCESS, NOTE_REVIEW_CRITIQUE_NOT_VERIFIED, ReviewerSubagentError, RefutationRefusedError } from '../../../domain';
import { ResolveSubagentUseCase, RunReviewUseCase } from '../../../application';
import { FileGateReportRepository } from '../../../infrastructure';
import * as fs from 'fs';
import * as path from 'path';
import type { CliCommandContext } from '../context';

export async function runReviewCommand(cliContext: CliCommandContext): Promise<number> {
  const { options, stateRepo, issueValue, configRepo, githubGateway, promptRepo, planGenerator, standardsRepo, critique, commandExecutor, critiqueInstaller, confirmationPrompt, refutations, promptsAllowed, stateRoot, lifecycleWorkspaceDir } = cliContext;

  // The INBOUND CHANNEL for a dispatched Reviewer subagent's verdict
  // (issue #269). The reviewer produces a `REVIEW_STATUS: APPROVED |
  // CHANGES_REQUESTED` block; `RunReviewParams.reviewOutput` is the
  // domain's chosen seam for it — and until now NO command supplied it, so
  // the verdict was structurally unrecordable.

  // A verdict was REQUESTED but its value never arrived (issue #269, R1).
  //
  // This is checked BEFORE anything else — before the scope is resolved
  // and long before the use case runs — so nothing is read, nothing is
  // written and NO checkpoint is touched. Falling through to the critique
  // path would record a `SKIPPED` verdict: a SILENT downgrade of the
  // reviewer's real verdict, which is exactly what this channel exists to
  // prevent.
  if (options.verdictFileRequested && options.verdictFile === null) {
    console.error(`✗ ${formatVerdictInputMissing(FLAG_VERDICT_FILE, HINT_VERDICT_FILE_INPUT)}`);
    return EXIT_CODE_FAILURE;
  }
  if (options.reviewOutputRequested && options.reviewOutput === null) {
    console.error(`✗ ${formatVerdictInputMissing(FLAG_REVIEW_OUTPUT, HINT_REVIEW_OUTPUT_INPUT)}`);
    return EXIT_CODE_FAILURE;
  }
  // Issue #297: the Tier 1 evidence flag failed the same way. A report that
  // was requested but never supplied must not become "no cross-check".
  if (options.critiqueReportRequested && options.critiqueReport === null) {
    console.error(`✗ ${formatCritiqueReportInputMissing(FLAG_CRITIQUE_REPORT)}`);
    return EXIT_CODE_FAILURE;
  }
  // ONE stdin: a verdict on stdin and a critique report on stdin cannot both
  // be read, so the invocation is refused before anything is consumed.
  if (options.verdictStdin && options.critiqueReport === CRITIQUE_REPORT_STDIN) {
    console.error(
      `✗ ${FLAG_VERDICT_STDIN} and ${FLAG_CRITIQUE_REPORT} - both read stdin. Supply one of them from a file.`
    );
    return EXIT_CODE_FAILURE;
  }

  try {
    const ctx = await resolveCommandContext(stateRepo, issueValue);
    const resolveSubagentUseCase = new ResolveSubagentUseCase(configRepo, githubGateway, promptRepo);
    const reviewUseCase = new RunReviewUseCase(
      ctx.repo,
      configRepo,
      planGenerator,
      standardsRepo,
      critique,
      commandExecutor,
      resolveSubagentUseCase,
      critiqueInstaller,
      confirmationPrompt,
      // Issue #455: `review` performs the certifying `QUALITY_GATE -> REVIEW`
      // hop internally; it must certify through the same gate evidence
      // channel the `gate-report` command writes to.
      new FileGateReportRepository({
        workspaceDir: stateRoot,
        issue: ctx.issue ?? issueValue ?? null
      })
    );

    // Resolve the reviewer's verdict text (the inbound channel).
    let reviewOutput: string | null = null;
    let reviewOutputSource: string | null = null;
    try {
      if (options.reviewOutput !== null) {
        reviewOutput = options.reviewOutput;
        reviewOutputSource = FLAG_REVIEW_OUTPUT;
      } else if (options.verdictFile !== null) {
        reviewOutput = fs.readFileSync(options.verdictFile, 'utf8');
        reviewOutputSource = options.verdictFile;
      } else if (options.verdictStdin) {
        reviewOutput = fs.readFileSync(0, 'utf8');
        reviewOutputSource = VERDICT_INPUT_SOURCE_STDIN;
        // A verdict was REQUESTED on stdin but stdin carried none
        // (issue #269, R1): the same silent-SKIPPED hole as a
        // present-but-valueless flag, so it fails loudly too.
        if (reviewOutput.trim().length === 0) {
          console.error(`✗ ${formatVerdictInputMissing(FLAG_VERDICT_STDIN, HINT_VERDICT_STDIN_INPUT)}`);
          return EXIT_CODE_FAILURE;
        }
      }
    } catch (err: unknown) {
      console.error(
        `✗ Could not read the reviewer verdict: ${err instanceof Error ? err.message : String(err)}`
      );
      return EXIT_CODE_FAILURE;
    }

    // A parse failure is a HARD failure (issue #269), and it is detected
    // BEFORE anything else: an unreadable verdict is the more actionable
    // diagnostic, and the use case's own stage guard would otherwise mask
    // it with "Cannot run review from stage ...". `ReviewVerdict.parse` is
    // the ONE parser — the use case parses the same text again, so the
    // recorded verdict is the reviewer's verdict or nothing.
    if (reviewOutput !== null) {
      try {
        ReviewVerdict.parse(reviewOutput);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`✗ Reviewer verdict could not be parsed: ${message}`);
        return EXIT_CODE_FAILURE;
      }
    }

    // Issue #297: the Tier 1 evidence is read and PARSED here — before the
    // use case runs — so an unreadable or unparseable report cannot leave a
    // half-applied checkpoint behind. A supplied report suppresses the
    // critique subprocess but never the two-tier invariant itself.
    //
    // Issue #400 (D2b): three failure classes, three messages. A missing or
    // unreadable file is the signature of a crashed critique run, and it
    // must never be reported as a parse failure: that names the evidence
    // file instead of the stage that failed.
    let priorCritiqueReport: AiReviewReport | null = null;
    if (options.critiqueReport !== null) {
      let rawReport: string;
      try {
        rawReport =
          options.critiqueReport === CRITIQUE_REPORT_STDIN
            ? fs.readFileSync(0, 'utf8')
            : fs.readFileSync(options.critiqueReport, 'utf8');
      } catch (err: unknown) {
        console.error(
          formatCritiqueReportUnreadable(
            options.critiqueReport,
            err instanceof Error ? err.message : String(err)
          )
        );
        return EXIT_CODE_FAILURE;
      }
      if (rawReport.trim().length === 0) {
        console.error(formatCritiqueReportEmpty(options.critiqueReport));
        return EXIT_CODE_FAILURE;
      }
      try {
        priorCritiqueReport = AiReviewReport.parse(rawReport);
      } catch (err: unknown) {
        console.error(
          formatCritiqueReportParseFailure(err instanceof Error ? err.message : String(err))
        );
        return EXIT_CODE_FAILURE;
      }
    }

    // Issue #445 (AC2): the provenance sidecar the Tier 1 command publishes
    // beside the report. Absent/unreadable/stdin => unbound, never "verified".
    let critiqueProvenance: CritiqueProvenance | null = null;
    if (options.critiqueReport !== null && options.critiqueReport !== CRITIQUE_REPORT_STDIN) {
      try {
        critiqueProvenance = parseCritiqueProvenance(
          fs.readFileSync(
            `${path.resolve(options.critiqueReport)}${CRITIQUE_PROVENANCE_SUFFIX}`,
            'utf8'
          )
        );
      } catch {
        critiqueProvenance = null;
      }
    }

    const result = await reviewUseCase.execute({
      issue: issueValue,
      reviewOutput,
      priorCritiqueReport,
      critiqueProvenance,
      refutations,
      baseRef: options.baseBranch || undefined,
      configPath: options.configPath,
      dryRun: options.dryRun,
      interactive: promptsAllowed,
      workspaceDir: lifecycleWorkspaceDir
    });

    // Issue #349: BOTH exemptions are never silent, and both notes go to
    // stderr — printed before the `--json`/human branches so stdout stays
    // exactly one parseable document (R-5).
    const nonActionableNote = formatNonActionableFindingsNote(result.nonActionableFindings);
    if (nonActionableNote) {
      console.error(nonActionableNote);
    }
    const refutedNote = formatRefutedFindingsNote(
      result.refutations.map((refutation) => ({
        target: refutation.target,
        severity: refutation.severity,
        actionability: refutation.actionability,
        body: refutation.bodyExcerpt,
        reason: refutation.reason
      }))
    );
    if (refutedNote) {
      console.error(refutedNote);
    }

    if (options.json) {
      // A SINGLE JSON document on stdout; warnings go to stderr so stdout
      // stays parseable.
      //
      // On a dry run the payload must NOT assert state that was never
      // written (#275.6 / #248): `currentStage` stays the on-disk stage,
      // the untaken stage travels as `wouldSetStage`, the unfiled verdict as
      // `wouldRecordVerdict`, and `reviewVerdict` is omitted entirely.
      const dryRun = options.dryRun === true;
      const payload: Record<string, unknown> = {
        dryRun,
        verdict: result.verdict.toJSON(),
        verdictSource: result.reviewSource,
        critiqueVerified: result.critiqueVerified,
        passed: result.passed,
        // Issue #349 (additive, both arms): the machine-readable mirror of
        // this round's exemptions and audit trail. `[]` when none.
        nonActionableFindings: result.nonActionableFindings,
        refutations: result.refutations,
        // Issue #432: the current run's AC evidence (always present).
        acEvidence: result.acEvidence,
        // Issue #614: reviewer-reported clean-room violations (always present).
        cleanRoomViolations: result.cleanRoomViolations
      };
      if (dryRun) {
        payload.previousStage = result.previousStage ?? result.currentStage;
        payload.currentStage = result.previousStage ?? result.currentStage;
        payload.wouldSetStage = result.currentStage;
        payload.wouldRecordVerdict = result.verdict.status;
        payload.wouldRecordCritiqueVerified = result.critiqueVerified;
      } else {
        payload.currentStage = result.currentStage;
        payload.reviewVerdict = result.verdict.status;
        // Issue #284 (D7): THIS round's reviewer status, read from the run
        // that just computed it. A critique-only re-run supplies no block,
        // so the key is absent — never the previous round's status, which
        // is what scanning history backwards reported.
        if (result.reviewerVerdict) {
          payload.reviewerVerdict = result.reviewerVerdict;
        }
        if (result.reviewedBaseCommit) {
          payload.reviewedBaseCommit = result.reviewedBaseCommit;
        }
      }
      console.log(JSON.stringify(payload, null, 2));
      if (!result.passed) {
        console.error(
          dryRun
            ? `[dry-run] Would record verdict ${result.verdict.status} and revert to ${formatStageBadge(STAGE_IMPLEMENT)}.`
            : '✗ AI Review requested changes. Pipeline reverted to IMPLEMENT.'
        );
      }
      return result.passed ? EXIT_CODE_SUCCESS : EXIT_CODE_FAILURE;
    }

    // Issue #315 (Defect D, AC-6): `formatReportText()` owns the report's
    // title, so printing one here rendered TWO headers for one report. The
    // leading newline is kept so the report still starts on its own line.
    console.log(`\n${result.verdict.formatReportText()}`);
    console.log('');
    // The stage on disk. On a dry run this is the ONLY stage that exists,
    // so the unwritten next stage is never presented as the current one.
    if (options.dryRun) {
      console.log(`Current Stage  : ${formatStageBadge(result.previousStage ?? result.currentStage)}`);
    }
    console.log(`Verdict Source : ${result.reviewSource ?? 'unknown'}`);
    console.log(`Critique Verified : ${result.critiqueVerified}`);
    if (result.cleanRoomViolations.length > 0) {
      console.log(`Clean Room Violations : ${result.cleanRoomViolations.length}`);
    }
    if (reviewOutputSource) {
      console.log(`Verdict Input  : ${reviewOutputSource}`);
    }
    // Issue #297: a filed APPROVED that Tier 1 never cross-checked is
    // recorded, but it must say so — on stderr, so stdout stays a report.
    if (result.verdict.isApproved() && !result.critiqueVerified) {
      console.error(NOTE_REVIEW_CRITIQUE_NOT_VERIFIED);
    }

    if (options.dryRun) {
      if (!result.passed) {
        console.error(
          `[dry-run] Would record verdict ${result.verdict.status} and revert to ${formatStageBadge(STAGE_IMPLEMENT)}.`
        );
        return EXIT_CODE_FAILURE;
      }
      console.log(`[dry-run] Would set stage : ${formatStageBadge(result.currentStage)}`);
      console.log(
        `[dry-run] Would record verdict ${result.verdict.status} — nothing was recorded.`
      );
      return EXIT_CODE_SUCCESS;
    }

    console.log(`Next Stage     : ${formatStageBadge(result.currentStage)}`);

    if (!result.passed) {
      console.error('✗ AI Review requested changes. Pipeline reverted to IMPLEMENT.');
      return EXIT_CODE_FAILURE;
    }

    console.log('\n✓ AI Review recorded.');
    return EXIT_CODE_SUCCESS;
  } catch (err: unknown) {
    // A parse failure is a HARD failure (issue #269): the verdict block
    // could not be parsed, so NOTHING is recorded. The command must never
    // re-run the review without the reviewer's output — that would
    // silently downgrade a CHANGES_REQUESTED to a SKIPPED.
    if (err instanceof ReviewerSubagentError) {
      console.error(`✗ Reviewer verdict could not be parsed: ${err.message}`);
      return EXIT_CODE_FAILURE;
    }
    // Issue #349: every refused refutation is printed, not just the first.
    if (err instanceof RefutationRefusedError) {
      for (const line of err.refusals) {
        console.error(line);
      }
      return EXIT_CODE_FAILURE;
    }
    console.error(`✗ Review failed: ${err instanceof Error ? err.message : String(err)}`);
    return EXIT_CODE_FAILURE;
  }
}
