/**
 * codeloop - Ether sandbox value objects and pure formatting/redaction (#608)
 *
 * Strict Hexagonal Boundary: zero I/O, zero external dependencies.
 */

import {
  ETHER_CLOUD_SIGNAL_FILENAMES,
  ETHER_ENV_BIN,
  ETHER_ERROR_UNAVAILABLE,
  ETHER_MANIFEST_FILENAME,
  ETHER_MIN_VERSION,
  ETHER_TERRAFORM_EXTENSION
} from '../ether';
import { SecretRedactor, type SecretRedactorOptions } from './secret-redactor';

export type EtherResolutionSource = 'config' | 'env' | 'managed' | 'path';

export interface EtherBinaryResolution {
  readonly available: boolean;
  readonly path: string | null;
  readonly source: EtherResolutionSource;
  readonly version: string | null;
  readonly supported: boolean;
  readonly minVersion: string;
  readonly warning: string | null;
}

export interface EtherProjectInspection {
  readonly manifestFound: boolean;
  readonly signals: readonly string[];
  readonly eligible?: boolean;
}

/** Extracts a SemVer version from `ether --version` output. */
export function parseEtherVersionOutput(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const match = raw.match(/(?:ether\s+)?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/i);
  return match ? match[1] : null;
}

/** Compares two SemVer strings: 1 when a > b, -1 when a < b, 0 equal. */
export function compareEtherVersions(
  a: string | null | undefined,
  b: string | null | undefined
): number {
  const cleanA = parseEtherVersionOutput(a);
  const cleanB = parseEtherVersionOutput(b);
  if (!cleanA && !cleanB) return 0;
  if (!cleanA) return -1;
  if (!cleanB) return 1;

  const [coreA, preA] = cleanA.split('-');
  const [coreB, preB] = cleanB.split('-');
  const partsA = coreA.split('.').map((part) => Number.parseInt(part, 10) || 0);
  const partsB = coreB.split('.').map((part) => Number.parseInt(part, 10) || 0);
  const maxLen = Math.max(partsA.length, partsB.length, 3);
  for (let index = 0; index < maxLen; index += 1) {
    const numA = partsA[index] ?? 0;
    const numB = partsB[index] ?? 0;
    if (numA > numB) return 1;
    if (numA < numB) return -1;
  }
  if (preA && !preB) return -1;
  if (!preA && preB) return 1;
  if (preA && preB) return preA.localeCompare(preB);
  return 0;
}

export function isEtherVersionSupported(
  version: string | null | undefined,
  minVersion: string = ETHER_MIN_VERSION
): boolean {
  if (!version) return false;
  return compareEtherVersions(version, minVersion) >= 0;
}

/**
 * True when a project is eligible for the Ether gate hook: `.ether.toml` is
 * present, OR cloud workload signals are detected and enabled.
 */
export function isEtherProjectEligible(
  inspection: EtherProjectInspection,
  options: { readonly cloudSignals?: boolean } = {}
): boolean {
  if (inspection.manifestFound) return true;
  if (options.cloudSignals === false) return false;
  return inspection.signals.length > 0;
}

export function isEtherCloudSignalFilename(name: string): boolean {
  if ((ETHER_CLOUD_SIGNAL_FILENAMES as readonly string[]).includes(name)) return true;
  return name.endsWith(ETHER_TERRAFORM_EXTENSION);
}

export function etherManifestFilename(): string {
  return ETHER_MANIFEST_FILENAME;
}

export interface EtherDoctorSummary {
  readonly status: 'ok' | 'degraded';
  readonly edition: string | null;
  readonly runtimeStatus: string | null;
  readonly runtimeEngine: string | null;
  readonly runtimeVersion: string | null;
  readonly socketPath: string | null;
  readonly rootless: boolean | null;
  readonly arch: string | null;
  readonly os: string | null;
  readonly warnings: readonly string[];
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
}

export interface EtherPreflightSummary {
  readonly status: 'ok' | 'degraded' | 'skipped';
  readonly edition: string | null;
  readonly runtimeStatus: string | null;
  readonly runtimeEngine: string | null;
  readonly runtimeVersion: string | null;
  readonly socketPath: string | null;
  readonly rootless: boolean | null;
  readonly arch: string | null;
  readonly os: string | null;
  readonly version: string | null;
  readonly warnings: readonly string[];
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly skippedReason: string | null;
  readonly requiredFailure?: boolean;
}

export interface EtherTeardownSummary {
  readonly downOk: boolean;
  readonly downStatus: string | null;
  readonly pruneOk: boolean;
  readonly removedSandboxes: readonly string[];
  readonly removedNetworks: readonly string[];
  readonly removedResourceCounts: Readonly<Record<string, number>>;
  readonly errors: readonly string[];
}

export interface EtherCleanupSummary {
  readonly status: 'completed' | 'dry-run' | 'skipped' | 'failed';
  readonly command: string | null;
  readonly wouldMutate: boolean;
  readonly removedSandboxes: readonly string[];
  readonly removedNetworks: readonly string[];
  readonly removedResources: Readonly<Record<string, number>>;
  readonly ok: boolean;
  readonly errors: readonly string[];
}

export interface EtherSandboxEvidence {
  readonly provider: string;
  readonly runtime: string | null;
  readonly edition: string | null;
  readonly sandboxId: string | null;
  readonly endpoint: string | null;
  readonly port: number | null;
  readonly warnings: readonly string[];
  readonly envBindingCount: number;
  readonly teardown?: EtherTeardownSummary | null;
  readonly cleanup?: EtherCleanupSummary | null;
}

/** Redacts every string in sandbox evidence via the shared SecretRedactor. */
export function redactEtherEvidence(
  evidence: EtherSandboxEvidence,
  options?: SecretRedactorOptions
): EtherSandboxEvidence {
  const redacted = SecretRedactor.redactValue(evidence, options) as EtherSandboxEvidence;
  return Object.freeze({
    ...redacted,
    provider:
      typeof redacted.provider === 'string' && redacted.provider.trim().length > 0
        ? redacted.provider
        : 'ether'
  });
}

/** One-line evidence summary for gate reports and summary logs. */
export function formatEtherEvidenceSummary(evidence: EtherSandboxEvidence): string {
  const parts: string[] = [evidence.provider || 'ether'];
  if (evidence.runtime) parts.push(`runtime=${evidence.runtime}`);
  if (evidence.edition) parts.push(`edition=${evidence.edition}`);
  if (evidence.sandboxId) parts.push(`sandbox=${evidence.sandboxId}`);
  if (evidence.endpoint) parts.push(`endpoint=${evidence.endpoint}`);
  if (evidence.port !== null && evidence.port !== undefined) {
    parts.push(`port=${evidence.port}`);
  }
  parts.push(`envBindings=${evidence.envBindingCount}`);
  const teardown = evidence.teardown;
  if (teardown) {
    parts.push(
      `teardown=${teardown.downOk && teardown.pruneOk ? 'ok' : 'incomplete'}`
    );
    parts.push(`removedSandboxes=${teardown.removedSandboxes.length}`);
    parts.push(`removedNetworks=${teardown.removedNetworks.length}`);
  }
  const cleanup = evidence.cleanup;
  if (cleanup) {
    parts.push(`cleanup=${cleanup.status}`);
  }
  return parts.join(' ');
}

export function formatEtherPreflightLines(summary: EtherPreflightSummary): string[] {
  const lines: string[] = [];
  if (summary.status !== 'ok') {
    const reason = summary.skippedReason ?? summary.errorMessage ?? 'not available';
    lines.push(`Ether Sandbox    : ${summary.status.toUpperCase()} — ${reason}`);
  }
  if (summary.errorCode && summary.errorMessage) {
    lines.push(`  Ether error    : ${summary.errorCode}: ${summary.errorMessage}`);
  }
  for (const warning of summary.warnings) {
    lines.push(`  Ether warning  : ${warning}`);
  }
  return lines;
}

/**
 * Shared prompt guidance for the dispatched GATE subagent (read-only; no `up`
 * is executed by CodeLoop here). All endpoints/ports come from Ether output.
 */
export function formatEtherGateGuidance(params: {
  readonly worktreeId: string;
}): string {
  const worktreeId = params.worktreeId && params.worktreeId.trim().length > 0
    ? params.worktreeId.trim()
    : '<task-id>';
  return [
    'An Ether sandbox is eligible for this gate. Use the Ether CLI before running gate commands:',
    `1. Start the sandbox: \`ether --json --worktree ${worktreeId} up\`.`,
    '   Parse the single-line JSON envelope. On `ok: false`, fail the gate cleanly naming Ether\'s stable `error.code` and `error.message`; do not retry blindly.',
    '2. Export every binding from `data.env` (core AWS plus nested service bindings) into the gate commands and the frozen smoke protocol environment. Never hardcode ports, endpoints, network names, sandbox names or service bindings.',
    '3. Always tear down in a trap/finally:',
    `   \`ether --json --worktree ${worktreeId} down\``,
    '   then, when the sandbox id is known,',
    '   `ether --json prune --sandbox "$ETHER_SANDBOX_ID"`',
    '   (never `prune --all` in a gate teardown).',
    '4. Record additive sandbox evidence: provider/runtime/edition, sandbox id, endpoint/port, warnings, env-binding count (never values), and teardown counters. Never print secret values or persist full Ether JSON.'
  ].join('\n');
}

export function etherUnavailableWarning(
  source: EtherResolutionSource,
  attemptedPath: string | null
): string {
  const location = attemptedPath ? ` at '${attemptedPath}'` : '';
  return (
    `Ether CLI is not available (${ETHER_ERROR_UNAVAILABLE}, source=${source}${location}). ` +
    `Install Ether >= ${ETHER_MIN_VERSION} with \`codeloop ether install\`, or set ` +
    `\`sandbox.ether.etherBinary\` / ${ETHER_ENV_BIN}.`
  );
}
