/**
 * codeloop - Ether fake adapters (issue #608)
 *
 * In-memory fakes for EtherSandboxPort and EtherInstallerPort. Tests use
 * deliberately unusual fixture values to prove CodeLoop consumes ports, values
 * and bindings only from the Ether JSON contract.
 */

import type {
  EtherBinaryResolution,
  EtherProjectInspection
} from '../../../src/domain';
import type {
  EtherCommandOptions,
  EtherDoctorOptions,
  EtherInspectProjectOptions,
  EtherPruneOptions,
  EtherResolveBinaryOptions,
  EtherSandboxCommandResult,
  EtherSandboxPort
} from '../../../src/ports/ether-sandbox';
import type {
  EtherCheckOptions,
  EtherInstallOptions,
  EtherInstallResult,
  EtherInstallerPort,
  EtherReleaseMetadata,
  EtherUpdateOptions,
  EtherVersionInfo
} from '../../../src/ports/ether-installer';

interface FakeEtherSandboxOptions {
  resolution?: Partial<EtherBinaryResolution>;
  inspection?: EtherProjectInspection;
  doctor?: Partial<EtherSandboxCommandResult>;
  up?: Partial<EtherSandboxCommandResult>;
  down?: Partial<EtherSandboxCommandResult>;
  status?: Partial<EtherSandboxCommandResult>;
  prune?: Partial<EtherSandboxCommandResult>;
}

function makeResult(
  command: string,
  overrides: Partial<EtherSandboxCommandResult> = {}
): EtherSandboxCommandResult {
  return {
    ok: true,
    command,
    sandboxId: null,
    data: {},
    errorCode: null,
    errorMessage: null,
    exitCode: 0,
    timedOut: false,
    ...overrides
  };
}

class FakeEtherSandboxPort implements EtherSandboxPort {
  public resolution: EtherBinaryResolution;
  public inspection: EtherProjectInspection;
  public doctorResult: EtherSandboxCommandResult;
  public upResult: EtherSandboxCommandResult;
  public downResult: EtherSandboxCommandResult;
  public statusResult: EtherSandboxCommandResult;
  public pruneResult: EtherSandboxCommandResult;
  public commands: string[] = [];
  public teardownCalls: string[] = [];
  public resolveOptions: EtherResolveBinaryOptions[] = [];
  public inspectOptions: EtherInspectProjectOptions[] = [];
  public upOptions: EtherCommandOptions[] = [];
  public downOptions: EtherCommandOptions[] = [];
  public statusOptions: EtherCommandOptions[] = [];
  public pruneOptions: EtherPruneOptions[] = [];

  constructor(options: FakeEtherSandboxOptions = {}) {
    this.resolution = {
      available: true,
      path: '/fake/ether',
      source: 'path',
      version: '0.1.5',
      supported: true,
      minVersion: '0.1.5',
      warning: null,
      ...(options.resolution ?? {})
    };
    this.inspection = options.inspection ?? { manifestFound: true, signals: [] };
    this.doctorResult = makeResult('doctor', options.doctor);
    this.upResult = makeResult('up', options.up);
    this.downResult = makeResult('down', { data: { status: 'STOPPED' }, ...(options.down ?? {}) });
    this.statusResult = makeResult('status', options.status);
    this.pruneResult = makeResult('prune', {
      data: { removed_sandboxes: [], removed_networks: [] },
      ...(options.prune ?? {})
    });
  }

  public async resolveBinary(options: EtherResolveBinaryOptions = {}): Promise<EtherBinaryResolution> {
    this.resolveOptions.push(options);
    return this.resolution;
  }

  public async inspectProject(options: EtherInspectProjectOptions): Promise<EtherProjectInspection> {
    this.inspectOptions.push(options);
    return this.inspection;
  }

  public async doctor(_options: EtherDoctorOptions = {}): Promise<EtherSandboxCommandResult> {
    this.commands.push('doctor');
    return this.doctorResult;
  }

  public async up(options: EtherCommandOptions): Promise<EtherSandboxCommandResult> {
    this.commands.push('up');
    this.upOptions.push(options);
    return this.upResult;
  }

  public async down(options: EtherCommandOptions): Promise<EtherSandboxCommandResult> {
    this.commands.push('down');
    this.teardownCalls.push('down');
    this.downOptions.push(options);
    return this.downResult;
  }

  public async status(options: EtherCommandOptions): Promise<EtherSandboxCommandResult> {
    this.commands.push('status');
    this.statusOptions.push(options);
    return this.statusResult;
  }

  public async prune(options: EtherPruneOptions): Promise<EtherSandboxCommandResult> {
    const command = options.sandbox ? `prune --sandbox ${options.sandbox}` : 'prune --all';
    this.commands.push(command);
    if (options.sandbox) this.teardownCalls.push(command);
    this.pruneOptions.push(options);
    return this.pruneResult;
  }
}

function createFakeEtherSandbox(options?: FakeEtherSandboxOptions): FakeEtherSandboxPort {
  return new FakeEtherSandboxPort(options);
}

interface FakeEtherInstallerOptions {
  versionInfo?: Partial<EtherVersionInfo>;
  installResult?: Partial<EtherInstallResult>;
  updateResult?: Partial<EtherInstallResult>;
  releaseMetadata?: EtherReleaseMetadata | null;
}

class FakeEtherInstallerPort implements EtherInstallerPort {
  public versionInfo: EtherVersionInfo;
  public installResult: EtherInstallResult;
  public updateResult: EtherInstallResult;
  public releaseMetadata: EtherReleaseMetadata | null;
  public calls: string[] = [];
  public installOptions: EtherInstallOptions[] = [];
  public updateOptions: EtherUpdateOptions[] = [];

  constructor(options: FakeEtherInstallerOptions = {}) {
    this.versionInfo = {
      currentVersion: '0.1.5',
      latestVersion: '0.1.5',
      lastCheckedAt: null,
      isOutdated: false,
      isInstalled: true,
      resolvedPath: '/fake/ether',
      ...(options.versionInfo ?? {})
    };
    this.installResult = {
      success: true,
      version: '0.1.5',
      targetPath: '/fake/managed/codeloop/ether/bin/ether',
      error: null,
      ...(options.installResult ?? {})
    };
    this.updateResult = {
      success: true,
      version: '0.1.5',
      targetPath: '/fake/managed/codeloop/ether/bin/ether',
      error: null,
      ...(options.updateResult ?? {})
    };
    this.releaseMetadata = options.releaseMetadata ?? null;
  }

  public async fetchReleaseMetadata(): Promise<EtherReleaseMetadata | null> {
    this.calls.push('fetchReleaseMetadata');
    return this.releaseMetadata;
  }

  public async checkUpdateAvailable(
    currentVersion: string | null,
    options: EtherCheckOptions = {}
  ): Promise<EtherVersionInfo> {
    this.calls.push('checkUpdateAvailable');
    return {
      ...this.versionInfo,
      currentVersion: currentVersion ?? this.versionInfo.currentVersion,
      resolvedPath: options.resolvedPath ?? this.versionInfo.resolvedPath
    };
  }

  public async install(options: EtherInstallOptions = {}): Promise<EtherInstallResult> {
    this.calls.push('install');
    this.installOptions.push(options);
    return {
      ...this.installResult,
      ...(options.dryRun === true ? { dryRun: true } : {})
    };
  }

  public async update(options: EtherUpdateOptions = {}): Promise<EtherInstallResult> {
    this.calls.push('update');
    this.updateOptions.push(options);
    return {
      ...this.updateResult,
      ...(options.dryRun === true ? { dryRun: true } : {})
    };
  }

  public async getCachedVersionInfo(): Promise<EtherVersionInfo | null> {
    this.calls.push('getCachedVersionInfo');
    return this.versionInfo;
  }
}

function createFakeEtherInstaller(options?: FakeEtherInstallerOptions): FakeEtherInstallerPort {
  return new FakeEtherInstallerPort(options);
}

module.exports = {
  FakeEtherSandboxPort,
  FakeEtherInstallerPort,
  createFakeEtherSandbox,
  createFakeEtherInstaller,
  makeEtherResult: makeResult
};
