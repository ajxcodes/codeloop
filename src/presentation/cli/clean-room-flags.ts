import type { CliOptions } from './types';
import {
  FLAG_CLEAN_ROOM,
  FLAG_CLEAN_ROOM_ALLOW,
  FLAG_CLEAN_ROOM_FORBID
} from '../../domain';

/**
 * Parses one clean-room flag token (issue #614). Returns the next index when
 * the token was consumed, or -1 when it is not a clean-room flag.
 */
export function consumeCleanRoomFlag(
  args: readonly string[],
  index: number,
  arg: string,
  options: CliOptions
): number {
  if (arg === FLAG_CLEAN_ROOM) {
    options.cleanRoom = true;
    return index;
  }
  if (arg === FLAG_CLEAN_ROOM_ALLOW) {
    options.cleanRoomAllowRequested = true;
    if (index + 1 < args.length && !args[index + 1].startsWith('-') && args[index + 1].trim().length > 0) {
      options.cleanRoomAllowedInputs.push(args[index + 1]);
      return index + 1;
    }
    options.cleanRoomValuelessFlags.push(FLAG_CLEAN_ROOM_ALLOW);
    return index;
  }
  if (arg.startsWith(`${FLAG_CLEAN_ROOM_ALLOW}=`)) {
    options.cleanRoomAllowRequested = true;
    const value = arg.slice(FLAG_CLEAN_ROOM_ALLOW.length + 1);
    if (value.trim().length > 0) {
      options.cleanRoomAllowedInputs.push(value);
    } else {
      options.cleanRoomValuelessFlags.push(FLAG_CLEAN_ROOM_ALLOW);
    }
    return index;
  }
  if (arg === FLAG_CLEAN_ROOM_FORBID) {
    options.cleanRoomForbidRequested = true;
    if (index + 1 < args.length && !args[index + 1].startsWith('-') && args[index + 1].trim().length > 0) {
      options.cleanRoomForbiddenPaths.push(args[index + 1]);
      return index + 1;
    }
    options.cleanRoomValuelessFlags.push(FLAG_CLEAN_ROOM_FORBID);
    return index;
  }
  if (arg.startsWith(`${FLAG_CLEAN_ROOM_FORBID}=`)) {
    options.cleanRoomForbidRequested = true;
    const value = arg.slice(FLAG_CLEAN_ROOM_FORBID.length + 1);
    if (value.trim().length > 0) {
      options.cleanRoomForbiddenPaths.push(value);
    } else {
      options.cleanRoomValuelessFlags.push(FLAG_CLEAN_ROOM_FORBID);
    }
    return index;
  }
  return -1;
}
