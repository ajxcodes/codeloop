/**
 * codeloop - Workspace Scope Resolution (Infrastructure Layer)
 *
 * Resolves whether an invocation is legacy single-repo or package-scoped, and
 * where its state root, plans namespace, worktree namespace and package config
 * live. This is the ONLY module that probes git for scope resolution.
 */

import * as child_process from 'child_process';
import * as path from 'path';
import {
  ConfigRepository,
  ConfigLoadOptions,
  CodeLoopConfig,
  WorkspacePackageConfig,
  VerificationConfig
} from '../ports';
import {
  ModelTierName,
  SubagentRoleName,
  ResolvedRunnerRoute,
  validateWorkspaceConfigIdentity,
  selectWorkspacePackageIdentity
} from '../domain';

export interface ResolvedWorkspaceScope {
  readonly mode: 'single' | 'package';
  readonly repoRoot: string;
  readonly mainRoot: string;
  readonly workspaceDir: string;
  readonly stateRoot: string;
  readonly packageName: string | null;
  readonly packagePath: string | null;
  readonly plansPackage: string | null;
  readonly worktreesDir: string;
  readonly package: WorkspacePackageConfig | null;
}

function probeGit(args: readonly string[], cwd: string): string | null {
  try {
    const out = child_process.execFileSync('git', [...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    });
    return typeof out === 'string' ? out : null;
  } catch {
    return null;
  }
}

function gitTopLevelOr(cwd: string): string {
  const out = probeGit(['rev-parse', '--show-toplevel'], cwd);
  if (out && out.trim() && path.isAbsolute(out.trim())) {
    return path.resolve(out.trim());
  }
  return path.resolve(cwd);
}

function resolveMainRoot(cwd: string, fallback: string): string {
  const out = probeGit(['rev-parse', '--path-format=absolute', '--git-common-dir'], cwd);
  if (!out) return fallback;
  const lines = out.trim().split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (lines.length !== 1) return fallback;
  const commonDir = lines[0].trim();
  if (!path.isAbsolute(commonDir)) return fallback;
  return path.dirname(path.resolve(commonDir));
}

function toPosixRelative(from: string, to: string): string | null {
  const relative = path.relative(from, to);
  if (!relative) return null;
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return null;
  }
  return relative.split(path.sep).join('/');
}

function extractWorktreePackage(relativePath: string | null): string | null {
  if (!relativePath) return null;
  const match = relativePath.match(/^\.worktrees\/([^/]+)\//);
  return match && match[1] ? match[1] : null;
}

/**
 * Resolves the active workspace scope for one CLI/API invocation.
 */
export function resolveWorkspaceScope(input: {
  readonly cwd: string;
  readonly workspaceDir?: string | null;
  readonly config: CodeLoopConfig;
}): ResolvedWorkspaceScope {
  const invocationDir = path.resolve(input.workspaceDir || input.cwd);
  const workspace = input.config.workspace;

  if (!workspace || !Array.isArray(workspace.packages) || workspace.packages.length === 0) {
    const repoRoot = gitTopLevelOr(input.cwd);
    const stateRoot = input.workspaceDir
      ? path.resolve(input.workspaceDir)
      : gitTopLevelOr(input.cwd);
    return {
      mode: 'single',
      repoRoot,
      mainRoot: repoRoot,
      workspaceDir: path.resolve(input.workspaceDir || input.cwd),
      stateRoot,
      packageName: null,
      packagePath: null,
      plansPackage: null,
      worktreesDir: '.worktrees',
      package: null
    };
  }

  const repoRoot = gitTopLevelOr(invocationDir);
  const mainRoot = resolveMainRoot(invocationDir, repoRoot);

  const relativeInvocation = toPosixRelative(repoRoot, invocationDir);
  const relMainToRepo = toPosixRelative(mainRoot, repoRoot);
  const relMainToInvocation = toPosixRelative(mainRoot, invocationDir);
  const worktreePackage =
    extractWorktreePackage(relMainToRepo) ?? extractWorktreePackage(relMainToInvocation);

  const identity = validateWorkspaceConfigIdentity(workspace);
  const selectedIdentity = selectWorkspacePackageIdentity(identity, {
    relativeDir: relativeInvocation,
    worktreePackage
  });
  const rawPackage =
    workspace.packages.find((pkg) => String(pkg.name ?? '').trim() === selectedIdentity.name) ?? null;
  const pkg: WorkspacePackageConfig = {
    name: selectedIdentity.name,
    path: selectedIdentity.path,
    ...(selectedIdentity.collectorBranch ? { collectorBranch: selectedIdentity.collectorBranch } : {}),
    ...(rawPackage?.verification !== undefined ? { verification: rawPackage.verification } : {})
  };

  return {
    mode: 'package',
    repoRoot,
    mainRoot,
    workspaceDir: repoRoot,
    stateRoot: path.join(mainRoot, ...pkg.path.split('/')),
    packageName: pkg.name,
    packagePath: pkg.path,
    plansPackage: pkg.name,
    worktreesDir: path.posix.join('.worktrees', pkg.name),
    package: pkg
  };
}

/**
 * Overlays a package's verification config onto the effective config without
 * mutating the input. When package gates exist they supersede the legacy
 * root-level gate command overrides.
 */
export function applyWorkspacePackageToConfig(
  config: CodeLoopConfig,
  pkg: WorkspacePackageConfig | null
): CodeLoopConfig {
  if (!pkg || !pkg.verification) return config;

  const verification: VerificationConfig = {
    ...(config.verification ?? {}),
    ...pkg.verification
  };
  const copy: Record<string, unknown> = { ...(config as unknown as Record<string, unknown>), verification };
  const packageGates = pkg.verification.gates;
  if (Array.isArray(packageGates) && packageGates.length > 0) {
    if (config.options) {
      const options: Record<string, unknown> = {
        ...(config.options as unknown as Record<string, unknown>)
      };
      delete options.gateCommands;
      copy.options = options;
    }
    delete copy.quality_gates;
    delete copy.qualityGates;
  }
  return copy as unknown as CodeLoopConfig;
}

export class WorkspaceScopedConfigRepository implements ConfigRepository {
  private readonly inner: ConfigRepository;
  private readonly workspacePackage: WorkspacePackageConfig | null;

  constructor(options: { inner: ConfigRepository; workspacePackage: WorkspacePackageConfig | null }) {
    this.inner = options.inner;
    this.workspacePackage = options.workspacePackage;
  }

  public loadConfig(options?: ConfigLoadOptions): CodeLoopConfig {
    return applyWorkspacePackageToConfig(this.inner.loadConfig(options), this.workspacePackage);
  }

  public resolveModel(
    role: SubagentRoleName | string,
    config: CodeLoopConfig
  ): {
    configured: string;
    tier: ModelTierName;
    apiModel: string;
  } {
    return this.inner.resolveModel(role, config);
  }

  public mapModelToTier(inputModel: string): ModelTierName {
    return this.inner.mapModelToTier(inputModel);
  }

  public resolveRunnerRoute(
    role: string,
    config: CodeLoopConfig
  ): ResolvedRunnerRoute | null {
    return this.inner.resolveRunnerRoute ? this.inner.resolveRunnerRoute(role, config) : null;
  }

  public getActiveWorkspacePackage(): WorkspacePackageConfig | null {
    return this.workspacePackage;
  }
}
