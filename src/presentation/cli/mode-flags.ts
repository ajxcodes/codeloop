import type { CliOptions } from './types';
import { FLAG_MODE } from '../../domain';

/**
 * Parses one `--mode <value>` / `--mode=<value>` token (issue #612). Returns
 * the next index when consumed, or -1 when the token is not a mode flag.
 */
export function consumeModeFlag(
  args: readonly string[],
  index: number,
  arg: string,
  options: CliOptions
): number {
  if (arg === FLAG_MODE) {
    options.modeRequested = true;
    if (index + 1 < args.length && !args[index + 1].startsWith('-')) {
      options.mode = args[index + 1];
      return index + 1;
    }
    options.mode = null;
    return index;
  }
  if (arg.startsWith(`${FLAG_MODE}=`)) {
    options.modeRequested = true;
    options.mode = arg.slice(FLAG_MODE.length + 1) || null;
    return index;
  }
  return -1;
}
