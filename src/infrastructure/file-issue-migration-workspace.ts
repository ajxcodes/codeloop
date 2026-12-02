/**
 * codeloop - FileIssueMigrationWorkspace (issue #557)
 *
 * The ONLY filesystem adapter for cross-repo issue migration: it renames an
 * existing `<sourceIssue>-<slug>` plan directory to
 * `<destIssue>-<planSlugBounded(title)>` and, only on explicit request,
 * creates the target when none exists.
 *
 * Deliberate invariants:
 * - an absent plans root is `none` — the migration never creates the tree;
 * - an existing target is never merged into or overwritten (`none`);
 * - a dry run performs no write (`would-rename` / `would-create`).
 */

import * as fs from 'fs';
import * as path from 'path';
import { DEFAULT_PLANS_DIR, IssueMigrationError, migrationPlanSlug } from '../domain';
import type {
  IssueMigrationWorkspacePort,
  RelocatePlanDirectoryParams,
  RelocatePlanDirectoryResult
} from '../ports';

export class FileIssueMigrationWorkspace implements IssueMigrationWorkspacePort {
  public relocatePlanDirectory(
    params: RelocatePlanDirectoryParams
  ): RelocatePlanDirectoryResult {
    try {
      return this.relocate(params);
    } catch (err: unknown) {
      if (err instanceof IssueMigrationError) throw err;
      throw new IssueMigrationError(
        `cannot relocate the plan directory for ${params.sourceIssue} -> ${params.destIssue}`,
        { workspaceDir: params.workspaceDir, plansDir: params.plansDir ?? null },
        err
      );
    }
  }

  private relocate(params: RelocatePlanDirectoryParams): RelocatePlanDirectoryResult {
    const plansDir = params.plansDir ?? path.join(params.workspaceDir, DEFAULT_PLANS_DIR);
    if (!fs.existsSync(plansDir) || !fs.statSync(plansDir).isDirectory()) {
      return { action: 'none', from: null, to: null };
    }

    const prefix = `${params.sourceIssue}-`;
    const sourceName = fs
      .readdirSync(plansDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith(prefix))
      .map((entry) => entry.name)
      .sort()[0];

    const targetName = `${params.destIssue}-${migrationPlanSlug(params.title)}`;
    const sourcePath = sourceName ? path.join(plansDir, sourceName) : null;
    const targetPath = path.join(plansDir, targetName);

    if (fs.existsSync(targetPath)) {
      // Never merge into or overwrite an existing target.
      return { action: 'none', from: sourcePath, to: targetPath };
    }

    if (sourcePath) {
      if (params.dryRun) {
        return { action: 'would-rename', from: sourcePath, to: targetPath };
      }
      fs.renameSync(sourcePath, targetPath);
      return { action: 'renamed', from: sourcePath, to: targetPath };
    }

    if (params.createIfMissing) {
      if (params.dryRun) {
        return { action: 'would-create', from: null, to: targetPath };
      }
      fs.mkdirSync(targetPath, { recursive: false });
      return { action: 'created', from: null, to: targetPath };
    }

    return { action: 'none', from: null, to: null };
  }
}
