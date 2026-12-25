/**
 * codeloop - EtherSandboxService (Application Layer)
 *
 * Thin orchestration over EtherSandboxPort + EtherInstallerPort (#608):
 * status/pre-flight diagnostics, managed install/update delegation, gate hook
 * guidance, guaranteed sandbox start/teardown, and emergency abort cleanup.
 *
 * Strict Hexagonal Boundary: domain + ports only; zero direct I/O.
 */

import {
  ETHER_ERROR_INVALID_ENVELOPE,
  ETHER_ERROR_UNAVAILABLE,
  ETHER_ERROR_UNSUPPORTED_VERSION,
  ETHER_MIN_VERSION,
  EtherBinaryResolution,
  EtherCleanupSummary,
  EtherDoctorSummary,
  EtherPreflightSummary,
  EtherSandboxEvidence,
  EtherTeardownSummary,
  formatEtherGateGuidance,
  formatEtherInstallGuidance,
  isEtherProjectEligible,
  isPlainObject,
  readDownData,
  readDoctorData,
  readPruneData,
  readRemovedResourceCounts,
  readUpData,
  redactEtherEvidence,
  SecretRedactor
} from '../domain';
import type {
  CodeLoopConfig,
  EtherCheckOptions,
  EtherInstallOptions,
  EtherInstallResult,
  EtherInstallerPort,
  EtherSandboxCommandResult,
  EtherSandboxPort,
  EtherUpdateOptions,
  EtherVersionInfo
} from '../ports';

interface EffectiveEtherConfig {
  readonly enabled: boolean;
  readonly required: boolean;
  readonly etherBinary: string | null;
  readonly minVersion: string;
  readonly gateHook: boolean;
  readonly teardown: boolean;
  readonly cloudSignals: boolean;
}

function effectiveEtherConfig(config?: CodeLoopConfig): EffectiveEtherConfig {
  const ether = config?.sandbox?.ether;
  return {
    enabled: ether?.enabled !== false,
    required: ether?.required === true,
    etherBinary: ether?.etherBinary ?? null,
    minVersion: ether?.minVersion?.trim() || ETHER_MIN_VERSION,
    gateHook: ether?.gateHook !== false,
    teardown: ether?.teardown !== false,
    cloudSignals: ether?.cloudSignals !== false
  };
}

function extractSandboxId(result: EtherSandboxCommandResult): string | null {
  if (typeof result.sandboxId === 'string' && result.sandboxId.trim().length > 0) {
    return result.sandboxId.trim();
  }
  const data = result.data;
  for (const key of ['sandbox_id', 'sandboxId', 'id']) {
    const value = data[key];
    if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  }
  if (isPlainObject(data.sandbox)) {
    for (const key of ['id', 'sandbox_id', 'name']) {
      const value = data.sandbox[key];
      if (typeof value === 'string' && value.trim().length > 0) return value.trim();
    }
  }
  if (isPlainObject(data.env)) {
    const envId = data.env.ETHER_SANDBOX_ID;
    if (typeof envId === 'string' && envId.trim().length > 0) return envId.trim();
  }
  return null;
}

function stripUrlUserInfo(value: string): string {
  return value.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/i, '$1');
}

function parseUrlEndpoint(value: string): { readonly endpoint: string; readonly port: number | null } | null {
  const match = value.match(/^([a-z][a-z0-9+.-]*:\/\/)([^/\s?#]+)/i);
  if (!match) return null;
  const scheme = match[1];
  const rawAuthority = match[2];
  const authority = rawAuthority.includes('@')
    ? rawAuthority.slice(rawAuthority.lastIndexOf('@') + 1)
    : rawAuthority;
  let host = authority;
  let port: number | null = null;
  if (authority.startsWith('[')) {
    const close = authority.indexOf(']');
    if (close !== -1) {
      host = authority.slice(0, close + 1);
      if (authority[close + 1] === ':') {
        const parsed = Number.parseInt(authority.slice(close + 2), 10);
        if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) port = parsed;
      }
    }
  } else {
    const colon = authority.lastIndexOf(':');
    if (colon !== -1) {
      host = authority.slice(0, colon);
      const portText = authority.slice(colon + 1);
      if (/^\d+$/.test(portText)) {
        const parsed = Number.parseInt(portText, 10);
        if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) port = parsed;
      }
    }
  }
  return {
    endpoint: `${scheme}${host}${port !== null ? `:${port}` : ''}`,
    port
  };
}

function extractEndpointAndPort(
  data: Record<string, unknown>,
  env: Record<string, string>
): { readonly endpoint: string | null; readonly port: number | null } {
  let endpoint: string | null = null;
  let port: number | null = null;

  const rawEndpoint =
    typeof data.endpoint === 'string'
      ? data.endpoint
      : typeof data.url === 'string'
        ? data.url
        : null;
  if (rawEndpoint) {
    const parsed = parseUrlEndpoint(rawEndpoint);
    endpoint = parsed ? parsed.endpoint : stripUrlUserInfo(rawEndpoint);
    port = parsed?.port ?? null;
  }
  const rawPort = data.port;
  if (typeof rawPort === 'number' && Number.isInteger(rawPort) && rawPort > 0 && rawPort <= 65535) {
    port = rawPort;
  } else if (typeof rawPort === 'string' && /^\d+$/.test(rawPort)) {
    port = Number.parseInt(rawPort, 10);
  }

  if (endpoint === null || port === null) {
    const preferredKeys = [
      'AWS_ENDPOINT_URL',
      'DATABASE_URL',
      'REDIS_URL',
      'OPENSEARCH_ENDPOINT',
      'API_BASE_URL'
    ];
    const candidates: string[] = [];
    for (const key of preferredKeys) {
      if (typeof env[key] === 'string') candidates.push(env[key]);
    }
    for (const [key, value] of Object.entries(env)) {
      if (key.startsWith('ECS_SERVICE_URL_') || key.startsWith('ECS_TASK_URL_')) {
        candidates.push(value);
      }
    }
    for (const value of Object.values(env)) {
      candidates.push(value);
    }
    for (const candidate of candidates) {
      const parsed = parseUrlEndpoint(candidate);
      if (!parsed) continue;
      if (endpoint === null) endpoint = parsed.endpoint;
      if (port === null && parsed.port !== null) port = parsed.port;
      if (endpoint !== null && port !== null) break;
    }
  }

  return { endpoint, port };
}

function mapDoctorResult(result: EtherSandboxCommandResult): EtherDoctorSummary {
  const doctor = readDoctorData(result.data);
  const warnings = [...doctor.warnings];
  const ok = result.ok;
  const errorCode = ok ? null : result.errorCode ?? ETHER_ERROR_INVALID_ENVELOPE;
  const errorMessage = ok
    ? null
    : result.errorMessage ?? 'Ether doctor reported a non-ok envelope.';
  if (!ok && errorCode && errorMessage) {
    warnings.push(`${errorCode}: ${errorMessage}`);
  }
  return {
    status: ok ? 'ok' : 'degraded',
    edition: doctor.edition,
    runtimeStatus: doctor.status,
    runtimeEngine: doctor.engine,
    runtimeVersion: doctor.version,
    socketPath: doctor.socket_path,
    rootless: doctor.rootless,
    arch: doctor.arch,
    os: doctor.os,
    warnings,
    errorCode,
    errorMessage
  };
}

function syntheticDoctorFailure(
  code: string,
  message: string
): EtherDoctorSummary {
  return {
    status: 'degraded',
    edition: null,
    runtimeStatus: null,
    runtimeEngine: null,
    runtimeVersion: null,
    socketPath: null,
    rootless: null,
    arch: null,
    os: null,
    warnings: [`${code}: ${message}`],
    errorCode: code,
    errorMessage: message
  };
}

function skippedPreflight(
  reason: string,
  resolution: EtherBinaryResolution | null,
  required: boolean,
  warnings: readonly string[]
): EtherPreflightSummary {
  return {
    status: 'skipped',
    edition: null,
    runtimeStatus: null,
    runtimeEngine: null,
    runtimeVersion: null,
    socketPath: null,
    rootless: null,
    arch: null,
    os: null,
    version: resolution?.version ?? null,
    warnings: [...warnings],
    errorCode: null,
    errorMessage: null,
    skippedReason: reason,
    ...(required ? { requiredFailure: true } : {})
  };
}

export interface EtherStatusResult {
  readonly resolution: EtherBinaryResolution;
  readonly versionInfo: EtherVersionInfo;
  readonly doctor: EtherDoctorSummary | null;
  readonly warnings: readonly string[];
}

export type EtherGateSandboxStartResult =
  | {
      readonly status: 'skipped';
      readonly reason: string;
    }
  | {
      readonly status: 'failed';
      readonly error: { readonly code: string; readonly message: string };
      readonly sandboxId: string | null;
      readonly evidence?: EtherSandboxEvidence;
    }
  | {
      readonly status: 'started';
      readonly sandboxId: string | null;
      readonly env: Record<string, string>;
      readonly evidence: EtherSandboxEvidence;
      readonly teardown: () => Promise<EtherSandboxEvidence>;
    };

export interface EtherStatusParams {
  readonly workspaceDir: string;
  readonly config?: CodeLoopConfig;
}

export class EtherSandboxService {
  private readonly etherPort: EtherSandboxPort;
  private readonly installerPort: EtherInstallerPort;

  constructor(etherPort: EtherSandboxPort, installerPort: EtherInstallerPort) {
    this.etherPort = etherPort;
    this.installerPort = installerPort;
  }

  public async getStatus(params: EtherStatusParams): Promise<EtherStatusResult> {
    const effective = effectiveEtherConfig(params.config);
    const resolution = await this.etherPort.resolveBinary({
      config: params.config,
      minVersion: effective.minVersion,
      workspaceDir: params.workspaceDir
    });

    let versionInfo: EtherVersionInfo;
    try {
      const checkOptions: EtherCheckOptions = {
        resolvedPath: resolution.path,
        timeoutMs: 2000
      };
      versionInfo = await this.installerPort.checkUpdateAvailable(
        resolution.version,
        checkOptions
      );
    } catch {
      versionInfo = {
        currentVersion: resolution.version,
        latestVersion: null,
        lastCheckedAt: null,
        isOutdated: false,
        isInstalled: resolution.available,
        resolvedPath: resolution.path
      };
    }

    let doctor: EtherDoctorSummary | null = null;
    if (resolution.available && resolution.supported) {
      try {
        const result = await this.etherPort.doctor({
          workspaceDir: params.workspaceDir,
          config: params.config,
          minVersion: effective.minVersion
        });
        doctor = mapDoctorResult(result);
      } catch (err: unknown) {
        doctor = syntheticDoctorFailure(
          ETHER_ERROR_UNAVAILABLE,
          err instanceof Error ? err.message : String(err)
        );
      }
    }

    const warnings: string[] = [];
    if (resolution.warning) warnings.push(resolution.warning);
    if (doctor) {
      for (const warning of doctor.warnings) {
        if (!warnings.includes(warning)) warnings.push(warning);
      }
    }

    return {
      resolution,
      versionInfo,
      doctor,
      warnings
    };
  }

  public async install(options: EtherInstallOptions = {}): Promise<EtherInstallResult> {
    try {
      return await this.installerPort.install(options);
    } catch (err: unknown) {
      return {
        success: false,
        version: null,
        targetPath: null,
        error: `Ether install failed: ${err instanceof Error ? err.message : String(err)}`,
        ...(options.dryRun === true ? { dryRun: true } : {})
      };
    }
  }

  public async update(options: EtherUpdateOptions = {}): Promise<EtherInstallResult> {
    try {
      return await this.installerPort.update(options);
    } catch (err: unknown) {
      return {
        success: false,
        version: null,
        targetPath: null,
        error: `Ether update failed: ${err instanceof Error ? err.message : String(err)}`,
        ...(options.dryRun === true ? { dryRun: true } : {})
      };
    }
  }

  public async preflight(params: EtherStatusParams): Promise<EtherPreflightSummary> {
    const effective = effectiveEtherConfig(params.config);
    if (!effective.enabled) {
      return skippedPreflight('sandbox.ether.enabled is false', null, false, []);
    }

    let resolution: EtherBinaryResolution;
    try {
      resolution = await this.etherPort.resolveBinary({
        config: params.config,
        minVersion: effective.minVersion,
        workspaceDir: params.workspaceDir
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        status: 'degraded',
        edition: null,
        runtimeStatus: null,
        runtimeEngine: null,
        runtimeVersion: null,
        socketPath: null,
        rootless: null,
        arch: null,
        os: null,
        version: null,
        warnings: [`${ETHER_ERROR_UNAVAILABLE}: ${message}`],
        errorCode: ETHER_ERROR_UNAVAILABLE,
        errorMessage: message,
        skippedReason: null,
        ...(effective.required ? { requiredFailure: true } : {})
      };
    }

    if (!resolution.available) {
      const warning = resolution.warning ?? 'Ether CLI is not available.';
      return skippedPreflight(
        warning,
        resolution,
        effective.required,
        [warning]
      );
    }
    if (!resolution.supported) {
      const warning = resolution.warning ?? `Ether >= ${effective.minVersion} is required.`;
      return skippedPreflight(
        warning,
        resolution,
        effective.required,
        [warning]
      );
    }

    let result: EtherSandboxCommandResult;
    try {
      result = await this.etherPort.doctor({
        workspaceDir: params.workspaceDir,
        config: params.config,
        minVersion: effective.minVersion
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      const doctor = syntheticDoctorFailure(ETHER_ERROR_UNAVAILABLE, message);
      return this.preflightFromDoctor(doctor, resolution, effective.required);
    }

    const doctor = mapDoctorResult(result);
    return this.preflightFromDoctor(doctor, resolution, effective.required);
  }

  private preflightFromDoctor(
    doctor: EtherDoctorSummary,
    resolution: EtherBinaryResolution,
    required: boolean
  ): EtherPreflightSummary {
    const failed = doctor.status !== 'ok';
    return {
      status: doctor.status,
      edition: doctor.edition,
      runtimeStatus: doctor.runtimeStatus,
      runtimeEngine: doctor.runtimeEngine,
      runtimeVersion: doctor.runtimeVersion,
      socketPath: doctor.socketPath,
      rootless: doctor.rootless,
      arch: doctor.arch,
      os: doctor.os,
      version: resolution.version,
      warnings: [...doctor.warnings],
      errorCode: doctor.errorCode,
      errorMessage: doctor.errorMessage,
      skippedReason: null,
      ...(failed && required ? { requiredFailure: true } : {})
    };
  }

  public async buildGateHookGuidance(params: {
    readonly workspaceDir: string;
    readonly worktreeId: string;
    readonly config?: CodeLoopConfig;
  }): Promise<string | null> {
    const effective = effectiveEtherConfig(params.config);
    if (!effective.enabled || !effective.gateHook) return null;

    let eligible: boolean;
    try {
      const inspection = await this.etherPort.inspectProject({
        workspaceDir: params.workspaceDir,
        config: params.config
      });
      eligible = isEtherProjectEligible(inspection, {
        cloudSignals: effective.cloudSignals
      });
    } catch {
      eligible = false;
    }
    if (!eligible) return null;

    let resolution: EtherBinaryResolution;
    try {
      resolution = await this.etherPort.resolveBinary({
        config: params.config,
        minVersion: effective.minVersion,
        workspaceDir: params.workspaceDir
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      if (effective.required) {
        return `Ether sandbox integration is required (sandbox.ether.required=true) but this gate cannot run it: ${ETHER_ERROR_UNAVAILABLE}: ${message}.`;
      }
      return null;
    }

    if (!resolution.available || !resolution.supported) {
      if (!effective.required) return null;
      const code = resolution.available
        ? ETHER_ERROR_UNSUPPORTED_VERSION
        : ETHER_ERROR_UNAVAILABLE;
      const message = resolution.warning ?? 'Ether is unavailable or unsupported.';
      return `Ether sandbox integration is required (sandbox.ether.required=true) but this gate cannot run it: ${code}: ${message}`;
    }

    return formatEtherGateGuidance({ worktreeId: params.worktreeId });
  }

  public async startGateSandbox(params: {
    readonly workspaceDir: string;
    readonly worktreeId: string;
    readonly config?: CodeLoopConfig;
  }): Promise<EtherGateSandboxStartResult> {
    const effective = effectiveEtherConfig(params.config);
    if (!effective.enabled || !effective.gateHook) {
      return {
        status: 'skipped',
        reason: !effective.enabled
          ? 'sandbox.ether.enabled is false'
          : 'sandbox.ether.gateHook is false'
      };
    }

    let eligible: boolean;
    try {
      const inspection = await this.etherPort.inspectProject({
        workspaceDir: params.workspaceDir,
        config: params.config
      });
      eligible = isEtherProjectEligible(inspection, {
        cloudSignals: effective.cloudSignals
      });
    } catch {
      eligible = false;
    }
    if (!eligible) {
      return {
        status: 'skipped',
        reason: 'project has no .ether.toml or cloud workload signals'
      };
    }

    let resolution: EtherBinaryResolution;
    try {
      resolution = await this.etherPort.resolveBinary({
        config: params.config,
        minVersion: effective.minVersion,
        workspaceDir: params.workspaceDir
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      if (!effective.required) {
        return { status: 'skipped', reason: message };
      }
      return {
        status: 'failed',
        sandboxId: null,
        error: { code: ETHER_ERROR_UNAVAILABLE, message }
      };
    }

    if (!resolution.available) {
      if (!effective.required) {
        return {
          status: 'skipped',
          reason: resolution.warning ?? 'Ether CLI is not available'
        };
      }
      return {
        status: 'failed',
        sandboxId: null,
        error: {
          code: ETHER_ERROR_UNAVAILABLE,
          message: resolution.warning ?? 'Ether CLI is not available'
        }
      };
    }
    if (!resolution.supported) {
      if (!effective.required) {
        return {
          status: 'skipped',
          reason: resolution.warning ?? `Ether >= ${effective.minVersion} is required`
        };
      }
      return {
        status: 'failed',
        sandboxId: null,
        error: {
          code: ETHER_ERROR_UNSUPPORTED_VERSION,
          message: resolution.warning ?? `Ether >= ${effective.minVersion} is required`
        }
      };
    }

    let upResult: EtherSandboxCommandResult;
    try {
      upResult = await this.etherPort.up({
        workspaceDir: params.workspaceDir,
        worktreeId: params.worktreeId,
        config: params.config,
        minVersion: effective.minVersion
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        status: 'failed',
        sandboxId: null,
        error: { code: ETHER_ERROR_UNAVAILABLE, message }
      };
    }

    if (!upResult.ok) {
      return {
        status: 'failed',
        sandboxId: extractSandboxId(upResult),
        error: {
          code: upResult.errorCode ?? ETHER_ERROR_INVALID_ENVELOPE,
          message: upResult.errorMessage ?? 'Ether up returned ok:false.'
        }
      };
    }

    const upData = readUpData(upResult.data);
    const env = upData.env;
    const sandboxId = extractSandboxId(upResult);
    const { endpoint, port } = extractEndpointAndPort(upResult.data, env);
    const runtime =
      typeof upResult.data.runtime === 'string'
        ? upResult.data.runtime
        : typeof upResult.data.engine === 'string'
          ? upResult.data.engine
          : null;
    const edition = typeof upResult.data.edition === 'string' ? upResult.data.edition : null;

    let evidence = redactEtherEvidence({
      provider: 'ether',
      runtime,
      edition,
      sandboxId,
      endpoint,
      port,
      warnings: [...upData.warnings],
      envBindingCount: Object.keys(env).length,
      teardown: null
    });

    let teardownPromise: Promise<EtherSandboxEvidence> | null = null;
    const teardown = (): Promise<EtherSandboxEvidence> => {
      if (teardownPromise) return teardownPromise;
      teardownPromise = (async (): Promise<EtherSandboxEvidence> => {
        const errors: string[] = [];
        const extraWarnings: string[] = [];
        let downOk = false;
        let downStatus: string | null = null;
        let pruneOk = false;
        let removedSandboxes: readonly string[] = [];
        let removedNetworks: readonly string[] = [];
        let removedResourceCounts: Record<string, number> = {};

        try {
          const downResult = await this.etherPort.down({
            workspaceDir: params.workspaceDir,
            worktreeId: params.worktreeId,
            sandboxId: sandboxId ?? undefined,
            config: params.config,
            minVersion: effective.minVersion
          });
          downOk = downResult.ok;
          downStatus = readDownData(downResult.data).status;
          if (!downResult.ok) {
            errors.push(
              `${downResult.errorCode ?? ETHER_ERROR_INVALID_ENVELOPE}: ${
                downResult.errorMessage ?? 'Ether down returned ok:false.'
              }`
            );
          }
        } catch (err: unknown) {
          errors.push(
            `${ETHER_ERROR_UNAVAILABLE}: ${
              err instanceof Error ? err.message : String(err)
            }`
          );
        }

        if (sandboxId) {
          try {
            const pruneResult = await this.etherPort.prune({
              workspaceDir: params.workspaceDir,
              worktreeId: params.worktreeId,
              sandbox: sandboxId,
              config: params.config,
              minVersion: effective.minVersion
            });
            pruneOk = pruneResult.ok;
            const pruneData = readPruneData(pruneResult.data);
            removedSandboxes = pruneData.removed_sandboxes;
            removedNetworks = pruneData.removed_networks;
            removedResourceCounts = readRemovedResourceCounts(pruneData);
            if (!pruneResult.ok) {
              errors.push(
                `${pruneResult.errorCode ?? ETHER_ERROR_INVALID_ENVELOPE}: ${
                  pruneResult.errorMessage ?? 'Ether prune returned ok:false.'
                }`
              );
            }
          } catch (err: unknown) {
            errors.push(
              `${ETHER_ERROR_UNAVAILABLE}: ${
                err instanceof Error ? err.message : String(err)
              }`
            );
          }
        } else {
          extraWarnings.push(
            'Ether teardown: sandbox id was unknown; skipped sandbox-scoped prune (never prune --all here).'
          );
        }

        const teardownSummary: EtherTeardownSummary = {
          downOk,
          downStatus,
          pruneOk,
          removedSandboxes,
          removedNetworks,
          removedResourceCounts,
          errors
        };
        evidence = redactEtherEvidence({
          ...evidence,
          warnings: [...evidence.warnings, ...extraWarnings],
          teardown: teardownSummary
        });
        return evidence;
      })();
      return teardownPromise;
    };

    return {
      status: 'started',
      sandboxId,
      env,
      evidence,
      teardown
    };
  }

  public async cleanupOrphans(params: {
    readonly workspaceDir: string;
    readonly dryRun?: boolean;
    readonly config?: CodeLoopConfig;
  }): Promise<EtherCleanupSummary> {
    const effective = effectiveEtherConfig(params.config);
    const base: EtherCleanupSummary = {
      status: 'skipped',
      command: null,
      wouldMutate: false,
      removedSandboxes: [],
      removedNetworks: [],
      removedResources: {},
      ok: false,
      errors: []
    };
    if (!effective.enabled) return base;

    let resolution: EtherBinaryResolution;
    try {
      resolution = await this.etherPort.resolveBinary({
        config: params.config,
        minVersion: effective.minVersion,
        workspaceDir: params.workspaceDir
      });
    } catch (err: unknown) {
      return {
        ...base,
        errors: [
          SecretRedactor.redact(
            `${ETHER_ERROR_UNAVAILABLE}: ${
              err instanceof Error ? err.message : String(err)
            }`
          )
        ]
      };
    }

    if (!resolution.available || !resolution.supported) {
      return {
        ...base,
        errors: resolution.warning
          ? [SecretRedactor.redact(resolution.warning)]
          : []
      };
    }

    if (params.dryRun === true) {
      return {
        status: 'dry-run',
        command: 'ether --json prune --all',
        wouldMutate: false,
        removedSandboxes: [],
        removedNetworks: [],
        removedResources: {},
        ok: true,
        errors: []
      };
    }

    try {
      let sandboxId: string | null = null;
      try {
        const statusResult = await this.etherPort.status({
          workspaceDir: params.workspaceDir,
          config: params.config,
          minVersion: effective.minVersion
        });
        if (statusResult.ok) {
          sandboxId = extractSandboxId(statusResult);
        }
      } catch {
        sandboxId = null;
      }

      const pruneResult = await this.etherPort.prune({
        workspaceDir: params.workspaceDir,
        sandbox: sandboxId ?? undefined,
        all: sandboxId === null,
        config: params.config,
        minVersion: effective.minVersion
      });
      const pruneData = readPruneData(pruneResult.data);
      const errors: string[] = [];
      if (!pruneResult.ok) {
        errors.push(
          `${pruneResult.errorCode ?? ETHER_ERROR_INVALID_ENVELOPE}: ${
            pruneResult.errorMessage ?? 'Ether prune returned ok:false.'
          }`
        );
      }
      return {
        status: pruneResult.ok ? 'completed' : 'failed',
        command: sandboxId
          ? `ether --json prune --sandbox ${sandboxId}`
          : 'ether --json prune --all',
        wouldMutate: true,
        removedSandboxes: pruneData.removed_sandboxes,
        removedNetworks: pruneData.removed_networks,
        removedResources: readRemovedResourceCounts(pruneData),
        ok: pruneResult.ok,
        errors: errors.map((entry) => SecretRedactor.redact(entry))
      };
    } catch (err: unknown) {
      return {
        status: 'failed',
        command: null,
        wouldMutate: true,
        removedSandboxes: [],
        removedNetworks: [],
        removedResources: {},
        ok: false,
        errors: [
          SecretRedactor.redact(
            `${ETHER_ERROR_UNAVAILABLE}: ${
              err instanceof Error ? err.message : String(err)
            }`
          )
        ]
      };
    }
  }
}

export function etherInstallFailureWithGuidance(error: string | null): string {
  return error && error.includes('ETHER_SOURCE_DIR')
    ? error
    : formatEtherInstallGuidance(error);
}
