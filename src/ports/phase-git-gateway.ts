/**
 * codeloop - PhaseGitGateway Port (issue #593)
 *
 * Git/workspace operations used by phase orchestration. Every mutating method
 * honors `dryRun` with zero writes and reports read-only actions.
 */

export type PhaseCollectorAction =
  | 'existing-current'
  | 'checked-out'
  | 'created'
  | 'fast-forwarded'
  | 'would-checkout'
  | 'would-create'
  | 'would-fast-forward';

export interface PhaseTagState {
  readonly localSha: string | null;
  readonly remoteSha: string | null;
}

export interface PhaseGitGateway {
  resolveWorkspaceRoot(workspaceDir?: string): Promise<string>;
  currentBranch(workspaceDir: string): Promise<string | null>;
  listBranches(workspaceDir: string): Promise<readonly string[]>;
  isAncestor(ancestor: string, descendant: string, workspaceDir: string): Promise<boolean>;
  ensureCollectorBranch(input: {
    readonly collectorBranch: string;
    readonly baseBranch: string;
    readonly workspaceDir: string;
    readonly dryRun: boolean;
  }): Promise<{ readonly action: PhaseCollectorAction; readonly branch: string }>;
  fastForwardCollector(input: {
    readonly branch: string;
    readonly workspaceDir: string;
    readonly dryRun: boolean;
  }): Promise<{ readonly ok: boolean; readonly reason?: string }>;
  resolveRef(ref: string, workspaceDir: string): Promise<string | null>;
  showFileAtRef(ref: string, filePath: string, workspaceDir: string): Promise<string | null>;
  resolveTagState(input: {
    readonly tag: string;
    readonly workspaceDir: string;
    readonly remote: boolean;
    readonly dryRun: boolean;
  }): Promise<PhaseTagState>;
  fetchBaseBranch(baseBranch: string, workspaceDir: string): Promise<void>;
}
