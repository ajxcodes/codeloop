/**
 * codeloop - Workspace Config Identity Value Object (Domain Layer)
 *
 * Pure package identity model for opt-in workspace-scoped orchestration.
 * No I/O, no `path`, no external dependencies.
 */

import { ValidationError } from '../errors';

export const WORKSPACE_PACKAGE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export interface WorkspacePackageIdentity {
  readonly name: string;
  readonly path: string;
  readonly collectorBranch?: string;
}

export interface WorkspaceConfigIdentity {
  readonly defaultPackage: string;
  readonly packages: readonly WorkspacePackageIdentity[];
}

const RESERVED_PACKAGE_PATH_SEGMENTS = new Set([
  '.git',
  '.agyloop',
  '.worktrees',
  'node_modules',
  'artifacts'
]);

/**
 * Normalizes a repo-relative POSIX package path, or returns null when invalid.
 *
 * Rejects absolute/drive paths, traversal, empty/dot segments and reserved
 * repository-internal segments.
 */
export function normalizeWorkspacePackagePath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let normalized = raw.trim().replace(/\\/g, '/');
  while (normalized.startsWith('./')) {
    normalized = normalized.slice(2);
  }
  normalized = normalized.replace(/\/+$/, '');
  if (!normalized || normalized === '.') return null;
  if (normalized.startsWith('/')) return null;
  if (/^[A-Za-z]:/.test(normalized)) return null;

  const segments = normalized.split('/');
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') return null;
    if (RESERVED_PACKAGE_PATH_SEGMENTS.has(segment)) return null;
  }
  return segments.join('/');
}

function isValidPackageName(name: unknown): name is string {
  return typeof name === 'string' && WORKSPACE_PACKAGE_NAME_PATTERN.test(name);
}

function validateCollectorBranch(raw: unknown, field: string, value: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') {
    throw new ValidationError(field, value, 'collectorBranch must be a string.');
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new ValidationError(field, value, 'collectorBranch must be a non-empty string when provided.');
  }
  const hasControlChar = Array.from(trimmed).some((char) => {
    const code = char.charCodeAt(0);
    return code < 0x20 || code === 0x7f;
  });
  if (
    /\s/.test(trimmed) ||
    hasControlChar ||
    trimmed.startsWith('-') ||
    trimmed.startsWith('/') ||
    trimmed.endsWith('/') ||
    trimmed.endsWith('.') ||
    trimmed.includes('..') ||
    trimmed.includes('//') ||
    trimmed.includes('@{') ||
    /[~^:?*[\\]/.test(trimmed) ||
    trimmed.endsWith('.lock')
  ) {
    throw new ValidationError(field, value, `collectorBranch '${trimmed}' is not a safe git branch ref.`);
  }
  return trimmed;
}

/**
 * Validates and normalizes an untrusted `workspace` config section.
 * Fail-closed: any malformed structure raises ValidationError('workspace', ...).
 */
export function validateWorkspaceConfigIdentity(raw: unknown): WorkspaceConfigIdentity {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ValidationError('workspace', raw, 'Workspace config must be a plain object.');
  }
  const record = raw as Record<string, unknown>;

  if (typeof record.defaultPackage !== 'string' || !record.defaultPackage.trim()) {
    throw new ValidationError('workspace.defaultPackage', record.defaultPackage, 'defaultPackage is required.');
  }
  const defaultPackage = record.defaultPackage.trim();
  if (!isValidPackageName(defaultPackage)) {
    throw new ValidationError(
      'workspace.defaultPackage',
      record.defaultPackage,
      `defaultPackage must match ${WORKSPACE_PACKAGE_NAME_PATTERN}`
    );
  }

  if (!Array.isArray(record.packages) || record.packages.length === 0) {
    throw new ValidationError('workspace.packages', record.packages, 'packages must be a non-empty array.');
  }

  const packages: WorkspacePackageIdentity[] = [];
  const seenNames = new Set<string>();
  const seenPaths = new Set<string>();

  for (let index = 0; index < record.packages.length; index += 1) {
    const rawPkg = record.packages[index];
    const prefix = `workspace.packages[${index}]`;
    if (!rawPkg || typeof rawPkg !== 'object' || Array.isArray(rawPkg)) {
      throw new ValidationError(prefix, rawPkg, 'Each workspace package must be a plain object.');
    }
    const pkg = rawPkg as Record<string, unknown>;

    if (typeof pkg.name !== 'string' || !isValidPackageName(pkg.name.trim())) {
      throw new ValidationError(
        `${prefix}.name`,
        pkg.name,
        `Package name must match ${WORKSPACE_PACKAGE_NAME_PATTERN}`
      );
    }
    const name = pkg.name.trim();
    if (seenNames.has(name)) {
      throw new ValidationError(`${prefix}.name`, pkg.name, `Duplicate workspace package name '${name}'.`);
    }
    seenNames.add(name);

    const normalizedPath = normalizeWorkspacePackagePath(pkg.path);
    if (normalizedPath === null) {
      throw new ValidationError(
        `${prefix}.path`,
        pkg.path,
        'Package path must be a normalized repo-relative POSIX path with no traversal or reserved segments.'
      );
    }
    if (seenPaths.has(normalizedPath)) {
      throw new ValidationError(`${prefix}.path`, pkg.path, `Duplicate workspace package path '${normalizedPath}'.`);
    }
    seenPaths.add(normalizedPath);

    const collectorBranch = validateCollectorBranch(
      pkg.collectorBranch,
      `${prefix}.collectorBranch`,
      pkg.collectorBranch
    );

    packages.push({
      name,
      path: normalizedPath,
      ...(collectorBranch ? { collectorBranch } : {})
    });
  }

  if (!packages.some((pkg) => pkg.name === defaultPackage)) {
    throw new ValidationError(
      'workspace.defaultPackage',
      record.defaultPackage,
      `defaultPackage '${defaultPackage}' must name a declared workspace package.`
    );
  }

  return { defaultPackage, packages };
}

/** Boundary-aware equal-or-descendant comparison of two repo-relative paths. */
export function matchesWorkspacePackagePath(relativeDir: string, packagePath: string): boolean {
  if (typeof relativeDir !== 'string' || typeof packagePath !== 'string') return false;
  const normalizeForMatch = (value: string): string => {
    let normalized = value.trim().replace(/\\/g, '/');
    while (normalized.startsWith('./')) normalized = normalized.slice(2);
    return normalized.replace(/\/+$/, '');
  };
  const relative = normalizeForMatch(relativeDir);
  const pkg = normalizeForMatch(packagePath);
  if (!relative || !pkg) return false;
  return relative === pkg || relative.startsWith(`${pkg}/`);
}

/**
 * Selects the active package by precedence:
 * 1. longest matching declared package path for the invocation directory
 * 2. the package segment of a linked worktree path (when declared)
 * 3. workspace.defaultPackage
 */
export function selectWorkspacePackageIdentity(
  identity: WorkspaceConfigIdentity,
  input: { readonly relativeDir?: string | null; readonly worktreePackage?: string | null }
): WorkspacePackageIdentity {
  const relativeDir = input.relativeDir ?? null;
  if (relativeDir) {
    const matches = identity.packages
      .filter((pkg) => matchesWorkspacePackagePath(relativeDir, pkg.path))
      .sort((a, b) => b.path.length - a.path.length);
    if (matches.length > 0) {
      return matches[0];
    }
  }

  const worktreePackage = input.worktreePackage?.trim();
  if (worktreePackage) {
    const byWorktree = identity.packages.find((pkg) => pkg.name === worktreePackage);
    if (byWorktree) {
      return byWorktree;
    }
  }

  if (relativeDir && relativeDir.trim()) {
    throw new ValidationError(
      'workspace',
      relativeDir,
      `No workspace package matches invocation path '${relativeDir}'.`
    );
  }

  const byDefault = identity.packages.find((pkg) => pkg.name === identity.defaultPackage);
  if (byDefault) {
    return byDefault;
  }

  throw new ValidationError(
    'workspace',
    identity.defaultPackage,
    `No workspace package matched the invocation path, worktree package or defaultPackage '${identity.defaultPackage}'.`
  );
}
