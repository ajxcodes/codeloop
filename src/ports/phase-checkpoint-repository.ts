/**
 * codeloop - PhaseCheckpointRepository Port (issue #593)
 */

import type { PhaseCheckpoint } from '../domain';

export interface PhaseCheckpointRepository {
  load(phaseId: string): Promise<PhaseCheckpoint | null> | PhaseCheckpoint | null;
  save(checkpoint: PhaseCheckpoint): Promise<void> | void;
  reset(phaseId: string): Promise<boolean> | boolean;
  getCheckpointPath(phaseId: string): string;
}
