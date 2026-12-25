/**
 * codeloop - CliEtherSandboxGateway (Infrastructure Adapter)
 *
 * Thin consumer of the Ether CLI JSON contract (#608):
 * - resolves `ether` via config override -> ETHER_BIN -> managed path -> PATH;
 * - runs every command through argv arrays (never a shell string);
 * - parses the single-line JSON envelope and never logs `data.env`.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  ETHER_BINARY_NAME,
  ETHER_ENV_BIN,
  ETHER_ERROR_EMPTY_OUTPUT,
  ETHER_ERROR_INVALID_ENVELOPE,
  ETHER_ERROR_TIMEOUT,
  ETHER_ERROR_UNAVAILABLE,
  ETHER_ERROR_UNSUPPORTED_VERSION,
  ETHER_MIN_VERSION,
  EtherBinaryResolution,
  EtherEnvelopeParseError,
  EtherProjectInspection,
  isEtherCloudSignalFilename,
  isEtherVersionSupported,
  parseEtherEnvelope,
  parseEtherVersionOutput,
  etherManifestFilename,
  etherUnavailableWarning
} from '../domain';
import type { EtherResolutionSource } from '../domain';
import {
  CommandExecutorPort,
  EtherCommandOptions,
  EtherDoctorOptions,
  EtherInspectProjectOptions,
  EtherPruneOptions,
  EtherResolveBinaryOptions,
  EtherSandboxCommandResult,
  EtherSandboxPort
} from '../ports';
import { ProcessCommandExecutor } from './process-command-executor';

export interface EtherManagedPathOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly targetBaseDir?: string;
}

/**
 * The managed Ether install path:
 *   Linux:   $XDG_DATA_HOME/codeloop/ether/bin/ether or ~/.local/share/...
 *   macOS:   ~/Library/Application Support/codeloop/ether/bin/ether
 *   Windows: %LOCALAPPDATA%/codeloop/ether/bin/ether.exe
 */
export function resolveEtherManagedBinaryPath(options: EtherManagedPathOptions = {}): string {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const home = options.homeDir ?? os.homedir();
  const binaryName = platform === 'win32' ? `${ETHER_BINARY_NAME}.exe` : ETHER_BINARY_NAME;
  if (options.targetBaseDir && options.targetBaseDir.trim().length > 0) {
    return path.join(options.targetBaseDir, 'bin', binaryName);
  }

  let appDir: string;
  if (platform === 'win32') {
    const base =
      env.LOCALAPPDATA && env.LOCALAPPDATA.trim().length > 0
        ? env.LOCALAPPDATA
        : path.join(home, 'AppData', 'Local');
    appDir = path.join(base, 'codeloop', 'ether');
  } else if (platform === 'darwin') {
    appDir = path.join(home, 'Library', 'Application Support', 'codeloop', 'ether');
  } else {
    const base =
      env.XDG_DATA_HOME && env.XDG_DATA_HOME.trim().length > 0
        ? env.XDG_DATA_HOME
        : path.join(home, '.local', 'share');
    appDir = path.join(base, 'codeloop', 'ether');
  }
  return path.join(appDir, 'bin', binaryName);
}

export interface CliEtherSandboxGatewayOptions {
  readonly commandExecutor?: CommandExecutorPort;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly managedBinaryPath?: string;
}

function isFile(filePath: string | null): boolean {
  if (!filePath) return false;
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function findInPath(
  binaryName: string,
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform
): string | null {
  const searchPath = env.PATH || '';
  const dirs = searchPath.split(path.delimiter).filter(Boolean);
  const extensions = platform === 'win32' ? ['.cmd', '.bat', '.exe', ''] : [''];
  for (const dir of dirs) {
    for (const ext of extensions) {
      const candidate = path.join(dir, `${binaryName}${ext}`);
      if (isFile(candidate)) return candidate;
    }
  }
  return null;
}

export class CliEtherSandboxGateway implements EtherSandboxPort {
  private readonly commandExecutor: CommandExecutorPort;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly platform: NodeJS.Platform;
  private readonly homeDir: string;
  private readonly managedBinaryPath: string;

  constructor(options: CliEtherSandboxGatewayOptions = {}) {
    this.commandExecutor = options.commandExecutor ?? new ProcessCommandExecutor();
    this.env = options.env ?? process.env;
    this.platform = options.platform ?? process.platform;
    this.homeDir = options.homeDir ?? os.homedir();
    this.managedBinaryPath =
      options.managedBinaryPath ??
      resolveEtherManagedBinaryPath({
        env: this.env,
        platform: this.platform,
        homeDir: this.homeDir
      });
  }

  public async resolveBinary(
    options: EtherResolveBinaryOptions = {}
  ): Promise<EtherBinaryResolution> {
    const minVersion =
      options.minVersion?.trim() ||
      options.config?.sandbox?.ether?.minVersion?.trim() ||
      ETHER_MIN_VERSION;

    const configOverride = options.config?.sandbox?.ether?.etherBinary?.trim() || '';
    const envOverride = (this.env[ETHER_ENV_BIN] || '').trim();

    let source: EtherResolutionSource;
    let candidate: string | null;
    let terminalMissing = false;

    if (configOverride.length > 0) {
      source = 'config';
      candidate = configOverride;
      terminalMissing = true;
    } else if (envOverride.length > 0) {
      source = 'env';
      candidate = envOverride;
      terminalMissing = true;
    } else if (isFile(this.managedBinaryPath)) {
      source = 'managed';
      candidate = this.managedBinaryPath;
    } else {
      source = 'path';
      candidate = findInPath(ETHER_BINARY_NAME, this.env, this.platform);
    }

    if (!candidate || !isFile(candidate)) {
      return {
        available: false,
        path: terminalMissing ? candidate : null,
        source,
        version: null,
        supported: false,
        minVersion,
        warning: etherUnavailableWarning(source, terminalMissing ? candidate : null)
      };
    }

    let version: string | null;
    try {
      const result = await this.commandExecutor.execute(candidate, {
        args: ['--version'],
        cwd: options.workspaceDir,
        timeoutMs: 5000
      });
      version = parseEtherVersionOutput(
        (result.stdout || result.stderr || '').trim()
      );
    } catch {
      version = null;
    }

    const supported = isEtherVersionSupported(version, minVersion);
    let warning: string | null = null;
    if (!version) {
      warning =
        `Could not determine Ether version from '${candidate}'. ` +
        `Ether >= ${minVersion} is required; reinstall or set \`sandbox.ether.etherBinary\` / ${ETHER_ENV_BIN}.`;
    } else if (!supported) {
      warning =
        `Ether ${version} is older than the required >= ${minVersion}. ` +
        `Update with \`codeloop ether update\` or point \`sandbox.ether.etherBinary\` / ${ETHER_ENV_BIN} at a supported binary.`;
    }

    return {
      available: true,
      path: candidate,
      source,
      version,
      supported,
      minVersion,
      warning
    };
  }

  public async inspectProject(
    options: EtherInspectProjectOptions
  ): Promise<EtherProjectInspection> {
    const workspaceDir = options.workspaceDir;
    const manifestPath = path.join(workspaceDir, etherManifestFilename());
    let manifestFound: boolean;
    try {
      manifestFound = fs.existsSync(manifestPath) && fs.statSync(manifestPath).isFile();
    } catch {
      manifestFound = false;
    }

    const signals: string[] = [];
    try {
      const entries = fs.readdirSync(workspaceDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        if (isEtherCloudSignalFilename(entry.name)) {
          signals.push(entry.name);
        }
      }
    } catch {
      // Unreadable workspace: no signals.
    }
    signals.sort();
    return { manifestFound, signals: Object.freeze(signals) };
  }

  public async doctor(
    options: EtherDoctorOptions = {}
  ): Promise<EtherSandboxCommandResult> {
    const resolution = await this.resolveBinary(options);
    return await this.runEnvelopeCommand(
      resolution,
      options.workspaceDir || process.cwd(),
      ['--json', 'doctor'],
      10000
    );
  }

  public async up(options: EtherCommandOptions): Promise<EtherSandboxCommandResult> {
    const resolution = await this.resolveBinary(options);
    return await this.runEnvelopeCommand(
      resolution,
      options.workspaceDir,
      ['--json', ...worktreeArgs(options.worktreeId), 'up'],
      options.timeoutMs ?? 60000
    );
  }

  public async down(options: EtherCommandOptions): Promise<EtherSandboxCommandResult> {
    const resolution = await this.resolveBinary(options);
    return await this.runEnvelopeCommand(
      resolution,
      options.workspaceDir,
      ['--json', ...worktreeArgs(options.worktreeId), 'down'],
      options.timeoutMs ?? 60000
    );
  }

  public async status(options: EtherCommandOptions): Promise<EtherSandboxCommandResult> {
    const resolution = await this.resolveBinary(options);
    return await this.runEnvelopeCommand(
      resolution,
      options.workspaceDir,
      ['--json', ...worktreeArgs(options.worktreeId), 'status'],
      options.timeoutMs ?? 10000
    );
  }

  public async prune(options: EtherPruneOptions): Promise<EtherSandboxCommandResult> {
    const resolution = await this.resolveBinary(options);
    const scopeArgs = options.sandbox
      ? ['--sandbox', options.sandbox]
      : ['--all'];
    return await this.runEnvelopeCommand(
      resolution,
      options.workspaceDir,
      ['--json', ...worktreeArgs(options.worktreeId), 'prune', ...scopeArgs],
      options.timeoutMs ?? 60000
    );
  }

  private async runEnvelopeCommand(
    resolution: EtherBinaryResolution,
    workspaceDir: string,
    args: string[],
    timeoutMs: number
  ): Promise<EtherSandboxCommandResult> {
    if (!resolution.available || !resolution.path) {
      return {
        ok: false,
        command: null,
        sandboxId: null,
        data: {},
        errorCode: ETHER_ERROR_UNAVAILABLE,
        errorMessage: resolution.warning || etherUnavailableWarning(resolution.source, null),
        exitCode: 127,
        timedOut: false
      };
    }
    if (!resolution.supported) {
      return {
        ok: false,
        command: null,
        sandboxId: null,
        data: {},
        errorCode: ETHER_ERROR_UNSUPPORTED_VERSION,
        errorMessage: resolution.warning || `Ether >= ${resolution.minVersion} is required.`,
        exitCode: 127,
        timedOut: false
      };
    }

    let result;
    try {
      result = await this.commandExecutor.execute(resolution.path, {
        args,
        cwd: workspaceDir,
        timeoutMs
      });
    } catch (err: unknown) {
      return {
        ok: false,
        command: null,
        sandboxId: null,
        data: {},
        errorCode: ETHER_ERROR_UNAVAILABLE,
        errorMessage: `Failed to execute Ether: ${err instanceof Error ? err.message : String(err)}`,
        exitCode: 1,
        timedOut: false
      };
    }

    if (result.timedOut) {
      return {
        ok: false,
        command: null,
        sandboxId: null,
        data: {},
        errorCode: ETHER_ERROR_TIMEOUT,
        errorMessage: `Ether command timed out after ${timeoutMs}ms.`,
        exitCode: result.exitCode,
        timedOut: true
      };
    }

    try {
      const envelope = parseEtherEnvelope(result.stdout);
      return {
        ok: envelope.ok,
        command: envelope.command,
        sandboxId: envelope.sandbox_id,
        data: envelope.data,
        errorCode: envelope.error?.code ?? null,
        errorMessage: envelope.error?.message ?? null,
        exitCode: result.exitCode,
        timedOut: false
      };
    } catch (err: unknown) {
      const code =
        err instanceof EtherEnvelopeParseError
          ? err.code
          : result.stdout.trim().length === 0
            ? ETHER_ERROR_EMPTY_OUTPUT
            : ETHER_ERROR_INVALID_ENVELOPE;
      return {
        ok: false,
        command: null,
        sandboxId: null,
        data: {},
        errorCode: code,
        errorMessage: err instanceof Error ? err.message : String(err),
        exitCode: result.exitCode,
        timedOut: false
      };
    }
  }
}

function worktreeArgs(worktreeId: string | undefined): string[] {
  const trimmed = (worktreeId || '').trim();
  return trimmed.length > 0 ? ['--worktree', trimmed] : [];
}
