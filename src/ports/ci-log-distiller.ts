/**
 * codeloop - CiLogDistillerPort Interface (issue #578)
 *
 * Distils a bounded, already-redacted failed CI log into a compact digest for
 * TRIAGE evidence. Implemented in infrastructure with an argv-only model call.
 */

import { ModelTierName } from '../domain';
import { VcsFailedCheck } from './vcs-platform-gateway';

export interface CiLogDistillationRequest {
  readonly role: string;
  readonly model: string;
  readonly tier: ModelTierName;
  readonly check: VcsFailedCheck;
  readonly log: string;
  readonly maxDigestBytes: number;
  readonly cwd?: string;
}

export interface CiLogDistillationResult {
  readonly ok: boolean;
  readonly digest?: string;
  readonly error?: string;
}

export interface CiLogDistillerPort {
  distil(
    request: CiLogDistillationRequest
  ): Promise<CiLogDistillationResult> | CiLogDistillationResult;
}
