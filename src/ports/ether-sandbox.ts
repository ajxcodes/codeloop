/**
 * codeloop - EtherSandboxPort (#608)
 *
 * Inversion of control contract for the thin Ether CLI integration.
 * Depends only on domain types; zero I/O.
 */

import type {
  EtherBinaryResolution,
  EtherProjectInspection
} from '../domain';
import type { CodeLoopConfig } from './config-repository';

export interface EtherResolveBinaryOptions {
  readonly config?: CodeLoopConfig;
  readonly minVersion?: string;
  readonly workspaceDir?: string;
}

export interface EtherInspectProjectOptions {
  readonly workspaceDir: string;
  readonly config?: CodeLoopConfig;
}

export interface EtherDoctorOptions extends EtherResolveBinaryOptions {
  readonly workspaceDir?: string;
}

export interface EtherCommandOptions extends EtherResolveBinaryOptions {
  readonly workspaceDir: string;
  readonly worktreeId?: string;
  readonly sandboxId?: string;
  readonly timeoutMs?: number;
}

export interface EtherPruneOptions extends EtherResolveBinaryOptions {
  readonly workspaceDir: string;
  readonly worktreeId?: string;
  readonly all?: boolean;
  readonly sandbox?: string;
  readonly timeoutMs?: number;
}

/**
 * Normalised result of one Ether CLI command. The full Ether JSON is never
 * retained; only the envelope fields the consumer needs are carried.
 */
export interface EtherSandboxCommandResult {
  readonly ok: boolean;
  readonly command: string | null;
  readonly sandboxId: string | null;
  readonly data: Record<string, unknown>;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly exitCode: number;
  readonly timedOut: boolean;
}

export interface EtherSandboxPort {
  resolveBinary(options?: EtherResolveBinaryOptions): Promise<EtherBinaryResolution>;

  inspectProject(options: EtherInspectProjectOptions): Promise<EtherProjectInspection>;

  doctor(options?: EtherDoctorOptions): Promise<EtherSandboxCommandResult>;

  up(options: EtherCommandOptions): Promise<EtherSandboxCommandResult>;

  down(options: EtherCommandOptions): Promise<EtherSandboxCommandResult>;

  status(options: EtherCommandOptions): Promise<EtherSandboxCommandResult>;

  prune(options: EtherPruneOptions): Promise<EtherSandboxCommandResult>;
}
