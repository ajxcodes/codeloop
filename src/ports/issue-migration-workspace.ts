/**
 * codeloop - IssueMigrationWorkspacePort (issue #557)
 *
 * The filesystem side of a cross-repo migration, behind a port so the
 * application layer stays I/O-free: `migrate-issue` renames (or, only on
 * request, creates) the migrated issue's plan directory under
 * `artifacts/plans/`.
 */

export type PlanDirectoryAction =
  | 'renamed'
  | 'created'
  | 'none'
  | 'would-rename'
  | 'would-create';

export interface RelocatePlanDirectoryParams {
  readonly workspaceDir: string;
  readonly sourceIssue: number;
  readonly destIssue: number;
  readonly title: string;
  readonly plansDir?: string | null;
  readonly createIfMissing?: boolean;
  readonly dryRun?: boolean;
}

export interface RelocatePlanDirectoryResult {
  readonly action: PlanDirectoryAction;
  readonly from: string | null;
  readonly to: string | null;
}

export interface IssueMigrationWorkspacePort {
  relocatePlanDirectory(
    params: RelocatePlanDirectoryParams
  ): Promise<RelocatePlanDirectoryResult> | RelocatePlanDirectoryResult;
}
