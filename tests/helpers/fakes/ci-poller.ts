/**
 * codeloop - canonical CiPollerPort double (issue #601).
 */

import type {
  CiPollerClaimInput,
  CiPollerClaimResult,
  CiPollerEnsureInput,
  CiPollerEnsureResult,
  CiPollerInspectInput,
  CiPollerInspection,
  CiPollerPort,
  CiPollerReleaseInput,
  CiPollerRenewInput
} from '../../../src/ports';

class FakeCiPoller implements CiPollerPort {
  public calls: {
    ensurePoller: CiPollerEnsureInput[];
    claimWorker: CiPollerClaimInput[];
    renewWorker: CiPollerRenewInput[];
    releaseWorker: CiPollerReleaseInput[];
    inspectPoller: CiPollerInspectInput[];
  } = {
    ensurePoller: [],
    claimWorker: [],
    renewWorker: [],
    releaseWorker: [],
    inspectPoller: []
  };

  /** Queued overrides; when empty the canonical defaults apply. */
  public ensureResults: CiPollerEnsureResult[] = [];
  public claimResults: CiPollerClaimResult[] = [];
  public renewResults: boolean[] = [];
  public inspectResults: CiPollerInspection[] = [];

  public ensurePoller(input: CiPollerEnsureInput): CiPollerEnsureResult {
    this.calls.ensurePoller.push(input);
    const next = this.ensureResults.shift();
    if (next) return next;
    return {
      started: true,
      alreadyRunning: false,
      ownerJobId: input.jobId,
      pid: 4242
    };
  }

  public claimWorker(input: CiPollerClaimInput): CiPollerClaimResult {
    this.calls.claimWorker.push(input);
    const next = this.claimResults.shift();
    if (next) return next;
    return { claimed: true, ownerJobId: input.jobId, reclaimed: false };
  }

  public renewWorker(input: CiPollerRenewInput): boolean {
    this.calls.renewWorker.push(input);
    const next = this.renewResults.shift();
    return next === undefined ? true : next;
  }

  public releaseWorker(input: CiPollerReleaseInput): void {
    this.calls.releaseWorker.push(input);
  }

  public inspectPoller(input: CiPollerInspectInput): CiPollerInspection {
    this.calls.inspectPoller.push(input);
    const next = this.inspectResults.shift();
    if (next) return next;
    return {
      active: false,
      ownerJobId: null,
      pid: null,
      heartbeatAt: null,
      stale: false
    };
  }
}

function createFakeCiPoller(): FakeCiPoller {
  return new FakeCiPoller();
}

module.exports = { FakeCiPoller, createFakeCiPoller };
