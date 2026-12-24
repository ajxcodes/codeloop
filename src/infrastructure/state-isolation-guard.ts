/**
 * codeloop - Smoke-isolation guard shared by state repositories (issue #593)
 *
 * Extracted from FileStateRepository with unchanged behavior: target-keyed,
 * positively recognises the tool's own smoke sandbox, refuses real state,
 * and stays fail-closed.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as child_process from 'child_process';
import * as os from 'os';
import {
  StateStorageError,
  DEFAULT_STATE_DIR,
  DEFAULT_STATE_FILE,
  MSG_STATE_MUTATION_FORBIDDEN_SMOKE_TEST,
  MSG_STATE_MUTATION_FORBIDDEN_ROOT_STATE,
  SMOKE_SANDBOX_HOME_SEGMENTS,
  SMOKE_SANDBOX_DIR_PREFIX,
  SMOKE_ISOLATION_ARTIFACTS_DIR,
  SMOKE_ISOLATION_ARTIFACTS_PREFIX,
  ENV_NODE_ENV,
  ENV_NODE_VALUE_TEST,
  ENV_NODE_TEST_CONTEXT,
  ENV_AGYLOOP_SMOKE,
  ENV_FLAG_ENABLED
} from '../domain';

export interface SmokeIsolationGuardInput {
  readonly operation: 'write' | 'delete';
  readonly stateFilePath: string;
  readonly ledgerTargets?: readonly string[];
  readonly additionalTargets?: readonly string[];
}

const mainWorktreeRootCache = new Map<string, string>();

function realpathOfNearestExisting(target: string): string {
  const resolved = path.resolve(target);
  let current = resolved;
  const remainder: string[] = [];
  while (true) {
    try {
      const real = fs.realpathSync(current);
      return remainder.length === 0
        ? real
        : path.join(real, ...[...remainder].reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      remainder.push(path.basename(current));
      current = parent;
    }
  }
}

function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return (
    relative.length > 0 &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function isSmokeSandboxPath(target: string, sandboxRoot: string): boolean {
  if (!isInside(sandboxRoot, target)) return false;
  const relative = path.relative(sandboxRoot, target);
  const firstSegment = relative.split(path.sep)[0];
  return firstSegment.startsWith(SMOKE_SANDBOX_DIR_PREFIX);
}

function resolveSmokeSandboxRoot(): string {
  return path.join(os.homedir(), ...SMOKE_SANDBOX_HOME_SEGMENTS);
}

function discoverLocalRoot(cwd: string): string {
  try {
    const stdout = child_process.execSync('git rev-parse --show-toplevel', {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    });
    if (stdout && stdout.trim()) return path.resolve(stdout.trim());
  } catch {
    // Fall through to cwd.
  }
  return path.resolve(cwd);
}

function discoverMainWorktreeRoot(): string {
  const key = path.resolve(__dirname);
  const cached = mainWorktreeRootCache.get(key);
  if (cached !== undefined) return cached;
  try {
    const stdout = child_process.execSync('git rev-parse --path-format=absolute --git-common-dir', {
      cwd: key,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    });
    const trimmed = stdout ? stdout.trim() : '';
    const lines = trimmed ? trimmed.split('\n') : [];
    if (lines.length === 1 && path.isAbsolute(lines[0])) {
      const mainRoot = path.dirname(lines[0]);
      mainWorktreeRootCache.set(key, mainRoot);
      return mainRoot;
    }
  } catch {
    // Fall through.
  }
  return key;
}

function isProvenIsolatedFromRealState(target: string): boolean {
  const tmpRoot = realpathOfNearestExisting(os.tmpdir());
  const resolved = realpathOfNearestExisting(target);
  if (!(resolved === tmpRoot || resolved.startsWith(tmpRoot + path.sep))) {
    return false;
  }
  const localRoot = path.resolve(discoverLocalRoot(__dirname));
  const mainRoot = discoverMainWorktreeRoot();
  for (const root of new Set([localRoot, mainRoot])) {
    if (resolved === root || resolved === path.resolve(root, DEFAULT_STATE_DIR, DEFAULT_STATE_FILE)) {
      return false;
    }
  }
  return true;
}

export function assertSmokeTestIsolation(input: SmokeIsolationGuardInput): void {
  const operation = input.operation;
  const testMode = process.env.NODE_ENV === 'test' || Boolean(process.env.NODE_TEST_CONTEXT);
  const sandboxRoot = realpathOfNearestExisting(resolveSmokeSandboxRoot());
  const legacySandboxRoot = realpathOfNearestExisting(path.join(os.homedir(), '.cache', 'agyloop'));
  const normalise = (target: string): string => realpathOfNearestExisting(target);

  const cwd = normalise(process.cwd());
  const targets = [
    input.stateFilePath,
    ...(input.ledgerTargets ?? []),
    ...(input.additionalTargets ?? [])
  ].map(normalise);

  const inSandbox = (target: string): boolean =>
    isSmokeSandboxPath(target, sandboxRoot) || isSmokeSandboxPath(target, legacySandboxRoot);

  // 1. ESCAPE
  if (inSandbox(cwd) && targets.some((target) => !inSandbox(target))) {
    throw new StateStorageError(
      input.stateFilePath,
      operation,
      MSG_STATE_MUTATION_FORBIDDEN_SMOKE_TEST
    );
  }
  // 2. SANDBOX
  if (targets.length > 0 && targets.every(inSandbox)) {
    return;
  }
  // 3. GATE SMOKE
  const gateSmoke = process.env[ENV_AGYLOOP_SMOKE] === ENV_FLAG_ENABLED;
  if (gateSmoke && !testMode && targets.some((target) => !inSandbox(target))) {
    throw new StateStorageError(
      input.stateFilePath,
      operation,
      MSG_STATE_MUTATION_FORBIDDEN_SMOKE_TEST
    );
  }
  // 4. RESERVED
  const tmpRoot = normalise(os.tmpdir());
  const inTmp = (target: string): boolean =>
    target === tmpRoot || target.startsWith(tmpRoot + path.sep);
  const isReserved = (target: string): boolean =>
    inTmp(target) ||
    target.includes(
      `${path.sep}${SMOKE_ISOLATION_ARTIFACTS_DIR}${path.sep}${SMOKE_ISOLATION_ARTIFACTS_PREFIX}`
    );
  if (!testMode && [cwd, ...targets].some(isReserved)) {
    throw new StateStorageError(
      input.stateFilePath,
      operation,
      MSG_STATE_MUTATION_FORBIDDEN_SMOKE_TEST
    );
  }
  // 5. TEST ROOT
  if (testMode) {
    const unproven = targets.find((target) => !isProvenIsolatedFromRealState(target));
    if (unproven !== undefined) {
      throw new StateStorageError(
        unproven,
        operation,
        MSG_STATE_MUTATION_FORBIDDEN_ROOT_STATE
      );
    }
  }
}

export function clearSmokeIsolationGuardCache(): void {
  mainWorktreeRootCache.clear();
}

export { ENV_NODE_ENV, ENV_NODE_VALUE_TEST, ENV_NODE_TEST_CONTEXT };
