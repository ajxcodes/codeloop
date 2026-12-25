/**
 * codeloop - FilePhaseCheckpointRepository (issue #593)
 *
 * Keyed by workspace path hash and phase id under `.agyloop/phases/`.
 * Atomic writes; corrupt state fails closed; reset is scoped to this phase.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { PhaseCheckpoint, PhaseOrchestrationError, PHASE_STOP_CODES } from '../domain';
import type { PhaseCheckpointRepository } from '../ports';
import { writeFileAtomicSync } from './file-event-ledger';
import { assertSmokeTestIsolation } from './state-isolation-guard';

const REGEX_PHASE_ID = /^[a-z0-9][a-z0-9._-]*$/;

function realpathOfNearestExisting(target: string): string {
  const resolved = path.resolve(target);
  let current = resolved;
  const remainder: string[] = [];
  while (true) {
    try {
      const real = fs.realpathSync(current);
      return remainder.length === 0 ? real : path.join(real, ...[...remainder].reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      remainder.push(path.basename(current));
      current = parent;
    }
  }
}

export class FilePhaseCheckpointRepository implements PhaseCheckpointRepository {
  private readonly workspaceRoot: string;
  private readonly workspaceKey: string;

  constructor(options: { readonly workspaceDir?: string } = {}) {
    const workspace = options.workspaceDir || process.cwd();
    this.workspaceRoot = realpathOfNearestExisting(workspace);
    this.workspaceKey = crypto
      .createHash('sha256')
      .update(this.workspaceRoot)
      .digest('hex')
      .slice(0, 12);
  }

  private validatePhaseId(phaseId: string): void {
    if (typeof phaseId !== 'string' || !REGEX_PHASE_ID.test(phaseId)) {
      throw new PhaseOrchestrationError(
        PHASE_STOP_CODES.INVALID_STATE,
        `Invalid phase id '${String(phaseId)}' for a phase checkpoint path.`,
        { path: 'phaseId' }
      );
    }
  }

  public getCheckpointPath(phaseId: string): string {
    this.validatePhaseId(phaseId);
    return path.join(
      this.workspaceRoot,
      '.agyloop',
      'phases',
      `${this.workspaceKey}-${phaseId}.json`
    );
  }

  private corrupt(filePath: string, phaseId: string, reason: string): PhaseOrchestrationError {
    return new PhaseOrchestrationError(
      PHASE_STOP_CODES.CORRUPT_STATE,
      `Corrupt phase checkpoint at ${filePath}: ${reason}. Recover with 'codeloop phase reset ${phaseId}'.`,
      { path: filePath, phaseId }
    );
  }

  public load(phaseId: string): PhaseCheckpoint | null {
    const filePath = this.getCheckpointPath(phaseId);
    if (!fs.existsSync(filePath)) return null;
    let content: string;
    try {
      content = fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      throw this.corrupt(filePath, phaseId, err instanceof Error ? err.message : String(err));
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch (err) {
      throw this.corrupt(filePath, phaseId, err instanceof Error ? err.message : 'invalid JSON');
    }
    try {
      const checkpoint = PhaseCheckpoint.parse(parsed);
      if (checkpoint.phaseId !== phaseId) {
        throw this.corrupt(filePath, phaseId, `checkpoint phaseId '${checkpoint.phaseId}' does not match '${phaseId}'`);
      }
      return checkpoint;
    } catch (err) {
      if (err instanceof PhaseOrchestrationError && err.reason === PHASE_STOP_CODES.CORRUPT_STATE) {
        throw this.corrupt(filePath, phaseId, err.message);
      }
      throw this.corrupt(filePath, phaseId, err instanceof Error ? err.message : String(err));
    }
  }

  public save(checkpoint: PhaseCheckpoint): void {
    const filePath = this.getCheckpointPath(checkpoint.phaseId);
    let valid: PhaseCheckpoint;
    try {
      valid = PhaseCheckpoint.parse(checkpoint.toJSON());
    } catch (err) {
      throw this.corrupt(filePath, checkpoint.phaseId, err instanceof Error ? err.message : String(err));
    }
    assertSmokeTestIsolation({ operation: 'write', stateFilePath: filePath });
    writeFileAtomicSync(filePath, JSON.stringify(valid.toJSON(), null, 2) + '\n');
  }

  public reset(phaseId: string): boolean {
    const filePath = this.getCheckpointPath(phaseId);
    assertSmokeTestIsolation({ operation: 'delete', stateFilePath: filePath });
    if (!fs.existsSync(filePath)) return false;
    fs.unlinkSync(filePath);
    return true;
  }
}
