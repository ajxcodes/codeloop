/**
 * codeloop - `migrate-issue` command handler and renderer (issue #557)
 *
 * The renderer is pure: it turns a `MigrateIssueResult` into the exact lines
 * the operator reads (the smoke protocol greps these literals). The handler
 * validates `--dest` and `--issues` BEFORE resolving `--source`, so a usage
 * error never needs a repository lookup, and maps every failure to a typed,
 * actionable line with exit code 1.
 *
 * Deliberately NOT re-exported from `src/presentation/cli/index.ts`: that
 * barrel's key set is pinned exactly by
 * `tests/presentation/cli-command-context.test.ts`.
 */

import {
  COMMAND_MIGRATE_ISSUE,
  CodeLoopError,
  EXIT_CODE_FAILURE,
  EXIT_CODE_SUCCESS,
  ValidationError,
  isRepositorySlug,
  parseIssueList
} from '../../../domain';
import { MigrateIssueResult, MigrateIssueOutcome, MigrateIssueUseCase } from '../../../application';
import type { CliCommandContext } from '../context';

/** Pads a labelled renderer line to the pinned column (`title:       value`). */
function field(label: string, value: string): string {
  const spaces = ' '.repeat(12 - label.length);
  return `  ${label}:${spaces}${value}`;
}

/**
 * Renders a migration result.
 *
 * `stdout` is the plan/outcome report; `stderr` carries one `⚠` line per
 * failed or partial outcome, so a piped report stays readable while the
 * failure is still loud.
 */
export function renderMigrateIssueResult(result: MigrateIssueResult): {
  readonly stdout: readonly string[];
  readonly stderr: readonly string[];
} {
  const stdout: string[] = [];
  const stderr: string[] = [];

  if (result.dryRun) {
    stdout.push(
      '[migrate-issue] --dry-run: no issue will be created, commented on, or closed.'
    );
  }
  stdout.push(`Source: ${result.sourceRepo}`);
  stdout.push(`Destination: ${result.destRepo}`);
  const milestone = result.outcomes.find((outcome) => outcome.milestone !== null)?.milestone;
  if (milestone) {
    stdout.push(`Milestone: ${milestone}`);
  }
  stdout.push('');

  for (const outcome of result.outcomes) {
    stdout.push(`==> ${result.sourceRepo}#${outcome.sourceIssue}`);

    if (outcome.status === 'skipped') {
      stdout.push(
        `  already migrated to ${result.destRepo}#${outcome.destIssueNumber} - skipping`
      );
      continue;
    }

    stdout.push(field('title', outcome.title));

    if (result.dryRun) {
      stdout.push(field('marker', outcome.marker));
    }

    stdout.push(
      field('labels', outcome.labels.length > 0 ? outcome.labels.join(', ') : '(none)')
    );
    for (const skippedLabel of outcome.skippedLabels) {
      stdout.push(
        `  skipping label '${skippedLabel}' (not present in ${result.destRepo})`
      );
    }

    if (result.dryRun) {
      renderDryRunDetails(result, outcome, stdout);
    } else {
      renderRealRunDetails(result, outcome, stdout);
    }

    if (outcome.error) {
      stdout.push(`  ! ${outcome.error}`);
    }
    if (outcome.sourceClosed) {
      stdout.push(`  closed source ${result.sourceRepo}#${outcome.sourceIssue}`);
    } else if (outcome.status === 'created' || outcome.status === 'resumed') {
      stdout.push(`  kept source ${result.sourceRepo}#${outcome.sourceIssue}`);
    }

    if (outcome.status === 'failed' || outcome.status === 'partial') {
      stderr.push(
        `⚠ ${result.sourceRepo}#${outcome.sourceIssue}: ${outcome.error ?? 'migration failed'}`
      );
    }
  }

  stdout.push('');
  stdout.push(
    `Done. migrated=${result.migrated} skipped=${result.skipped} failed=${result.failed}${
      result.dryRun ? ' (dry run)' : ''
    }`
  );

  return { stdout, stderr };
}

function renderDryRunDetails(
  result: MigrateIssueResult,
  outcome: MigrateIssueOutcome,
  stdout: string[]
): void {
  stdout.push(field('milestone', outcome.milestone ?? '(none)'));
  stdout.push(field('comments', String(outcome.commentCount)));
  for (const rewrite of result.rewrites) {
    stdout.push(`  rewrite:     ${rewrite.from} -> ${rewrite.to}`);
  }
  const plan = outcome.planDirectory;
  if (plan && plan.action === 'would-rename' && plan.from && plan.to) {
    stdout.push(`  plans:       would rename ${plan.from} -> ${plan.to}`);
  } else if (plan && plan.action === 'would-create' && plan.to) {
    stdout.push(`  plans:       would create ${plan.to}`);
  }
  for (const note of outcome.notes) {
    stdout.push(`  action:      ${note}`);
  }
}

function renderRealRunDetails(
  result: MigrateIssueResult,
  outcome: MigrateIssueOutcome,
  stdout: string[]
): void {
  if (outcome.status === 'created' && outcome.destIssueUrl) {
    stdout.push(`  created:     ${outcome.destIssueUrl}`);
  } else if (outcome.status === 'resumed' && outcome.destIssueNumber !== null) {
    stdout.push(`  resumed:     ${result.destRepo}#${outcome.destIssueNumber}`);
  } else if (outcome.status === 'partial' && outcome.destIssueUrl) {
    stdout.push(`  created:     ${outcome.destIssueUrl}`);
  }
  for (let index = 1; index <= outcome.commentsCopied; index++) {
    stdout.push(`  comment:     copied ${index}/${outcome.commentCount}`);
  }
  for (const note of outcome.notes) {
    stdout.push(`  note:        ${note}`);
  }
}

/**
 * `codeloop migrate-issue` (issue #557).
 *
 * Usage errors are refused BEFORE the source repository is resolved and
 * before any gateway write, so `--dry-run` is not needed to stay safe.
 */
export async function runMigrateIssueCommand(ctx: CliCommandContext): Promise<number> {
  const { options, githubGateway, migrationWorkspace, manageIssueMigrationUseCase } = ctx;

  if (!options.migrationDest) {
    console.error(
      '✗ migrate-issue: --dest <owner/repo> is required. Nothing was changed.'
    );
    return EXIT_CODE_FAILURE;
  }
  if (!isRepositorySlug(options.migrationDest)) {
    console.error(
      `✗ migrate-issue: --dest '${options.migrationDest}' is not a valid <owner/repo> slug. Nothing was changed.`
    );
    return EXIT_CODE_FAILURE;
  }
  if (!options.migrationIssuesRequested || options.migrationIssues.length === 0) {
    console.error(
      '✗ migrate-issue: at least one issue number is required (-i 1,2). Nothing was changed.'
    );
    return EXIT_CODE_FAILURE;
  }

  let issues: readonly number[];
  try {
    issues = parseIssueList(options.migrationIssues);
  } catch (err: unknown) {
    console.error(`✗ ${COMMAND_MIGRATE_ISSUE}: ${describeError(err)}`);
    return EXIT_CODE_FAILURE;
  }

  const sourceRepo = options.migrationSource ?? (await githubGateway.getCurrentRepo());
  if (!sourceRepo) {
    console.error(
      '✗ migrate-issue: --source <owner/repo> is required (the current repository could not be resolved). Nothing was changed.'
    );
    return EXIT_CODE_FAILURE;
  }
  if (!isRepositorySlug(sourceRepo)) {
    console.error(
      `✗ migrate-issue: --source '${sourceRepo}' is not a valid <owner/repo> slug. Nothing was changed.`
    );
    return EXIT_CODE_FAILURE;
  }

  const useCase = new MigrateIssueUseCase({
    githubGateway,
    workspace: migrationWorkspace,
    sourceBookkeeper: manageIssueMigrationUseCase
  });

  try {
    const result = await useCase.execute({
      sourceRepo,
      destRepo: options.migrationDest,
      issues,
      milestone: options.migrationMilestone,
      addLabels: options.migrationAddLabels,
      labelMaps: options.migrationLabelMaps,
      rewriteRefs: options.migrationRefRewrites,
      copyComments: options.migrationCopyComments,
      closeSource: !options.migrationKeepSource,
      dryRun: options.dryRun,
      workspaceDir: ctx.lifecycleWorkspaceDir,
      plansDir: options.migrationPlansDir,
      createPlanDir: options.migrationCreatePlanDir
    });

    const rendered = renderMigrateIssueResult(result);
    for (const line of rendered.stdout) {
      console.log(line);
    }
    for (const line of rendered.stderr) {
      console.error(line);
    }
    return result.failed === 0 ? EXIT_CODE_SUCCESS : EXIT_CODE_FAILURE;
  } catch (err: unknown) {
    console.error(`✗ migrate-issue failed: ${describeError(err)}`);
    return EXIT_CODE_FAILURE;
  }
}

function describeError(err: unknown): string {
  if (err instanceof ValidationError) {
    const reason = err.details?.reason;
    if (typeof reason === 'string') return reason;
  }
  if (err instanceof CodeLoopError) return err.message;
  return err instanceof Error ? err.message : String(err);
}
