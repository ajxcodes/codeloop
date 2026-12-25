/**
 * codeloop - EtherInstallerPort (#608)
 *
 * Inversion of control contract for managed Ether release installation.
 * Depends only on domain types; zero I/O.
 */

export interface EtherVersionInfo {
  readonly currentVersion: string | null;
  readonly latestVersion: string | null;
  readonly lastCheckedAt: number | null;
  readonly isOutdated: boolean;
  readonly isInstalled: boolean;
  readonly resolvedPath: string | null;
}

export interface EtherInstallResult {
  readonly success: boolean;
  readonly version: string | null;
  readonly targetPath: string | null;
  readonly error: string | null;
  readonly dryRun?: boolean;
}

export interface EtherInstallOptions {
  readonly targetDir?: string;
  readonly force?: boolean;
  readonly dryRun?: boolean;
  readonly timeoutMs?: number;
}

export interface EtherUpdateOptions {
  readonly targetDir?: string;
  readonly dryRun?: boolean;
  readonly timeoutMs?: number;
}

export interface EtherCheckOptions {
  readonly force?: boolean;
  readonly timeoutMs?: number;
  readonly resolvedPath?: string | null;
}

export interface EtherReleaseAsset {
  readonly name: string;
  readonly browser_download_url: string;
  readonly size?: number;
}

export interface EtherReleaseMetadata {
  readonly tag_name?: string;
  readonly name?: string;
  readonly html_url?: string;
  readonly assets?: readonly EtherReleaseAsset[];
}

export interface EtherInstallerPort {
  fetchReleaseMetadata(options?: { timeoutMs?: number }): Promise<EtherReleaseMetadata | null>;

  checkUpdateAvailable(
    currentVersion: string | null,
    options?: EtherCheckOptions
  ): Promise<EtherVersionInfo>;

  install(options?: EtherInstallOptions): Promise<EtherInstallResult>;

  update(options?: EtherUpdateOptions): Promise<EtherInstallResult>;

  getCachedVersionInfo(): Promise<EtherVersionInfo | null>;
}
