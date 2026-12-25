/**
 * codeloop - CI poller lock/launcher port (issue #601).
 *
 * Pure interface: the durable AWAIT_CI background polling job needs an atomic
 * local lock plus a detached worker launcher. Adapters live in infrastructure;
 * the application layer depends only on this port.
 */

export interface CiPollerEnsureInput {
  readonly workspaceDir: string;
  readonly issue: number;
  readonly jobId: string;
  readonly configPath?: string | null;
  readonly nowIso: string;
  readonly leaseTtlMs: number;
}

export interface CiPollerEnsureResult {
  readonly started: boolean;
  readonly alreadyRunning: boolean;
  readonly skippedForTest?: boolean;
  readonly ownerJobId: string | null;
  readonly pid: number | null;
}

export interface CiPollerClaimInput {
  readonly workspaceDir: string;
  readonly issue: number;
  readonly jobId: string;
  readonly nowIso: string;
  readonly leaseTtlMs: number;
}

export interface CiPollerClaimResult {
  readonly claimed: boolean;
  readonly ownerJobId: string | null;
  readonly reclaimed: boolean;
}

export interface CiPollerRenewInput {
  readonly workspaceDir: string;
  readonly issue: number;
  readonly jobId: string;
  readonly nowIso: string;
  readonly leaseTtlMs: number;
}

export interface CiPollerReleaseInput {
  readonly workspaceDir: string;
  readonly issue: number;
  readonly jobId: string;
}

export interface CiPollerInspectInput {
  readonly workspaceDir: string;
  readonly issue: number;
  readonly nowIso: string;
  readonly leaseTtlMs: number;
}

export interface CiPollerInspection {
  readonly active: boolean;
  readonly ownerJobId: string | null;
  readonly pid: number | null;
  readonly heartbeatAt: string | null;
  readonly stale: boolean;
}

export interface CiPollerPort {
  ensurePoller(input: CiPollerEnsureInput): Promise<CiPollerEnsureResult> | CiPollerEnsureResult;
  claimWorker(input: CiPollerClaimInput): Promise<CiPollerClaimResult> | CiPollerClaimResult;
  renewWorker(input: CiPollerRenewInput): Promise<boolean> | boolean;
  releaseWorker(input: CiPollerReleaseInput): Promise<void> | void;
  inspectPoller(input: CiPollerInspectInput): Promise<CiPollerInspection> | CiPollerInspection;
}
