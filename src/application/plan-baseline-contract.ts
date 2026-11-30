/**
 * codeloop - Plan baseline contract guard (issue #388, Defect 1)
 *
 * Nothing used to compare a plan-declared baseline with measurement. The
 * declared value travelled through APPROVAL as normative, and the first actor
 * asked to satisfy it was the implementer. On the #382 run `DA-METRICS-1`
 * declared `{ additions: 3, deletions: 0 }` while the fixture measured four
 * additions — an implementer following the plan would have changed a correct
 * metric to a wrong one.
 *
 * This guard has three layers:
 *
 *   - STRUCTURAL: `BaselineEvidence` refuses a header that claims reproduction
 *     without a `### Baseline Evidence` section, an incomplete claim, or a body
 *     line that restates a claim id with a different value. None of that runs a
 *     command.
 *   - BUILD REFUSAL: every claim's `Command` is scanned for a build-like
 *     construct BEFORE anything executes. A baseline command must never rebuild
 *     the workspace root — the root build is the tool executing the gate.
 *   - CWD CONTRACT (issue #418): a command that resolves the workspace's build
 *     output is refused before anything executes, because the same guard
 *     measures at the operator's workspace at APPROVAL and in the task worktree
 *     at IMPLEMENT, and only build-output-free commands agree in both.
 *   - MEASURED: each claim's `Command` is executed (outside `--dry-run`) with a
 *     bounded timeout, once per claim, and `evaluateBaselineClaim` decides the
 *     `Declared`/`Output` verdict against the fresh stdout. `Declared` and
 *     `Output` are both checked; a prose `Declared` passes only when `Output`
 *     verifies, and the author is warned to copy the literal stdout.
 *
 * Mirrors `gate-target-contract.ts`: unreadable plans are left to the other
 * guards, and `--dry-run` WARNS instead of throwing so a preview can never
 * report success for an approval the real run refuses.
 */

import {
  BASELINE_DECLARED_SHAPE_SENTENCE,
  BASELINE_RULE_BODY_MISMATCH,
  BASELINE_RULE_MISSING_COMMAND,
  BASELINE_RULE_MISSING_EVIDENCE,
  BASELINE_RULE_MISSING_OUTPUT,
  BASELINE_RULE_MISSING_VALUE,
  BASELINE_VERDICT_OUTPUT_MISMATCH,
  BASELINE_VERDICT_PROSE_OUTPUT_VERIFIED,
  BaselineClaim,
  BaselineEvidence,
  BaselineFinding,
  DEFAULT_BASELINE_TIMEOUT_SECONDS,
  MSG_PLAN_BASELINE_BODY_MISMATCH,
  MSG_PLAN_BASELINE_COMMAND_FAILED,
  MSG_PLAN_BASELINE_EVIDENCE_MISSING,
  MSG_PLAN_BASELINE_INCOMPLETE,
  MSG_PLAN_BASELINE_MISMATCH,
  MSG_PLAN_BASELINE_OUTPUT_MISMATCH,
  MSG_PLAN_BASELINE_ROOT_BUILD,
  MSG_PLAN_BASELINE_SNAPSHOT_MISMATCH,
  MSG_PLAN_BASELINE_SNAPSHOT_MISSING,
  MSG_PLAN_BASELINE_WORKSPACE_BUILD_OUTPUT,
  PlanBaselineClaimSnapshot,
  PlanBaselineSnapshot,
  STAGE_APPROVAL,
  ValidationError,
  detectRootBuildCommand,
  detectWorkspaceBuildOutputCommand,
  evaluateBaselineClaim
} from '../domain';
import { CommandExecutorPort, PlanGeneratorPort } from '../ports';

export interface PlanBaselineContractParams {
  readonly planGenerator?: PlanGeneratorPort;
  readonly planPath: string | null;
  readonly workspaceDir: string;
  readonly commandExecutor?: CommandExecutorPort;
  readonly dryRun?: boolean;
  /**
   * The pre-state evidence a first approval recorded (issue #541). When
   * present, the contract compares the revised plan text with it and executes
   * NOTHING, so an implemented tree is never mistaken for the pre-state.
   */
  readonly snapshot?: PlanBaselineSnapshot | null;
  /**
   * True when this checkpoint already approved AND implemented but carries no
   * snapshot (a legacy checkpoint, issue #541). Re-measuring would compare a
   * post-state tree with a pre-state claim, so it is refused as a migration.
   */
  readonly priorApprovalWithoutSnapshot?: boolean;
  /** Receives the measured evidence so the caller can record it with the digest. */
  readonly onMeasured?: (snapshot: PlanBaselineSnapshot) => void;
}

const MAX_STDERR_IN_MESSAGE = 400;

function truncateDetail(text: string): string {
  const trimmed = String(text ?? '').trim();
  return trimmed.length > MAX_STDERR_IN_MESSAGE
    ? `${trimmed.slice(0, MAX_STDERR_IN_MESSAGE)}…`
    : trimmed;
}

/** The refusal for one claim whose revised text drifted from approved evidence. */
function snapshotMismatch(
  claim: { readonly id: string; readonly line: number },
  field: string,
  approved: string,
  revised: string
): string {
  return MSG_PLAN_BASELINE_SNAPSHOT_MISMATCH.replace('{claim}', () => claim.id)
    .replace('{line}', () => String(claim.line))
    .replace('{field}', () => field)
    .replace('{approved}', () => approved)
    .replace('{revised}', () => revised);
}

/**
 * Refuses a revised plan whose baseline claims drifted from the pre-state
 * evidence the first approval recorded (issue #541).
 *
 * The comparison is over PLAN TEXT only and executes nothing. The claim-id set
 * must match, and each claim's `command`, `declared` and `output` must be
 * byte-identical to what was approved.
 */
function assertBaselineSnapshotMatches(
  snapshot: PlanBaselineSnapshot,
  claims: readonly BaselineClaim[],
  planPath: string
): void {
  const recorded = new Map(snapshot.claims.map((claim) => [claim.id, claim]));
  const current = new Set(claims.map((claim) => claim.id));

  for (const claim of claims) {
    const approved = recorded.get(claim.id);
    if (!approved) {
      throw new ValidationError(
        'planBaseline',
        planPath,
        snapshotMismatch(claim, 'the claim set', 'no such claim', `the new claim "${claim.id}"`)
      );
    }
    if (approved.command !== claim.command) {
      throw new ValidationError(
        'planBaseline',
        planPath,
        snapshotMismatch(claim, 'the command', approved.command, claim.command)
      );
    }
    if (approved.declared !== claim.declared) {
      throw new ValidationError(
        'planBaseline',
        planPath,
        snapshotMismatch(claim, 'the declared value', approved.declared, claim.declared)
      );
    }
    if (approved.output !== claim.output) {
      throw new ValidationError(
        'planBaseline',
        planPath,
        snapshotMismatch(claim, 'the declared output', approved.output, claim.output)
      );
    }
  }

  for (const approved of snapshot.claims) {
    if (current.has(approved.id)) continue;
    throw new ValidationError(
      'planBaseline',
      planPath,
      snapshotMismatch(
        { id: approved.id, line: approved.line },
        'the claim set',
        `the approved claim "${approved.id}"`,
        'no such claim'
      )
    );
  }
}

function formatStructuralFindings(findings: readonly BaselineFinding[]): string {
  return findings
    .map((finding) => {
      if (finding.rule === BASELINE_RULE_MISSING_EVIDENCE) {
        return MSG_PLAN_BASELINE_EVIDENCE_MISSING.replace('{detail}', () => finding.excerpt);
      }
      if (finding.rule === BASELINE_RULE_MISSING_VALUE) {
        return MSG_PLAN_BASELINE_INCOMPLETE.replace('{claim}', () => finding.claim ?? '(unknown)')
          .replace('{line}', () => String(finding.line))
          .replace('{detail}', () => 'the declared value is missing');
      }
      if (finding.rule === BASELINE_RULE_MISSING_COMMAND) {
        return MSG_PLAN_BASELINE_INCOMPLETE.replace('{claim}', () => finding.claim ?? '(unknown)')
          .replace('{line}', () => String(finding.line))
          .replace('{detail}', () => 'the measuring command is missing');
      }
      if (finding.rule === BASELINE_RULE_MISSING_OUTPUT) {
        return MSG_PLAN_BASELINE_INCOMPLETE.replace('{claim}', () => finding.claim ?? '(unknown)')
          .replace('{line}', () => String(finding.line))
          .replace('{detail}', () => 'the command output is missing');
      }
      if (finding.rule === BASELINE_RULE_BODY_MISMATCH) {
        return MSG_PLAN_BASELINE_BODY_MISMATCH.replace('{claim}', () => finding.claim ?? '(unknown)')
          .replace('{line}', () => String(finding.line))
          .replace('{declared}', () => finding.declared ?? '(unknown)')
          .replace('{restated}', () => finding.restated ?? '(unknown)')
          .replace('{excerpt}', () => finding.excerpt);
      }
      return `${finding.rule} at plan line ${finding.line}: ${finding.excerpt}`;
    })
    .join('\n');
}

/**
 * Throws `ValidationError('planBaseline', …)` unless the plan's declared
 * baselines are carried by evidence and match measurement.
 */
export async function assertPlanBaselineContract(
  params: PlanBaselineContractParams
): Promise<void> {
  const { planGenerator, planPath } = params;
  if (!planGenerator || !planPath) return;

  let content: string;
  try {
    content = planGenerator.readPlanDocument(planPath);
  } catch {
    // An unreadable plan is not a baseline list; other guards report that.
    return;
  }

  const evidence = BaselineEvidence.fromPlan(content);

  if (evidence.findings.length > 0) {
    const reason = `${formatStructuralFindings(evidence.findings)} (plan: ${planPath})`;
    if (params.dryRun) {
      console.warn(`[codeloop] Warning: ${reason}`);
      return;
    }
    throw new ValidationError('planBaseline', planPath, reason);
  }

  if (evidence.claimedReproduction && evidence.claims.length === 0) {
    const reason = `${MSG_PLAN_BASELINE_EVIDENCE_MISSING.replace(
      '{detail}',
      () => 'the header claims reproduction but no claim was found'
    )} (plan: ${planPath})`;
    if (params.dryRun) {
      console.warn(`[codeloop] Warning: ${reason}`);
      return;
    }
    throw new ValidationError('planBaseline', planPath, reason);
  }

  // A preview must not run plan-authored code.
  if (params.dryRun) {
    if (evidence.claims.length > 0) {
      console.warn(
        `[codeloop] Warning: --dry-run: ${evidence.claims.length} plan baseline claim(s) were NOT measured; a real approval executes each command and refuses a mismatch.`
      );
    }
    for (const claim of evidence.claims) {
      if (claim.command.length === 0) continue;
      const match = detectRootBuildCommand(claim.command, { workspaceDir: params.workspaceDir });
      if (!match) continue;
      console.warn(
        `[codeloop] Warning: --dry-run: claim "${claim.id}" runs a build-like command (${match.label}); a real approval refuses it.`
      );
    }
    for (const claim of evidence.claims) {
      if (claim.command.length === 0) continue;
      const match = detectWorkspaceBuildOutputCommand(claim.command);
      if (!match) continue;
      console.warn(
        `[codeloop] Warning: --dry-run: claim "${claim.id}" resolves workspace build output (${match.label}); a real approval refuses it.`
      );
    }
    return;
  }

  // PRE-FLIGHT (issue #402, D2): a build-like baseline command is refused BY
  // NAME before anything executes, so the guard can never rebuild the root
  // build — the tool executing the pipeline — mid-run.
  //
  // Issue #541: this runs in BOTH modes. A snapshot comparison is still a
  // plan-text verdict, so the same preflights decide it.
  for (const claim of evidence.claims) {
    if (claim.command.length === 0) continue;
    const match = detectRootBuildCommand(claim.command, {
      workspaceDir: params.workspaceDir
    });
    if (!match) continue;

    throw new ValidationError(
      'planBaseline',
      planPath,
      MSG_PLAN_BASELINE_ROOT_BUILD.replace('{claim}', () => claim.id)
        .replace('{line}', () => String(claim.line))
        .replace('{command}', () => claim.command)
        .replace('{match}', () => match.label)
    );
  }

  // PRE-FLIGHT (issue #418): a command that resolves the workspace's build
  // output is refused BY NAME before anything executes. The verdict is a pure
  // function of the command text, so APPROVAL (operator workspace) and
  // IMPLEMENT (task worktree) refuse the same plan in the same way even though
  // they measure in different directories.
  for (const claim of evidence.claims) {
    if (claim.command.length === 0) continue;
    const match = detectWorkspaceBuildOutputCommand(claim.command);
    if (!match) continue;
    throw new ValidationError(
      'planBaseline',
      planPath,
      MSG_PLAN_BASELINE_WORKSPACE_BUILD_OUTPUT.replace('{claim}', () => claim.id)
        .replace('{line}', () => String(claim.line))
        .replace('{match}', () => match.label)
        .replace('{command}', () => claim.command)
        .replace('{cwd}', () => params.workspaceDir)
    );
  }

  // Issue #541: a recorded pre-state snapshot is compared against the REVISED
  // PLAN TEXT — nothing executes. This is what makes
  // `IMPLEMENT -> PLAN -> APPROVAL` complete: the first approval measured the
  // pre-state, and a later approval must not re-measure the implemented tree.
  const snapshot = params.snapshot ?? null;
  if (snapshot !== null) {
    assertBaselineSnapshotMatches(snapshot, evidence.claims, planPath);
    return;
  }

  // Issue #541: a checkpoint that already implemented and carries no snapshot
  // cannot reconstruct its pre-state. Refuse as a migration rather than
  // measure the post-state tree against a pre-state claim.
  if (params.priorApprovalWithoutSnapshot && evidence.claims.length > 0) {
    const claim = evidence.claims[0];
    throw new ValidationError(
      'planBaseline',
      planPath,
      MSG_PLAN_BASELINE_SNAPSHOT_MISSING.replace('{claim}', () => claim.id).replace(
        '{line}',
        () => String(claim.line)
      )
    );
  }

  const executor = params.commandExecutor;
  if (!executor) {
    if (evidence.claims.length > 0) {
      console.warn(
        '[codeloop] Warning: plan baseline commands were not measured — no command executor is wired.'
      );
    }
    return;
  }

  const measuredClaims: PlanBaselineClaimSnapshot[] = [];

  for (const claim of evidence.claims) {
    if (claim.command.length === 0) continue;

    const result = await executor.execute(claim.command, {
      cwd: params.workspaceDir,
      timeoutMs: DEFAULT_BASELINE_TIMEOUT_SECONDS * 1000
    });

    if (result.timedOut || result.exitCode !== 0) {
      const detail = result.timedOut
        ? `timed out after ${DEFAULT_BASELINE_TIMEOUT_SECONDS}s`
        : `exited ${result.exitCode}: ${truncateDetail(result.stderr || result.combinedOutput)}`;
      throw new ValidationError(
        'planBaseline',
        planPath,
        MSG_PLAN_BASELINE_COMMAND_FAILED.replace('{claim}', () => claim.id)
          .replace('{line}', () => String(claim.line))
          .replace('{command}', () => claim.command)
          .replace('{detail}', () => detail)
          .replace('{cwd}', () => params.workspaceDir)
      );
    }

    const verdict = evaluateBaselineClaim(claim, result.stdout);

    if (verdict.reason === BASELINE_VERDICT_PROSE_OUTPUT_VERIFIED) {
      console.warn(
        `[codeloop] Warning: plan baseline claim "${claim.id}" was accepted on its verified Output, but its Declared label is prose. ${BASELINE_DECLARED_SHAPE_SENTENCE}`
      );
    }
    if (verdict.accepted) {
      measuredClaims.push({
        id: claim.id,
        line: claim.line,
        command: claim.command,
        declared: claim.declared,
        output: claim.output,
        measured: verdict.measured,
        workspaceDir: params.workspaceDir,
        capturedAt: new Date().toISOString()
      });
      continue;
    }

    if (verdict.reason === BASELINE_VERDICT_OUTPUT_MISMATCH) {
      throw new ValidationError(
        'planBaseline',
        planPath,
        MSG_PLAN_BASELINE_OUTPUT_MISMATCH.replace('{claim}', () => claim.id)
          .replace('{line}', () => String(claim.line))
          .replace('{declared}', () => claim.declared)
          .replace('{output}', () => claim.output)
          .replace('{measured}', () => verdict.measured)
          .replace('{command}', () => claim.command)
          .replace('{cwd}', () => params.workspaceDir)
      );
    }

    throw new ValidationError(
      'planBaseline',
      planPath,
      MSG_PLAN_BASELINE_MISMATCH.replace('{claim}', () => claim.id)
        .replace('{line}', () => String(claim.line))
        .replace('{declared}', () => claim.declared)
        .replace('{measured}', () => verdict.measured)
        .replace('{command}', () => claim.command)
        .replace('{cwd}', () => params.workspaceDir)
    );
  }

  // Issue #541: hand the pre-state evidence back so the caller records it in
  // the SAME checkpoint write as the approved digest.
  if (measuredClaims.length > 0 && params.onMeasured) {
    params.onMeasured({
      planPath,
      capturedAt: new Date().toISOString(),
      stage: STAGE_APPROVAL,
      claims: measuredClaims
    });
  }
}
