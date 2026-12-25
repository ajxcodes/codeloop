import type { CliOptions } from './types';
import {
  FLAG_ANSWERS_FILE,
  FLAG_ANSWERS_STDIN,
  FLAG_SKIP_INTERVIEW
} from '../../domain';

/**
 * Parses one INTERVIEW flag token (issue #610). Returns the next index when
 * the token was consumed, or -1 when it is not an interview flag.
 */
export function consumeInterviewFlag(
  args: readonly string[],
  index: number,
  arg: string,
  options: CliOptions
): number {
  if (arg === FLAG_SKIP_INTERVIEW) {
    options.skipInterview = true;
    return index;
  }
  if (arg.startsWith(`${FLAG_SKIP_INTERVIEW}=`)) {
    options.skipInterview = arg.split('=')[1] !== 'false';
    return index;
  }
  if (arg === FLAG_ANSWERS_FILE) {
    options.answersFileRequested = true;
    if (index + 1 < args.length && (args[index + 1] === '-' || !args[index + 1].startsWith('-'))) {
      options.answersFile = args[index + 1];
      return index + 1;
    }
    options.answersFile = null;
    return index;
  }
  if (arg.startsWith(`${FLAG_ANSWERS_FILE}=`)) {
    options.answersFileRequested = true;
    options.answersFile = arg.split('=')[1] || null;
    return index;
  }
  if (arg === FLAG_ANSWERS_STDIN) {
    options.answersStdin = true;
    return index;
  }
  if (arg.startsWith(`${FLAG_ANSWERS_STDIN}=`)) {
    options.answersStdin = arg.split('=')[1] !== 'false';
    return index;
  }
  return -1;
}
