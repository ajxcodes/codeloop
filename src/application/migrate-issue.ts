/**
 * codeloop - MigrateIssueUseCase (issue #557)
 *
 * The reusable primitive behind `codeloop migrate-issue`: it reproduces the
 * observable behaviour of the legacy cross-repo Bash script (multiple source
 * issues, a destination-validated milestone, label mapping/filtering,
 * literal reference rewrites, attributed comment copy, a marker header, a
 * source close with back-link, idempotent re-runs, dry run and plan-directory
 * relocation) without a parallel tool.
 *
 * Strict Hexagonal Architecture: imports only domain, ports and the sibling
 * `manage-issue-migration` bookkeeper. No `fs`, no `path`, no infrastructure.
 *
 * Resumability contract:
 * - the `Migrated from <source>#<n>` marker is the idempotency key;
 * - a copied comment is identified by its index marker, never by content;
 * - `partial` is a first-class outcome: a created issue is never lost and a
 *   re-run performs only the steps that are still missing.
 */

import type {
  GitHubGateway,
  GitHubIssueData,
  IssueMigrationWorkspacePort,
  RelocatePlanDirectoryResult
} from '../ports';
import {
  IssueMigrationError,
  GIT_HTTPS_URL_PREFIX,
  buildMigratedIssueBody,
  formatMigrationBackLink,
  formatMigrationMarker,
  formatMigratedComment,
  hasCommentMigrationMarker,
  isRepositorySlug,
  parseLabelMapping,
  parseRefRewrite,
  selectMigrationLabels,
  type MigrationMapping
} from '../domain';
import type { ManageIssueMigrationUseCase } from './manage-issue-migration';

export interface MigrateIssueParams {
  readonly sourceRepo: string;
  readonly destRepo: string;
  readonly issues: readonly number[];
  readonly milestone?: string | null;
  readonly addLabels?: readonly string[];
  /** Raw `FROM=TO` specs carried by `--map-label`. */
  readonly labelMaps?: readonly string[];
  /** Raw `OLD=NEW` specs carried by `--rewrite-ref`. */
  readonly rewriteRefs?: readonly string[];
  readonly copyComments?: boolean;
  readonly closeSource?: boolean;
  readonly dryRun?: boolean;
  readonly workspaceDir?: string;
  readonly plansDir?: string | null;
  readonly createPlanDir?: boolean;
}

export type MigrateIssueStatus =
  | 'planned'
  | 'created'
  | 'resumed'
  | 'skipped'
  | 'partial'
  | 'failed';

export type MigrateIssueFailedStep = 'create' | 'comments' | 'close-source';

export interface MigrateIssueOutcome {
  readonly sourceRepo: string;
  readonly sourceIssue: number;
  readonly title: string;
  readonly marker: string;
  readonly destIssueNumber: number | null;
  readonly destIssueUrl: string | null;
  readonly labels: readonly string[];
  readonly skippedLabels: readonly string[];
  readonly milestone: string | null;
  readonly commentCount: number;
  readonly commentsCopied: number;
  readonly sourceClosed: boolean;
  readonly status: MigrateIssueStatus;
  readonly failedStep: MigrateIssueFailedStep | null;
  readonly planDirectory: RelocatePlanDirectoryResult | null;
  readonly notes: readonly string[];
  readonly error: string | null;
}

export interface MigrateIssueResult {
  readonly dryRun: boolean;
  readonly sourceRepo: string;
  readonly destRepo: string;
  readonly outcomes: readonly MigrateIssueOutcome[];
  readonly migrated: number;
  readonly skipped: number;
  readonly failed: number;
  /**
   * The resolved `--rewrite-ref` mappings, so the renderer can print the dry
   * run's rewrite plan without re-parsing the raw specs.
   */
  readonly rewrites: readonly MigrationMapping[];
}

/** The gateway capabilities a migration cannot run without. */
const REQUIRED_CAPABILITIES = [
  'createIssue',
  'findIssueByBodyMarker',
  'listLabels',
  'listMilestones',
  'listIssueComments',
  'fetchIssueStrict'
] as const;

type SourceBookkeeper = Pick<ManageIssueMigrationUseCase, 'closeMigratedIssue'>;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

interface OutcomeBase {
  readonly sourceRepo: string;
  readonly sourceIssue: number;
  readonly title: string;
  readonly marker: string;
  readonly milestone: string | null;
}

export class MigrateIssueUseCase {
  private readonly githubGateway: GitHubGateway;
  private readonly workspace: IssueMigrationWorkspacePort;
  private readonly sourceBookkeeper: SourceBookkeeper;

  constructor(deps: {
    readonly githubGateway: GitHubGateway;
    readonly workspace: IssueMigrationWorkspacePort;
    readonly sourceBookkeeper: SourceBookkeeper;
  }) {
    this.githubGateway = deps.githubGateway;
    this.workspace = deps.workspace;
    this.sourceBookkeeper = deps.sourceBookkeeper;
  }

  public async execute(params: MigrateIssueParams): Promise<MigrateIssueResult> {
    const dryRun = params.dryRun === true;
    const copyComments = params.copyComments !== false;
    const closeSource = params.closeSource !== false;
    const cwd = params.workspaceDir;

    // 1. Pure parameter validation — before any gateway call.
    if (!isRepositorySlug(params.sourceRepo)) {
      throw new IssueMigrationError(
        `source repository '${params.sourceRepo}' is not a valid <owner/name> slug`
      );
    }
    if (!isRepositorySlug(params.destRepo)) {
      throw new IssueMigrationError(
        `destination repository '${params.destRepo}' is not a valid <owner/name> slug`
      );
    }
    if (!params.issues || params.issues.length === 0) {
      throw new IssueMigrationError('at least one issue number is required (-i 1,2)');
    }

    const labelMaps: readonly MigrationMapping[] = (params.labelMaps ?? []).map(
      parseLabelMapping
    );
    const rewriteRefs: readonly MigrationMapping[] = (params.rewriteRefs ?? []).map(
      parseRefRewrite
    );
    const addLabels = params.addLabels ?? [];
    const milestone = params.milestone ?? null;

    // 2. Capability checks — a missing method must never degrade to a no-op.
    for (const capability of REQUIRED_CAPABILITIES) {
      if (typeof this.githubGateway[capability] !== 'function') {
        throw new IssueMigrationError(
          `the GitHub gateway cannot perform '${capability}': the migration would be a silent no-op`
        );
      }
    }

    // 3. Destination preflight — before the first create.
    let destLabels: readonly string[];
    let destMilestones: readonly string[];
    try {
      destLabels = await this.githubGateway.listLabels!({ repo: params.destRepo, cwd });
      destMilestones = await this.githubGateway.listMilestones!({
        repo: params.destRepo,
        cwd
      });
    } catch (err: unknown) {
      throw new IssueMigrationError(
        `destination repository '${params.destRepo}' is not accessible`,
        { repo: params.destRepo },
        err
      );
    }
    if (milestone !== null && !destMilestones.includes(milestone)) {
      throw new IssueMigrationError(
        `milestone '${milestone}' does not exist in ${params.destRepo}`
      );
    }

    // 4. Per issue.
    const outcomes: MigrateIssueOutcome[] = [];
    for (const sourceIssue of params.issues) {
      outcomes.push(
        await this.migrateOne({
          sourceIssue,
          sourceRepo: params.sourceRepo,
          destRepo: params.destRepo,
          destLabels,
          milestone,
          addLabels,
          labelMaps,
          rewriteRefs,
          copyComments,
          closeSource,
          dryRun,
          cwd,
          workspaceDir: params.workspaceDir ?? process.cwd(),
          plansDir: params.plansDir ?? null,
          createPlanDir: params.createPlanDir === true
        })
      );
    }

    const migrated = outcomes.filter(
      (outcome) => outcome.status === 'created' || outcome.status === 'resumed'
    ).length;
    const skipped = outcomes.filter((outcome) => outcome.status === 'skipped').length;
    const failed = outcomes.filter(
      (outcome) => outcome.status === 'failed' || outcome.status === 'partial'
    ).length;

    return {
      dryRun,
      sourceRepo: params.sourceRepo,
      destRepo: params.destRepo,
      outcomes,
      migrated,
      skipped,
      failed,
      rewrites: rewriteRefs
    };
  }

  private async migrateOne(ctx: {
    readonly sourceIssue: number;
    readonly sourceRepo: string;
    readonly destRepo: string;
    readonly destLabels: readonly string[];
    readonly milestone: string | null;
    readonly addLabels: readonly string[];
    readonly labelMaps: readonly MigrationMapping[];
    readonly rewriteRefs: readonly MigrationMapping[];
    readonly copyComments: boolean;
    readonly closeSource: boolean;
    readonly dryRun: boolean;
    readonly cwd: string | undefined;
    readonly workspaceDir: string;
    readonly plansDir: string | null;
    readonly createPlanDir: boolean;
  }): Promise<MigrateIssueOutcome> {
    const { sourceIssue, sourceRepo, destRepo, cwd } = ctx;
    const marker = formatMigrationMarker(sourceRepo, sourceIssue);

    let source: GitHubIssueData;
    try {
      source = await this.githubGateway.fetchIssueStrict!(sourceIssue, {
        repo: sourceRepo,
        cwd
      });
    } catch (err: unknown) {
      return this.outcome(
        { sourceRepo, sourceIssue, title: '', marker, milestone: ctx.milestone },
        {
          status: 'failed',
          error: `cannot read ${sourceRepo}#${sourceIssue}: ${errorMessage(err)}`
        }
      );
    }

    const base: OutcomeBase = {
      sourceRepo,
      sourceIssue,
      title: source.title,
      marker,
      milestone: ctx.milestone
    };
    const selection = selectMigrationLabels({
      sourceLabels: source.labels,
      addLabels: ctx.addLabels,
      destLabels: ctx.destLabels,
      labelMaps: ctx.labelMaps
    });

    const sourceComments = ctx.copyComments ? source.comments : [];

    let existingNumber: number | null;
    try {
      existingNumber = await this.githubGateway.findIssueByBodyMarker!(marker, {
        repo: destRepo,
        cwd
      });
    } catch (err: unknown) {
      return this.outcome(base, {
        status: 'failed',
        error: `cannot read the destination repository ${destRepo}: ${errorMessage(err)}`
      });
    }

    const destIssueUrl =
      existingNumber === null
        ? null
        : `${GIT_HTTPS_URL_PREFIX}${destRepo}/issues/${existingNumber}`;

    const existingComments =
      existingNumber === null
        ? []
        : await this.githubGateway.listIssueComments!(existingNumber, {
            repo: destRepo,
            cwd
          });

    // The source's OWN back-link is not a source comment to copy: on a re-run
    // it is present in the source comments (we posted it), and copying it would
    // make every completed migration look unfinished. Its literal is the
    // cross-run identity (plan invariant: "the back-link is identified by its
    // literal").
    const backLinkPrefix = formatMigrationBackLink(
      `${GIT_HTTPS_URL_PREFIX}${destRepo}/issues/`
    );
    const copyableComments = sourceComments
      .map((comment, index) => ({ comment, index }))
      .filter(({ comment }) => !(comment.body || '').trimStart().startsWith(backLinkPrefix));

    const missingCommentIndices = copyableComments
      .filter(
        ({ index }) =>
          !existingComments.some((comment) =>
            hasCommentMigrationMarker(comment.body, sourceRepo, sourceIssue, index)
          )
      )
      .map(({ index }) => index);

    const sourceWasClosed = source.state === 'CLOSED';
    const fullyMigrated =
      existingNumber !== null &&
      missingCommentIndices.length === 0 &&
      (sourceWasClosed || !ctx.closeSource);

    if (fullyMigrated) {
      return this.outcome(base, {
        status: 'skipped',
        destIssueNumber: existingNumber,
        destIssueUrl,
        labels: selection.applied,
        skippedLabels: selection.skipped,
        commentCount: copyableComments.length,
        commentsCopied: 0,
        sourceClosed: sourceWasClosed,
        notes: []
      });
    }

    if (ctx.dryRun) {
      const planDirectory = await this.relocatePlanDirectory(ctx, base.title, existingNumber ?? 0);
      return this.outcome(base, {
        status: 'planned',
        destIssueNumber: existingNumber,
        destIssueUrl,
        labels: selection.applied,
        skippedLabels: selection.skipped,
        commentCount: copyableComments.length,
        commentsCopied: 0,
        sourceClosed: false,
        planDirectory,
        notes: [
          ctx.closeSource
            ? 'would create a new issue and close the source'
            : 'would create a new issue and keep the source open'
        ]
      });
    }

    // Create (or resume from) the destination issue.
    let destIssueNumber: number;
    let createdUrl: string;
    let status: MigrateIssueStatus;
    let commentsCopied = 0;
    const notes: string[] = [];

    if (existingNumber === null) {
      try {
        const created = await this.githubGateway.createIssue!({
          repo: destRepo,
          cwd,
          title: source.title,
          body: buildMigratedIssueBody(marker, source.body, ctx.rewriteRefs),
          labels: selection.applied,
          milestone: ctx.milestone
        });
        destIssueNumber = created.number;
        createdUrl = created.url;
        status = 'created';
      } catch (err: unknown) {
        return this.outcome(base, {
          status: 'failed',
          failedStep: 'create',
          labels: selection.applied,
          skippedLabels: selection.skipped,
          commentCount: copyableComments.length,
          commentsCopied: 0,
          sourceClosed: false,
          error: `could not create the destination issue in ${destRepo}: ${errorMessage(err)}`
        });
      }
    } else {
      destIssueNumber = existingNumber;
      createdUrl = destIssueUrl as string;
      status = 'resumed';
    }

    // Copy only the comments that are not already there.
    let commentsError: string | null = null;
    for (const index of missingCommentIndices) {
      try {
        await this.githubGateway.commentOnIssue!(
          destIssueNumber,
          formatMigratedComment(sourceComments[index], sourceRepo, sourceIssue, index),
          { repo: destRepo, cwd }
        );
        commentsCopied += 1;
      } catch (err: unknown) {
        commentsError = `copied ${commentsCopied}/${copyableComments.length} comments, next failed: ${errorMessage(err)}`;
        break;
      }
    }

    if (commentsError !== null) {
      return this.outcome(base, {
        status: 'partial',
        failedStep: 'comments',
        destIssueNumber,
        destIssueUrl: createdUrl,
        labels: selection.applied,
        skippedLabels: selection.skipped,
        commentCount: copyableComments.length,
        commentsCopied,
        sourceClosed: false,
        notes,
        error: `the destination issue was created but comments failed (${commentsError}); the source was left open — re-run to resume`
      });
    }

    // Close the source with a back-link, unless asked to keep it.
    let sourceClosed = false;
    if (ctx.closeSource) {
      try {
        const closure = await this.sourceBookkeeper.closeMigratedIssue({
          repo: sourceRepo,
          issueNumber: sourceIssue,
          destUrl: createdUrl,
          existingComments: source.comments,
          sourceState: source.state,
          cwd
        });
        sourceClosed = closure.closed;
        if (!closure.commented) {
          notes.push('back-link already present on the source');
        }
      } catch (err: unknown) {
        return this.outcome(base, {
          status: 'partial',
          failedStep: 'close-source',
          destIssueNumber,
          destIssueUrl: createdUrl,
          labels: selection.applied,
          skippedLabels: selection.skipped,
          commentCount: copyableComments.length,
          commentsCopied,
          sourceClosed: false,
          notes,
          error: `the destination issue was created but closing the source failed: ${errorMessage(err)}`
        });
      }
    }

    const planDirectory = await this.relocatePlanDirectory(ctx, base.title, destIssueNumber);
    if (planDirectory === null) {
      // A plan-directory failure is a warning, never a partial migration.
      notes.push('the plan directory was not relocated (see the warning above)');
    }

    return this.outcome(base, {
      status,
      destIssueNumber,
      destIssueUrl: createdUrl,
      labels: selection.applied,
      skippedLabels: selection.skipped,
      commentCount: copyableComments.length,
      commentsCopied,
      sourceClosed,
      planDirectory,
      notes
    });
  }

  private async relocatePlanDirectory(
    ctx: {
      readonly sourceIssue: number;
      readonly workspaceDir: string;
      readonly plansDir: string | null;
      readonly createPlanDir: boolean;
      readonly dryRun: boolean;
    },
    title: string,
    destIssue: number
  ): Promise<RelocatePlanDirectoryResult | null> {
    try {
      return await this.workspace.relocatePlanDirectory({
        workspaceDir: ctx.workspaceDir,
        sourceIssue: ctx.sourceIssue,
        destIssue,
        title,
        plansDir: ctx.plansDir,
        createIfMissing: ctx.createPlanDir,
        dryRun: ctx.dryRun
      });
    } catch {
      return null;
    }
  }

  private outcome(
    base: OutcomeBase,
    draft: Partial<MigrateIssueOutcome>
  ): MigrateIssueOutcome {
    return {
      sourceRepo: base.sourceRepo,
      sourceIssue: base.sourceIssue,
      title: base.title,
      marker: base.marker,
      destIssueNumber: draft.destIssueNumber ?? null,
      destIssueUrl: draft.destIssueUrl ?? null,
      labels: draft.labels ?? [],
      skippedLabels: draft.skippedLabels ?? [],
      milestone: base.milestone,
      commentCount: draft.commentCount ?? 0,
      commentsCopied: draft.commentsCopied ?? 0,
      sourceClosed: draft.sourceClosed ?? false,
      status: draft.status ?? 'failed',
      failedStep: draft.failedStep ?? null,
      planDirectory: draft.planDirectory ?? null,
      notes: draft.notes ?? [],
      error: draft.error ?? null
    };
  }
}
