/**
 * codeloop - FakeIssueMigrationWorkspace (issue #557)
 *
 * The canonical double for `IssueMigrationWorkspacePort`: it records every
 * call and returns a configurable result (default: `none`), so application
 * suites never touch the filesystem.
 */

import type {
  IssueMigrationWorkspacePort,
  RelocatePlanDirectoryParams,
  RelocatePlanDirectoryResult
} from '../../../src/ports';

interface FakeIssueMigrationWorkspaceOptions {
  /** The result every call returns. Default `{ action: 'none' }`. */
  result?: RelocatePlanDirectoryResult;
  /** Throw instead of returning (the warning-path fixture). */
  error?: Error;
}

class FakeIssueMigrationWorkspace implements IssueMigrationWorkspacePort {
  public readonly calls: RelocatePlanDirectoryParams[] = [];
  public result: RelocatePlanDirectoryResult;
  public error: Error | undefined;

  constructor(options: FakeIssueMigrationWorkspaceOptions = {}) {
    this.result = options.result ?? { action: 'none', from: null, to: null };
    this.error = options.error;
  }

  public relocatePlanDirectory(
    params: RelocatePlanDirectoryParams
  ): RelocatePlanDirectoryResult {
    this.calls.push(params);
    if (this.error) throw this.error;
    return this.result;
  }
}

function createFakeIssueMigrationWorkspace(
  options?: FakeIssueMigrationWorkspaceOptions
): FakeIssueMigrationWorkspace {
  return new FakeIssueMigrationWorkspace(options ?? {});
}

module.exports = { FakeIssueMigrationWorkspace, createFakeIssueMigrationWorkspace };
