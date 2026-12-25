/**
 * codeloop - GithubEtherInstallerGateway (Infrastructure Adapter)
 *
 * Mirrors the Critique managed installer:
 * - pins Ether >= 0.1.5 from GitHub releases;
 * - verifies release assets with SHA-256 checksums before writing;
 * - returns actionable source-build guidance when release assets are absent
 *   (never `curl | bash`);
 * - supports an explicit local source-build fallback via
 *   ETHER_BUILD_FROM_SOURCE=1 + ETHER_SOURCE_DIR.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'node:crypto';
import {
  CLI_VERSION,
  ETHER_BINARY_NAME,
  ETHER_CACHE_FILENAME,
  ETHER_ENV_BUILD_FROM_SOURCE,
  ETHER_ENV_SOURCE_DIR,
  ETHER_EXECUTABLE_PERMISSIONS,
  ETHER_GITHUB_LATEST_RELEASE_API,
  ETHER_MIN_VERSION,
  ETHER_UPDATE_TTL_MS,
  cleanVersion,
  compareEtherVersions,
  formatEtherInstallGuidance,
  isEtherVersionSupported,
  parseEtherVersionOutput
} from '../domain';
import type {
  CommandExecutorPort,
  EtherCheckOptions,
  EtherInstallOptions,
  EtherInstallResult,
  EtherInstallerPort,
  EtherReleaseMetadata,
  EtherUpdateOptions,
  EtherVersionInfo
} from '../ports';
import { ProcessCommandExecutor } from './process-command-executor';
import { resolveEtherManagedBinaryPath } from './cli-ether-sandbox-gateway';

export type EtherHttpFetcher = (url: string, init?: RequestInit) => Promise<Response>;

export interface GithubEtherInstallerGatewayOptions {
  readonly apiUrl?: string;
  readonly cacheFilePath?: string;
  readonly targetBaseDir?: string;
  readonly fetcher?: EtherHttpFetcher;
  readonly userAgent?: string;
  readonly commandExecutor?: CommandExecutorPort;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly homeDir?: string;
}

interface EtherCacheManifest {
  readonly latestVersion: string;
  readonly lastCheckedAt: number;
  readonly releaseUrl?: string;
  readonly downloadUrl?: string;
}

const DEFAULT_ETHER_CHECK_TIMEOUT_MS = 2000;
const DEFAULT_ETHER_DOWNLOAD_TIMEOUT_MS = 30000;
const DEFAULT_ETHER_SOURCE_BUILD_TIMEOUT_MS = 600000;

function archTriple(arch: string): string {
  if (arch === 'x64') return 'x86_64';
  if (arch === 'arm64') return 'aarch64';
  return arch;
}

function isArchiveName(name: string): boolean {
  return /\.(?:tar\.gz|tar\.xz|zip)$/i.test(name);
}

function selectBinaryAsset(
  assets: readonly { readonly name: string; readonly browser_download_url: string }[],
  platform: string,
  arch: string
): { name: string; browser_download_url: string } | null {
  const triple = `${platform}-${archTriple(arch)}`;
  return (
    assets.find((asset) => {
      if (!asset.name.startsWith(`${ETHER_BINARY_NAME}-`)) return false;
      if (!asset.name.includes(triple)) return false;
      return (
        asset.name === `${ETHER_BINARY_NAME}-${triple}` ||
        isArchiveName(asset.name)
      );
    }) ?? null
  );
}

function selectChecksumAsset(
  assets: readonly { readonly name: string; readonly browser_download_url: string }[]
): { name: string; browser_download_url: string } | null {
  return (
    assets.find((asset) => {
      if (isArchiveName(asset.name)) return false;
      return (
        /^(?:sha256sums?|checksums?)(?:\.txt)?$/i.test(asset.name) ||
        /checksum|sha256/i.test(asset.name)
      );
    }) ?? null
  );
}

function expectedChecksumFor(text: string, assetName: string): string | null {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (const line of lines) {
    const match = line.match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/);
    if (!match) continue;
    const filename = match[2].trim().split(/\s+/)[0];
    if (filename === assetName || path.basename(filename) === assetName) {
      return match[1].toLowerCase();
    }
  }
  const single = text.trim();
  if (/^[a-fA-F0-9]{64}$/.test(single)) {
    return single.toLowerCase();
  }
  return null;
}

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function bareVersion(raw: string | null | undefined): string | null {
  if (!raw) return null;
  return cleanVersion(raw) || raw.replace(/^v/i, '').trim() || null;
}

function isTruthy(value: string | undefined): boolean {
  if (!value) return false;
  return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}

function findFileNamed(dir: string, fileName: string, depth = 0): string | null {
  if (depth > 5) return null;
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isFile() && entry.name === fileName) return full;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const found = findFileNamed(path.join(dir, entry.name), fileName, depth + 1);
      if (found) return found;
    }
  } catch {
    return null;
  }
  return null;
}

function createVersionInfo(params: {
  currentVersion?: string | null;
  latestVersion?: string | null;
  lastCheckedAt?: number | null;
  resolvedPath?: string | null;
}): EtherVersionInfo {
  const current = bareVersion(params.currentVersion);
  const latest = bareVersion(params.latestVersion);
  const isOutdated = Boolean(
    current && latest && compareEtherVersions(latest, current) > 0
  );
  return Object.freeze({
    currentVersion: current,
    latestVersion: latest,
    lastCheckedAt: params.lastCheckedAt ?? null,
    isOutdated,
    isInstalled: Boolean(params.resolvedPath || current),
    resolvedPath: params.resolvedPath ?? null
  });
}

function createInstallResult(params: {
  success: boolean;
  version?: string | null;
  targetPath?: string | null;
  error?: string | null;
  dryRun?: boolean;
}): EtherInstallResult {
  return Object.freeze({
    success: params.success,
    version: bareVersion(params.version),
    targetPath: params.targetPath ?? null,
    error: params.error ?? null,
    ...(params.dryRun === true ? { dryRun: true } : {})
  });
}

export class GithubEtherInstallerGateway implements EtherInstallerPort {
  private readonly apiUrl: string;
  private readonly cacheFilePath: string;
  private readonly targetBaseDir: string;
  private readonly fetcher: EtherHttpFetcher;
  private readonly userAgent: string;
  private readonly commandExecutor: CommandExecutorPort;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly homeDir: string;

  constructor(options: GithubEtherInstallerGatewayOptions = {}) {
    this.apiUrl = options.apiUrl || ETHER_GITHUB_LATEST_RELEASE_API;
    this.env = options.env ?? process.env;
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
    this.homeDir = options.homeDir ?? os.homedir();
    this.commandExecutor = options.commandExecutor ?? new ProcessCommandExecutor();
    this.targetBaseDir =
      options.targetBaseDir ||
      path.join(
        path.dirname(
          resolveEtherManagedBinaryPath({
            env: this.env,
            platform: this.platform,
            homeDir: this.homeDir
          })
        ),
        '..'
      );
    this.cacheFilePath =
      options.cacheFilePath ||
      (fs.existsSync('.agyloop')
        ? path.join('.agyloop', ETHER_CACHE_FILENAME)
        : path.join(this.targetBaseDir, ETHER_CACHE_FILENAME));
    this.fetcher = options.fetcher || globalThis.fetch;
    this.userAgent = options.userAgent || `codeloop/${CLI_VERSION}`;
  }

  public targetPathFor(targetDir?: string): string {
    return resolveEtherManagedBinaryPath({
      targetBaseDir: targetDir || this.targetBaseDir,
      env: this.env,
      platform: this.platform,
      homeDir: this.homeDir
    });
  }

  private readCache(): EtherCacheManifest | null {
    try {
      if (!fs.existsSync(this.cacheFilePath)) return null;
      const data = JSON.parse(fs.readFileSync(this.cacheFilePath, 'utf8'));
      if (data && typeof data.latestVersion === 'string' && typeof data.lastCheckedAt === 'number') {
        return {
          latestVersion: bareVersion(data.latestVersion) || data.latestVersion,
          lastCheckedAt: data.lastCheckedAt,
          releaseUrl: data.releaseUrl,
          downloadUrl: data.downloadUrl
        };
      }
      return null;
    } catch {
      return null;
    }
  }

  private writeCache(manifest: EtherCacheManifest): void {
    try {
      const dir = path.dirname(this.cacheFilePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(this.cacheFilePath, JSON.stringify(manifest, null, 2), 'utf8');
    } catch {
      // Cache write failure is non-fatal.
    }
  }

  public async fetchReleaseMetadata(
    options: { timeoutMs?: number } = {}
  ): Promise<EtherReleaseMetadata | null> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_ETHER_CHECK_TIMEOUT_MS;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await this.fetcher(this.apiUrl, {
        signal: controller.signal,
        headers: {
          'User-Agent': this.userAgent,
          Accept: 'application/vnd.github.v3+json'
        }
      });
      if (!res.ok) return null;
      return (await res.json()) as EtherReleaseMetadata;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  public async checkUpdateAvailable(
    currentVersion: string | null,
    options: EtherCheckOptions = {}
  ): Promise<EtherVersionInfo> {
    const now = Date.now();
    const cached = this.readCache();
    if (!options.force && cached) {
      if (now - cached.lastCheckedAt < ETHER_UPDATE_TTL_MS) {
        return createVersionInfo({
          currentVersion,
          latestVersion: cached.latestVersion,
          lastCheckedAt: cached.lastCheckedAt,
          resolvedPath: options.resolvedPath
        });
      }
    }

    const release = await this.fetchReleaseMetadata({ timeoutMs: options.timeoutMs });
    if (release) {
      const latest = bareVersion(release.tag_name || release.name);
      if (latest) {
        const downloadUrl =
          release.assets?.find((asset) =>
            asset.name.startsWith(`${ETHER_BINARY_NAME}-${this.platform}-${archTriple(this.arch)}`)
          )?.browser_download_url;
        this.writeCache({
          latestVersion: latest,
          lastCheckedAt: now,
          releaseUrl: release.html_url,
          downloadUrl
        });
        return createVersionInfo({
          currentVersion,
          latestVersion: latest,
          lastCheckedAt: now,
          resolvedPath: options.resolvedPath
        });
      }
    }

    if (cached) {
      return createVersionInfo({
        currentVersion,
        latestVersion: cached.latestVersion,
        lastCheckedAt: cached.lastCheckedAt,
        resolvedPath: options.resolvedPath
      });
    }

    return createVersionInfo({
      currentVersion,
      latestVersion: null,
      lastCheckedAt: null,
      resolvedPath: options.resolvedPath
    });
  }

  public async install(options: EtherInstallOptions = {}): Promise<EtherInstallResult> {
    const targetPath = this.targetPathFor(options.targetDir);
    const timeoutMs = options.timeoutMs ?? DEFAULT_ETHER_DOWNLOAD_TIMEOUT_MS;
    try {
      const sourceBuild = isTruthy(this.env[ETHER_ENV_BUILD_FROM_SOURCE]);
      if (options.dryRun) {
        return await this.planDryRun(targetPath, timeoutMs, sourceBuild);
      }
      if (sourceBuild) {
        return await this.installFromSource(targetPath, options.timeoutMs ?? DEFAULT_ETHER_SOURCE_BUILD_TIMEOUT_MS);
      }
      return await this.installFromRelease(targetPath, timeoutMs);
    } catch (err: unknown) {
      return createInstallResult({
        success: false,
        targetPath,
        error: `Installation failed: ${err instanceof Error ? err.message : String(err)}`
      });
    }
  }

  public async update(options: EtherUpdateOptions = {}): Promise<EtherInstallResult> {
    return await this.install({
      targetDir: options.targetDir,
      timeoutMs: options.timeoutMs,
      force: true,
      dryRun: options.dryRun
    });
  }

  public async getCachedVersionInfo(): Promise<EtherVersionInfo | null> {
    const cached = this.readCache();
    if (!cached) return null;
    return createVersionInfo({
      latestVersion: cached.latestVersion,
      lastCheckedAt: cached.lastCheckedAt
    });
  }

  private async planDryRun(
    targetPath: string,
    timeoutMs: number,
    sourceBuild: boolean
  ): Promise<EtherInstallResult> {
    if (sourceBuild) {
      const sourceDir = (this.env[ETHER_ENV_SOURCE_DIR] || '').trim();
      if (!sourceDir) {
        return createInstallResult({
          success: false,
          targetPath,
          dryRun: true,
          error: formatEtherInstallGuidance(
            `${ETHER_ENV_SOURCE_DIR} must name the local ajxcodes/ether checkout when ${ETHER_ENV_BUILD_FROM_SOURCE}=1.`
          )
        });
      }
      const cargoToml = path.join(sourceDir, 'Cargo.toml');
      if (!fs.existsSync(cargoToml)) {
        return createInstallResult({
          success: false,
          targetPath,
          dryRun: true,
          error: formatEtherInstallGuidance(
            `No Cargo.toml found at ${cargoToml}; ETHER_SOURCE_DIR must be the ajxcodes/ether repository root.`
          )
        });
      }
      return createInstallResult({ success: true, dryRun: true, targetPath });
    }

    const release = await this.fetchReleaseMetadata({ timeoutMs });
    if (!release) {
      // Offline dry run still previews the managed target without writing.
      return createInstallResult({ success: true, dryRun: true, targetPath });
    }
    const version = bareVersion(release.tag_name || release.name);
    if (!version) {
      return createInstallResult({
        success: false,
        dryRun: true,
        targetPath,
        error: 'Latest Ether release metadata carried no parseable version tag.'
      });
    }
    if (!isEtherVersionSupported(version, ETHER_MIN_VERSION)) {
      return createInstallResult({
        success: false,
        dryRun: true,
        version,
        targetPath,
        error: `Latest Ether release v${version} is older than the required >= v${ETHER_MIN_VERSION}.`
      });
    }
    return createInstallResult({ success: true, dryRun: true, version, targetPath });
  }

  private async installFromSource(
    targetPath: string,
    timeoutMs: number
  ): Promise<EtherInstallResult> {
    const sourceDir = (this.env[ETHER_ENV_SOURCE_DIR] || '').trim();
    if (!sourceDir) {
      return createInstallResult({
        success: false,
        targetPath,
        error: formatEtherInstallGuidance(
          `${ETHER_ENV_SOURCE_DIR} must name the local ajxcodes/ether checkout when ${ETHER_ENV_BUILD_FROM_SOURCE}=1.`
        )
      });
    }
    const cargoToml = path.join(sourceDir, 'Cargo.toml');
    if (!fs.existsSync(cargoToml)) {
      return createInstallResult({
        success: false,
        targetPath,
        error: formatEtherInstallGuidance(
          `No Cargo.toml found at ${cargoToml}; ETHER_SOURCE_DIR must be the ajxcodes/ether repository root.`
        )
      });
    }

    const build = await this.commandExecutor.execute('cargo', {
      args: ['build', '--release', '--manifest-path', cargoToml],
      cwd: sourceDir,
      timeoutMs
    });
    if (build.exitCode !== 0 || build.timedOut) {
      return createInstallResult({
        success: false,
        targetPath,
        error: `Source build failed (cargo build --release --manifest-path ${cargoToml}): ${
          (build.stderr || build.stdout || '').trim().slice(0, 500) || `exit ${build.exitCode}`
        }`
      });
    }

    const binaryName = this.platform === 'win32' ? `${ETHER_BINARY_NAME}.exe` : ETHER_BINARY_NAME;
    const builtPath = path.join(sourceDir, 'target', 'release', binaryName);
    if (!fs.existsSync(builtPath)) {
      return createInstallResult({
        success: false,
        targetPath,
        error: `Source build completed but ${builtPath} was not produced.`
      });
    }

    this.writeBinary(targetPath, fs.readFileSync(builtPath));
    const version = await this.verifyBinaryVersion(targetPath);
    if (!isEtherVersionSupported(version, ETHER_MIN_VERSION)) {
      try {
        fs.rmSync(targetPath, { force: true });
      } catch {
        // Best effort cleanup of the unsupported binary.
      }
      return createInstallResult({
        success: false,
        version,
        targetPath,
        error: `Source-built Ether version ${version ?? '(unknown)'} is older than the required >= v${ETHER_MIN_VERSION}.`
      });
    }
    this.writeCache({ latestVersion: version as string, lastCheckedAt: Date.now() });
    return createInstallResult({ success: true, version, targetPath });
  }

  private async installFromRelease(
    targetPath: string,
    timeoutMs: number
  ): Promise<EtherInstallResult> {
    const release = await this.fetchReleaseMetadata({ timeoutMs });
    if (!release) {
      return createInstallResult({
        success: false,
        targetPath,
        error:
          'Failed to fetch Ether release metadata from GitHub Releases API (offline or rate-limited). ' +
          formatEtherInstallGuidance()
      });
    }
    const version = bareVersion(release.tag_name || release.name);
    if (!version) {
      return createInstallResult({
        success: false,
        targetPath,
        error: 'Ether release tag was missing or unparseable in GitHub response.'
      });
    }
    if (!isEtherVersionSupported(version, ETHER_MIN_VERSION)) {
      return createInstallResult({
        success: false,
        version,
        targetPath,
        error: `Ether release v${version} is older than the required >= v${ETHER_MIN_VERSION}.`
      });
    }

    const assets = release.assets ?? [];
    const asset = selectBinaryAsset(assets, this.platform, this.arch);
    if (!asset) {
      return createInstallResult({
        success: false,
        version,
        targetPath,
        error: formatEtherInstallGuidance(
          `Ether release v${version} has no binary asset matching ${this.platform}-${archTriple(this.arch)} ` +
            `(expected ${ETHER_BINARY_NAME}-${this.platform}-${archTriple(this.arch)} or an archive).`
        )
      });
    }

    const checksumAsset = selectChecksumAsset(assets);
    if (!checksumAsset) {
      return createInstallResult({
        success: false,
        version,
        targetPath,
        error: formatEtherInstallGuidance(
          `Ether release v${version} publishes no checksum asset for ${asset.name}; refusing an unverified install.`
        )
      });
    }

    const checksumText = await this.fetchText(checksumAsset.browser_download_url, timeoutMs);
    if (checksumText === null) {
      return createInstallResult({
        success: false,
        version,
        targetPath,
        error: `Failed to download Ether checksum asset '${checksumAsset.name}'.`
      });
    }
    const expected = expectedChecksumFor(checksumText, asset.name);
    if (!expected) {
      return createInstallResult({
        success: false,
        version,
        targetPath,
        error: `Ether checksum asset '${checksumAsset.name}' has no SHA-256 entry for '${asset.name}'.`
      });
    }

    const bytes = await this.fetchBytes(asset.browser_download_url, timeoutMs);
    if (bytes === null) {
      return createInstallResult({
        success: false,
        version,
        targetPath,
        error: `Failed to download Ether asset '${asset.name}'.`
      });
    }
    const actual = sha256Hex(bytes);
    if (actual !== expected) {
      return createInstallResult({
        success: false,
        version,
        targetPath,
        error:
          `Checksum mismatch for Ether asset '${asset.name}': expected ${expected}, got ${actual}. ` +
          'Refusing to install; no binary was written.'
      });
    }

    let binaryBytes: Buffer;
    if (isArchiveName(asset.name)) {
      const extracted = await this.extractArchive(asset.name, bytes, timeoutMs);
      if (!extracted) {
        return createInstallResult({
          success: false,
          version,
          targetPath,
          error: `Failed to extract Ether archive '${asset.name}'.`
        });
      }
      binaryBytes = extracted;
    } else {
      binaryBytes = bytes;
    }

    this.writeBinary(targetPath, binaryBytes);
    this.writeCache({
      latestVersion: version,
      lastCheckedAt: Date.now(),
      releaseUrl: release.html_url,
      downloadUrl: asset.browser_download_url
    });
    return createInstallResult({ success: true, version, targetPath });
  }

  private writeBinary(targetPath: string, bytes: Buffer): void {
    const dir = path.dirname(targetPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(targetPath, bytes, { mode: ETHER_EXECUTABLE_PERMISSIONS });
    try {
      fs.chmodSync(targetPath, ETHER_EXECUTABLE_PERMISSIONS);
    } catch {
      // Non-fatal on platforms that cannot chmod.
    }
  }

  private async verifyBinaryVersion(binaryPath: string): Promise<string | null> {
    try {
      const result = await this.commandExecutor.execute(binaryPath, {
        args: ['--version'],
        timeoutMs: 5000
      });
      return parseEtherVersionOutput((result.stdout || result.stderr || '').trim());
    } catch {
      return null;
    }
  }

  private async extractArchive(
    assetName: string,
    bytes: Buffer,
    timeoutMs: number
  ): Promise<Buffer | null> {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codeloop-ether-install-'));
    try {
      const archivePath = path.join(tempDir, assetName);
      fs.writeFileSync(archivePath, bytes);
      const extractDir = path.join(tempDir, 'extract');
      fs.mkdirSync(extractDir, { recursive: true });
      let command: string;
      let args: string[];
      if (/\.tar\.gz$/i.test(assetName)) {
        command = 'tar';
        args = ['-xzf', archivePath, '-C', extractDir];
      } else if (/\.tar\.xz$/i.test(assetName)) {
        command = 'tar';
        args = ['-xJf', archivePath, '-C', extractDir];
      } else {
        command = 'unzip';
        args = ['-o', archivePath, '-d', extractDir];
      }
      const result = await this.commandExecutor.execute(command, {
        args,
        cwd: tempDir,
        timeoutMs
      });
      if (result.exitCode !== 0 || result.timedOut) return null;
      const binaryName = this.platform === 'win32' ? `${ETHER_BINARY_NAME}.exe` : ETHER_BINARY_NAME;
      const found = findFileNamed(extractDir, binaryName);
      if (!found) return null;
      return fs.readFileSync(found);
    } catch {
      return null;
    } finally {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // Best effort cleanup.
      }
    }
  }

  private async fetchText(url: string, timeoutMs: number): Promise<string | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await this.fetcher(url, {
        signal: controller.signal,
        headers: { 'User-Agent': this.userAgent }
      });
      if (!res.ok) return null;
      return await res.text();
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private async fetchBytes(url: string, timeoutMs: number): Promise<Buffer | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await this.fetcher(url, {
        signal: controller.signal,
        headers: { 'User-Agent': this.userAgent }
      });
      if (!res.ok) return null;
      const ab = await res.arrayBuffer();
      return Buffer.from(ab);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}
