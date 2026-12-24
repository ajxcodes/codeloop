/**
 * codeloop - Explicit phase prompt output writer (issue #593)
 *
 * Only called by `phase prompt --out <path>` in a non-dry run.
 */

import * as path from 'path';
import { writeFileAtomicSync } from './file-event-ledger';

export function writePhasePromptOutput(outPath: string, content: string): string {
  const resolved = path.resolve(outPath);
  writeFileAtomicSync(resolved, content);
  return resolved;
}
