/**
 * codeloop - Ether Sandbox Provider domain constants (#608)
 *
 * Ether (ajxcodes/ether >= 0.1.5) owns the local sandbox/cloud substrate.
 * CodeLoop is a thin consumer of Ether's one-line JSON CLI envelope.
 */

export const ETHER_BINARY_NAME = 'ether' as const;

export const ETHER_MIN_VERSION = '0.1.5' as const;

export const ETHER_ENV_BIN = 'ETHER_BIN' as const;

export const ETHER_ENV_BUILD_FROM_SOURCE = 'ETHER_BUILD_FROM_SOURCE' as const;

export const ETHER_ENV_SOURCE_DIR = 'ETHER_SOURCE_DIR' as const;

export const ETHER_MANIFEST_FILENAME = '.ether.toml' as const;

export const ETHER_GITHUB_OWNER = 'ajxcodes' as const;

export const ETHER_GITHUB_REPO = 'ether' as const;

export const ETHER_GITHUB_LATEST_RELEASE_API =
  'https://api.github.com/repos/ajxcodes/ether/releases/latest' as const;

export const ETHER_UPDATE_TTL_MS = 24 * 60 * 60 * 1000;

export const ETHER_CACHE_FILENAME = 'ether-update-cache.json' as const;

export const ETHER_EXECUTABLE_PERMISSIONS = 0o755;

export const ETHER_SUBCOMMAND_STATUS = 'status' as const;

export const ETHER_SUBCOMMAND_INSTALL = 'install' as const;

export const ETHER_SUBCOMMAND_UPDATE = 'update' as const;

export const ETHER_SUBCOMMANDS = Object.freeze([
  ETHER_SUBCOMMAND_STATUS,
  ETHER_SUBCOMMAND_INSTALL,
  ETHER_SUBCOMMAND_UPDATE
] as const);

export type EtherSubcommand = (typeof ETHER_SUBCOMMANDS)[number];

/**
 * Cloud workload / Ether project signal filenames. `.tf` files are matched by
 * extension in addition to these exact names.
 */
export const ETHER_CLOUD_SIGNAL_FILENAMES = Object.freeze([
  ETHER_MANIFEST_FILENAME,
  'docker-compose.yml',
  'docker-compose.yaml',
  'compose.yml',
  'compose.yaml',
  'serverless.yml',
  'template.yaml',
  'samconfig.toml',
  'cdk.json'
] as const);

export const ETHER_TERRAFORM_EXTENSION = '.tf' as const;

/** Stable transport error codes surfaced when Ether output is unusable. */
export const ETHER_ERROR_UNAVAILABLE = 'ether_unavailable' as const;

export const ETHER_ERROR_UNSUPPORTED_VERSION = 'ether_unsupported_version' as const;

export const ETHER_ERROR_INVALID_ENVELOPE = 'invalid_envelope' as const;

export const ETHER_ERROR_EMPTY_OUTPUT = 'empty_output' as const;

export const ETHER_ERROR_TIMEOUT = 'ether_timeout' as const;

/** Synthetic gate report entry for an Ether sandbox start failure. */
export const CMD_ID_ETHER_SANDBOX = 'ether-sandbox' as const;

export const CMD_LABEL_ETHER_SANDBOX = 'Ether Sandbox' as const;

/** Required pre-flight halt reason when sandbox.ether.required is true. */
export const ETHER_REQUIRED_HALT_TYPE = 'ETHER_REQUIRED' as const;

/** Actionable install guidance naming every supported resolution override. */
export function formatEtherInstallGuidance(reason?: string | null): string {
  const lines: string[] = [];
  if (reason && reason.trim().length > 0) {
    lines.push(reason.trim());
  }
  lines.push(
    'Ether release assets are unavailable or incomplete. Install Ether >= ' +
      `${ETHER_MIN_VERSION} from local source instead:`
  );
  lines.push(
    `  1. Clone ajxcodes/ether and set ${ETHER_ENV_SOURCE_DIR}=<path-to-ether-repo>.`
  );
  lines.push(
    `  2. Run with ${ETHER_ENV_BUILD_FROM_SOURCE}=1: codeloop ether install ` +
      `(builds \`cargo build --release --manifest-path <dir>/Cargo.toml\`).`
  );
  lines.push(
    `  3. Or build it yourself and point \`sandbox.ether.etherBinary\` (config) ` +
      `or ${ETHER_ENV_BIN} (env) at the resulting \`ether\` binary.`
  );
  return lines.join('\n');
}
