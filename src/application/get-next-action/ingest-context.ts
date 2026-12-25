import type { StateMachine } from '../../domain';
import type { GetNextActionRunner } from './types';
import { boundIngestDigestContent } from '../resolve-subagent/prompts/ingest';

export interface IngestDigestContext {
  readonly source: string;
  readonly type: string;
  readonly path: string;
  readonly content: string;
}

/**
 * Reads completed ingest digests from the plan vault for DISCOVERY and PLAN
 * prompt fan-in (issue #609). Unreadable/missing digests are skipped; raw CLI
 * output is never stored here — only the distilled digest files are read.
 */
export function resolveIngestDigests(
  runner: GetNextActionRunner,
  sm: StateMachine
): IngestDigestContext[] {
  const digests: IngestDigestContext[] = [];
  for (const record of sm.ingestSources) {
    if (record.status !== 'COMPLETED') continue;
    if (!record.digestPath) continue;
    if (!runner.planGenerator) continue;
    try {
      const content = runner.planGenerator.readPlanDocument(record.digestPath);
      digests.push({
        source: record.name,
        type: record.type,
        path: record.digestPath,
        content: boundIngestDigestContent(content)
      });
    } catch {
      // Missing/unreadable digest is skipped without failing the directive.
    }
  }
  return digests;
}
