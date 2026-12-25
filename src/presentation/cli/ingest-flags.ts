import type { CliOptions } from './types';
import {
  FLAG_NO_INGEST,
  FLAG_INGEST_SOURCE,
  FLAG_INGEST_STATUS,
  FLAG_DIGEST_FILE
} from '../../domain';

/**
 * Parses one INGEST flag token (issue #609). Returns the next index when the
 * token was consumed, or -1 when it is not an ingest flag.
 */
export function consumeIngestFlag(
  args: readonly string[],
  index: number,
  arg: string,
  options: CliOptions
): number {
  if (arg === FLAG_NO_INGEST) {
    options.noIngest = true;
    return index;
  }
  if (arg === FLAG_INGEST_SOURCE) {
    options.ingestSourceRequested = true;
    if (index + 1 < args.length && !args[index + 1].startsWith('-')) {
      options.ingestSource = args[index + 1];
      return index + 1;
    }
    options.ingestSource = null;
    return index;
  }
  if (arg.startsWith(`${FLAG_INGEST_SOURCE}=`)) {
    options.ingestSourceRequested = true;
    options.ingestSource = arg.split('=')[1] || null;
    return index;
  }
  if (arg === FLAG_INGEST_STATUS) {
    options.ingestStatusRequested = true;
    if (index + 1 < args.length && !args[index + 1].startsWith('-')) {
      options.ingestStatus = args[index + 1];
      return index + 1;
    }
    options.ingestStatus = null;
    return index;
  }
  if (arg.startsWith(`${FLAG_INGEST_STATUS}=`)) {
    options.ingestStatusRequested = true;
    options.ingestStatus = arg.split('=')[1] || null;
    return index;
  }
  if (arg === FLAG_DIGEST_FILE) {
    options.digestFileRequested = true;
    if (index + 1 < args.length && (args[index + 1] === '-' || !args[index + 1].startsWith('-'))) {
      options.digestFile = args[index + 1];
      return index + 1;
    }
    options.digestFile = null;
    return index;
  }
  if (arg.startsWith(`${FLAG_DIGEST_FILE}=`)) {
    options.digestFileRequested = true;
    options.digestFile = arg.split('=')[1] || null;
    return index;
  }
  return -1;
}
