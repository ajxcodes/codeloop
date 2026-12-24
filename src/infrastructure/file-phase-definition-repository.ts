/**
 * codeloop - FilePhaseDefinitionRepository (issue #593)
 */

import * as fs from 'fs';
import * as path from 'path';
import { PhaseOrchestrationError, PHASE_STOP_CODES } from '../domain';
import type { LoadedPhaseDefinitionFile, PhaseDefinitionRepository } from '../ports';

const REGEX_PHASE_ID = /^[a-z0-9][a-z0-9._-]*$/;

function looksLikePath(argument: string): boolean {
  return (
    argument.endsWith('.json') ||
    argument.includes('/') ||
    argument.includes('\\')
  );
}

export class FilePhaseDefinitionRepository implements PhaseDefinitionRepository {
  public load(input: { readonly argument: string; readonly workspaceDir: string }): LoadedPhaseDefinitionFile {
    const rawArgument = (input.argument ?? '').trim();
    if (rawArgument.length === 0) {
      throw new PhaseOrchestrationError(PHASE_STOP_CODES.DEFINITION_MISSING, 'Phase definition argument is empty.');
    }
    let filePath: string;
    if (looksLikePath(rawArgument)) {
      filePath = path.isAbsolute(rawArgument)
        ? rawArgument
        : path.resolve(input.workspaceDir, rawArgument);
    } else {
      if (!REGEX_PHASE_ID.test(rawArgument)) {
        throw new PhaseOrchestrationError(
          PHASE_STOP_CODES.MALFORMED_DEFINITION,
          `Invalid phase id '${rawArgument}' for definition path construction.`,
          { path: 'id' }
        );
      }
      filePath = path.join(input.workspaceDir, '.codeloop', 'phases', `${rawArgument}.json`);
    }
    if (!fs.existsSync(filePath)) {
      throw new PhaseOrchestrationError(
        PHASE_STOP_CODES.DEFINITION_MISSING,
        `Phase definition not found at ${filePath}.`,
        { path: filePath }
      );
    }
    let content: string;
    try {
      content = fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      throw new PhaseOrchestrationError(
        PHASE_STOP_CODES.DEFINITION_MISSING,
        `Unable to read phase definition at ${filePath}.`,
        { path: filePath },
        err
      );
    }
    let raw: unknown;
    try {
      raw = JSON.parse(content);
    } catch (err) {
      throw new PhaseOrchestrationError(
        PHASE_STOP_CODES.MALFORMED_DEFINITION,
        `Malformed JSON in phase definition at ${filePath}.`,
        { path: filePath },
        err
      );
    }
    const idHint =
      typeof raw === 'object' && raw !== null && typeof (raw as Record<string, unknown>).id === 'string'
        ? ((raw as Record<string, unknown>).id as string)
        : null;
    return { path: filePath, raw, phaseIdHint: idHint };
  }
}
