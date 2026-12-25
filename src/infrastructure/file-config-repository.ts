/**
 * codeloop - FileConfigRepository Infrastructure Adapter
 *
 * Implements ConfigRepository with hierarchical configuration resolution and model routing.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import {
  ConfigRepository,
  CodeLoopConfig,
  ConfigLoadOptions,
  VerificationConfig,
  WorkspaceConfig
} from '../ports';
import {
  ModelTierName,
  MODEL_TIERS,
  SubagentRoleName,
  ROLE_PLANNER,
  ROLE_IMPLEMENTER,
  ROLE_GATE,
  ROLE_REVIEWER,
  ROLE_INGESTER,
  TIER_PRO,
  TIER_INHERIT,
  TIER_FLASH_LITE,
  TIER_FLASH,
  STATIC_MODELS,
  DEFAULT_GATE_TIMEOUT_SECONDS,
  ConfigResolutionError,
  DEFAULT_CB_MAX_TURNS_PER_SUBAGENT,
  DEFAULT_CB_MAX_GATE_RETRIES,
  DEFAULT_CB_MAX_CONCURRENT_SUBAGENTS,
  DEFAULT_CB_MAX_WALL_CLOCK_DURATION_SECONDS,
  DEFAULT_CB_TOKEN_BUDGET_THRESHOLD,
  DEFAULT_CB_LEASE_TTL_SECONDS,
  DEFAULT_CB_MAX_LEASE_ABANDONS,
  CB_ACTION_PAUSE_FOR_HUMAN,
  CB_ACTIONS,
  ValidationError,
  DEFAULT_OPENCODE_MODEL,
  isRunnerType,
  TRIAGE_REQUIRE_APPROVAL_DEFAULT,
  TRIAGE_REQUIRE_APPROVAL_MODES,
  DEFAULT_CI_REQUIRED_ONLY,
  DEFAULT_CI_INTERVAL_SECONDS,
  DEFAULT_CI_GRACE_SECONDS,
  DEFAULT_CI_TIMEOUT_SECONDS,
  ETHER_MIN_VERSION,
  validateRunnerRouting,
  resolveRunnerRoute as resolveConfiguredRunnerRoute,
  resolveEffectiveRoutingRole,
  ResolvedRunnerRoute,
  INGEST_SOURCE_NAME_PATTERN,
  parseReadOnlyIngestCommand,
  validateWorkspaceConfigIdentity,
  resolveSwarmExecutionConfig,
  DEFAULT_VISUAL_PARITY_THRESHOLD,
  DEFAULT_VISUAL_PARITY_BASELINE_DIR,
  DEFAULT_VISUAL_PARITY_CAPTURE_COMMAND,
  DEFAULT_VISUAL_PARITY_CAPTURE_TIMEOUT_SECONDS,
  isSafeRelativeVisualParityPath
} from '../domain';

const DEFAULT_PHASE_EXECUTION = resolveSwarmExecutionConfig({});

export const DEFAULT_CONFIG: CodeLoopConfig = Object.freeze({
  runner: 'auto',
  opencode: Object.freeze({
    model: DEFAULT_OPENCODE_MODEL
  }),
  models: Object.freeze({
    [ROLE_PLANNER]: TIER_PRO,
    [ROLE_IMPLEMENTER]: TIER_INHERIT,
    [ROLE_GATE]: TIER_FLASH_LITE,
    [ROLE_REVIEWER]: TIER_FLASH,
    [ROLE_INGESTER]: TIER_FLASH
  }),
  options: Object.freeze({
    commitAfter: false,
    gateTimeoutSeconds: DEFAULT_GATE_TIMEOUT_SECONDS,
    autoApproveInYolo: true,
    enableMcpInPlanner: true
  }),
  circuitBreakers: Object.freeze({
    maxTurnsPerSubagent: DEFAULT_CB_MAX_TURNS_PER_SUBAGENT,
    maxGateRetries: DEFAULT_CB_MAX_GATE_RETRIES,
    maxConcurrentSubagents: DEFAULT_CB_MAX_CONCURRENT_SUBAGENTS,
    maxWallClockDurationSeconds: DEFAULT_CB_MAX_WALL_CLOCK_DURATION_SECONDS,
    tokenBudgetThreshold: DEFAULT_CB_TOKEN_BUDGET_THRESHOLD,
    leaseTtlSeconds: DEFAULT_CB_LEASE_TTL_SECONDS,
    maxLeaseAbandons: DEFAULT_CB_MAX_LEASE_ABANDONS,
    actionOnTrip: CB_ACTION_PAUSE_FOR_HUMAN
  }),
  triage: Object.freeze({ requireApproval: TRIAGE_REQUIRE_APPROVAL_DEFAULT }),
  ci: Object.freeze({
    requiredOnly: DEFAULT_CI_REQUIRED_ONLY,
    intervalSeconds: DEFAULT_CI_INTERVAL_SECONDS,
    graceSeconds: DEFAULT_CI_GRACE_SECONDS,
    timeoutSeconds: DEFAULT_CI_TIMEOUT_SECONDS
  }),
  sandbox: Object.freeze({
    ether: Object.freeze({
      enabled: true,
      required: false,
      minVersion: ETHER_MIN_VERSION,
      gateHook: true,
      teardown: true,
      cloudSignals: true
    })
  }),
  visualParity: Object.freeze({
    enabled: true,
    threshold: DEFAULT_VISUAL_PARITY_THRESHOLD,
    baselineDir: DEFAULT_VISUAL_PARITY_BASELINE_DIR,
    captureCommand: DEFAULT_VISUAL_PARITY_CAPTURE_COMMAND,
    captureTimeoutSeconds: DEFAULT_VISUAL_PARITY_CAPTURE_TIMEOUT_SECONDS
  }),
  ingest: Object.freeze({ enabled: false, sources: Object.freeze([]) }),
  phase: Object.freeze({
    execution: DEFAULT_PHASE_EXECUTION
  })
});

export function deepMerge<T extends Record<string, unknown>>(target: T, source: unknown): T {
  const output: Record<string, unknown> = { ...target };
  if (!source || typeof source !== 'object') {
    return output as T;
  }

  const srcObj = source as Record<string, unknown>;
  for (const key of Object.keys(srcObj)) {
    const srcVal = srcObj[key];
    const targetVal = output[key];

    if (
      srcVal !== null &&
      typeof srcVal === 'object' &&
      !Array.isArray(srcVal) &&
      targetVal !== null &&
      typeof targetVal === 'object' &&
      !Array.isArray(targetVal)
    ) {
      output[key] = deepMerge(
        targetVal as Record<string, unknown>,
        srcVal as Record<string, unknown>
      );
    } else if (srcVal !== undefined) {
      output[key] = srcVal;
    }
  }

  return output as T;
}

export class FileConfigRepository implements ConfigRepository {
  private readonly defaultPluginConfigPath: string;

  constructor(options: { defaultPluginConfigPath?: string } = {}) {
    this.defaultPluginConfigPath =
      options.defaultPluginConfigPath ||
      path.resolve(__dirname, '..', '..', 'config.default.json');
  }

  public loadConfig(options: ConfigLoadOptions & { workspaceDir?: string } = {}): CodeLoopConfig {
    let resolved: CodeLoopConfig = {
      models: { ...DEFAULT_CONFIG.models },
      options: { ...DEFAULT_CONFIG.options }
    };

    // 1. Plugin default config file
    if (fs.existsSync(this.defaultPluginConfigPath)) {
      try {
        const raw = fs.readFileSync(this.defaultPluginConfigPath, 'utf8');
        const parsed = JSON.parse(raw);
        resolved = deepMerge(resolved as unknown as Record<string, unknown>, parsed) as unknown as CodeLoopConfig;
      } catch {
        // Fall back to embedded DEFAULT_CONFIG
      }
    }

    // 2. Global user configuration (~/.gemini/config/agyloop.json or ~/.gemini/config/codeloop.json)
    const globalCandidates = [
      path.join(os.homedir(), '.gemini', 'config', 'agyloop.json'),
      path.join(os.homedir(), '.gemini', 'config', 'codeloop.json')
    ];
    for (const globalPath of globalCandidates) {
      if (fs.existsSync(globalPath)) {
        try {
          const raw = fs.readFileSync(globalPath, 'utf8');
          resolved = deepMerge(resolved as unknown as Record<string, unknown>, JSON.parse(raw)) as unknown as CodeLoopConfig;
          break;
        } catch {
          // Ignore read error
        }
      }
    }

    // 3. Workspace configuration (.agyloop.json, .codeloop.json, .agyloop/config.json, .codeloop/config.json)
    // #333: resolve from anywhere inside the checkout — a nested subdirectory or
    // a linked worktree must see the same workspace config the root does. The
    // walk is bounded by the checkout root, so a config in `/tmp` or `$HOME` can
    // never leak into a run.
    const cwd = options.workspaceDir || options.cwd || process.cwd();
    const wsCandidates = this.workspaceConfigCandidates(cwd);

    for (const wsPath of wsCandidates) {
      if (fs.existsSync(wsPath)) {
        try {
          const raw = fs.readFileSync(wsPath, 'utf8');
          resolved = deepMerge(resolved as unknown as Record<string, unknown>, JSON.parse(raw)) as unknown as CodeLoopConfig;
          break;
        } catch {
          // Ignore read error
        }
      }
    }

    // 4. Custom configuration path if provided (--config <path>)
    if (options.customPath) {
      const resolvedCustomPath = path.isAbsolute(options.customPath)
        ? options.customPath
        : path.resolve(cwd, options.customPath);

      if (!fs.existsSync(resolvedCustomPath)) {
        throw new ConfigResolutionError(
          options.customPath,
          `Custom config file not found: ${resolvedCustomPath}`
        );
      }

      try {
        const raw = fs.readFileSync(resolvedCustomPath, 'utf8');
        resolved = deepMerge(resolved as unknown as Record<string, unknown>, JSON.parse(raw)) as unknown as CodeLoopConfig;
      } catch (err: unknown) {
        if (err instanceof ConfigResolutionError || err instanceof ValidationError) {
          throw err;
        }
        throw new ConfigResolutionError(
          options.customPath,
          `Failed to parse custom config file: ${resolvedCustomPath}`,
          { cause: err instanceof Error ? err.message : String(err) }
        );
      }
    }

    // Apply environment variable and option overrides
    let runner = resolved.runner || DEFAULT_CONFIG.runner || 'auto';
    const envRunner = process.env.CODELOOP_RUNNER;
    if (envRunner) {
      const normalizedEnv = envRunner.toLowerCase().trim();
      if (isRunnerType(normalizedEnv)) {
        runner = normalizedEnv;
      }
    }

    const opencodeModel =
      options.model ||
      process.env.OPENCODE_MODEL ||
      resolved.opencode?.model ||
      DEFAULT_CONFIG.opencode?.model ||
      DEFAULT_OPENCODE_MODEL;

    const phase = this.validateAndNormalizePhase(
      (resolved as { readonly phase?: unknown }).phase,
      resolved.circuitBreakers
    );

    resolved = {
      ...resolved,
      runner,
      opencode: {
        ...(resolved.opencode || {}),
        model: opencodeModel
      },
      circuitBreakers: {
        ...DEFAULT_CONFIG.circuitBreakers,
        ...(resolved.circuitBreakers || {})
      },
      triage: { ...DEFAULT_CONFIG.triage, ...(resolved.triage || {}) },
      ci: { ...DEFAULT_CONFIG.ci, ...(resolved.ci || {}) },
      sandbox: {
        ...DEFAULT_CONFIG.sandbox,
        ...(resolved.sandbox || {}),
        ether: {
          ...DEFAULT_CONFIG.sandbox?.ether,
          ...(resolved.sandbox?.ether || {})
        }
      },
      ingest: {
        ...DEFAULT_CONFIG.ingest,
        ...(resolved.ingest || {})
      },
      visualParity: {
        ...DEFAULT_CONFIG.visualParity,
        ...(resolved.visualParity || {})
      },
      phase
    };

    this.validateCircuitBreakers(resolved.circuitBreakers);
    this.validateTriageConfig(resolved.triage);
    this.validateCiConfig(resolved.ci);
    this.validateSandboxConfig(resolved.sandbox);
    this.validateVisualParityConfig(resolved.visualParity);
    this.validateIngestConfig(resolved.ingest);
    validateRunnerRouting(resolved.routing);

    if (resolved.workspace !== undefined) {
      resolved = {
        ...resolved,
        workspace: this.validateAndNormalizeWorkspace(resolved.workspace)
      };
    }

    return resolved;
  }

  private validateAndNormalizePhase(
    rawPhase: unknown,
    circuitBreakers?: CodeLoopConfig['circuitBreakers']
  ): NonNullable<CodeLoopConfig['phase']> {
    const execution = resolveSwarmExecutionConfig({
      phase: rawPhase as { readonly execution?: unknown } | null | undefined,
      circuitBreakers: circuitBreakers ?? null
    });
    return { execution };
  }

  private validateAndNormalizeWorkspace(raw: unknown): WorkspaceConfig {
    const identity = validateWorkspaceConfigIdentity(raw);
    const rawRecord = raw as Record<string, unknown>;
    const rawPackages = Array.isArray(rawRecord.packages)
      ? (rawRecord.packages as readonly unknown[])
      : [];

    return {
      defaultPackage: identity.defaultPackage,
      packages: identity.packages.map((pkg, index) => {
        const rawPkg =
          rawPackages[index] && typeof rawPackages[index] === 'object'
            ? (rawPackages[index] as Record<string, unknown>)
            : {};
        let verification: VerificationConfig | undefined;
        if ('verification' in rawPkg && rawPkg.verification !== undefined) {
          this.validatePackageVerification(
            rawPkg.verification,
            `workspace.packages[${index}].verification`
          );
          verification = rawPkg.verification as VerificationConfig;
        }
        return {
          name: pkg.name,
          path: pkg.path,
          ...(pkg.collectorBranch ? { collectorBranch: pkg.collectorBranch } : {}),
          ...(verification !== undefined ? { verification } : {})
        };
      })
    };
  }

  private validatePackageVerification(raw: unknown, prefix: string): void {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new ValidationError(prefix, raw, 'Package verification must be a plain object.');
    }
    const verification = raw as Record<string, unknown>;
    for (const key of ['gates', 'fastCheck'] as const) {
      if (!(key in verification) || verification[key] === undefined) continue;
      const list = verification[key];
      if (!Array.isArray(list)) {
        throw new ValidationError(`${prefix}.${key}`, list, `${key} must be an array.`);
      }
      for (let index = 0; index < list.length; index += 1) {
        const entry = list[index];
        if (typeof entry === 'string') {
          if (!entry.trim()) {
            throw new ValidationError(
              `${prefix}.${key}[${index}]`,
              entry,
              'Each verification command must be a non-empty string or an object with a non-empty command.'
            );
          }
          continue;
        }
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
          throw new ValidationError(
            `${prefix}.${key}[${index}]`,
            entry,
            'Each verification command must be a non-empty string or an object with a non-empty command.'
          );
        }
        const command = (entry as Record<string, unknown>).command;
        if (typeof command !== 'string' || !command.trim()) {
          throw new ValidationError(
            `${prefix}.${key}[${index}].command`,
            command,
            'Verification command must be a non-empty string.'
          );
        }
      }
    }

    if ('smoke' in verification && verification.smoke !== undefined) {
      const smoke = verification.smoke;
      if (!smoke || typeof smoke !== 'object' || Array.isArray(smoke)) {
        throw new ValidationError(`${prefix}.smoke`, smoke, 'smoke must be a plain object.');
      }
      const smokeRecord = smoke as Record<string, unknown>;
      for (const field of ['setup', 'teardown'] as const) {
        if (smokeRecord[field] !== undefined && typeof smokeRecord[field] !== 'string') {
          throw new ValidationError(`${prefix}.smoke.${field}`, smokeRecord[field], 'Must be a string.');
        }
      }
      if (smokeRecord.steps !== undefined) {
        if (!Array.isArray(smokeRecord.steps)) {
          throw new ValidationError(`${prefix}.smoke.steps`, smokeRecord.steps, 'steps must be an array.');
        }
        for (let index = 0; index < smokeRecord.steps.length; index += 1) {
          const step = smokeRecord.steps[index];
          if (!step || typeof step !== 'object' || Array.isArray(step)) {
            throw new ValidationError(
              `${prefix}.smoke.steps[${index}]`,
              step,
              'Each smoke step must be an object with a non-empty command.'
            );
          }
          const command = (step as Record<string, unknown>).command;
          if (typeof command !== 'string' || !command.trim()) {
            throw new ValidationError(
              `${prefix}.smoke.steps[${index}].command`,
              command,
              'Smoke step command must be a non-empty string.'
            );
          }
        }
      }
    }
  }

  public resolveRunnerRoute(
    role: string,
    config: CodeLoopConfig
  ): ResolvedRunnerRoute | null {
    const effectiveRole = resolveEffectiveRoutingRole(role);
    return resolveConfiguredRunnerRoute(role, {
      routing: config.routing,
      runner: config.runner,
      opencode: config.opencode,
      models: config.models,
      roleModel: this.resolveModel(effectiveRole, config).apiModel
    });
  }

  /**
   * Ordered workspace-config candidates for `startDir` (#333 AC2).
   *
   * Walks upward from `startDir`, testing the four recognised workspace config
   * locations per directory. The walk is bounded by the checkout root:
   *
   * - a `.git` **directory** is the checkout boundary: its directory is
   *   checked, then the walk stops;
   * - a `.git` **file** marks a linked worktree (or submodule): after checking
   *   the worktree directory, the main checkout root — resolved from the
   *   file's `gitdir:` line and its `commondir` sibling — is appended, then the
   *   walk stops.
   *
   * Nearest wins because callers merge the FIRST readable candidate. The
   * boundary rule is what stops an ancestor repository (or `/tmp`, `$HOME`)
   * from leaking a config into this run.
   */
  private workspaceConfigCandidates(startDir: string): string[] {
    const candidates: string[] = [];
    const pushFor = (dir: string): void => {
      candidates.push(
        path.join(dir, '.codeloop', 'config.json'),
        path.join(dir, '.codeloop.json'),
        path.join(dir, '.agyloop', 'config.json'),
        path.join(dir, '.agyloop.json')
      );
    };

    let dir = path.resolve(startDir);
    for (;;) {
      pushFor(dir);

      const dotGit = path.join(dir, '.git');
      let dotGitStat: fs.Stats | null;
      try {
        dotGitStat = fs.statSync(dotGit);
      } catch {
        dotGitStat = null;
      }

      if (dotGitStat) {
        if (dotGitStat.isFile()) {
          const mainRoot = this.mainCheckoutRoot(dir, dotGit);
          if (mainRoot) {
            pushFor(mainRoot);
          }
        }
        break;
      }

      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }

    return candidates;
  }

  /**
   * Resolves the main checkout root of a linked worktree from its `.git` file.
   *
   * `gitdir` is `<root>/.git/worktrees/<name>` (or `<super>/.git/modules/<name>`
   * for a submodule). `commondir` sits beside it and points at the shared git
   * directory; otherwise `dirname(dirname(gitdir))` is that directory.
   */
  private mainCheckoutRoot(worktreeDir: string, dotGitFile: string): string | null {
    try {
      const content = fs.readFileSync(dotGitFile, 'utf8');
      const match = content.match(/^gitdir:\s*(.+)$/m);
      if (!match) return null;

      const gitdir = path.resolve(worktreeDir, match[1].trim());
      const commonDirFile = path.join(gitdir, 'commondir');
      let commonDir: string;
      if (fs.existsSync(commonDirFile)) {
        commonDir = path.resolve(gitdir, fs.readFileSync(commonDirFile, 'utf8').trim());
      } else {
        commonDir = path.dirname(path.dirname(gitdir));
      }

      return path.dirname(commonDir);
    } catch {
      return null;
    }
  }

  private validateTriageConfig(triage?: CodeLoopConfig['triage']): void {
    if (
      triage?.requireApproval !== undefined &&
      !(TRIAGE_REQUIRE_APPROVAL_MODES as readonly string[]).includes(triage.requireApproval)
    ) {
      throw new ValidationError(
        'triage.requireApproval',
        triage.requireApproval,
        `Must be one of: ${TRIAGE_REQUIRE_APPROVAL_MODES.join(', ')}`
      );
    }
  }

  private validateCiConfig(ci?: CodeLoopConfig['ci']): void {
    if (!ci) return;
    if (ci.requiredOnly !== undefined && typeof ci.requiredOnly !== 'boolean') {
      throw new ValidationError('ci.requiredOnly', ci.requiredOnly, 'Must be a boolean');
    }
    for (const field of ['intervalSeconds', 'graceSeconds', 'timeoutSeconds'] as const) {
      const value = ci[field];
      if (
        value !== undefined &&
        (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)
      ) {
        throw new ValidationError(`ci.${field}`, value, 'Must be a positive number');
      }
    }
  }

  private validateSandboxConfig(sandbox?: CodeLoopConfig['sandbox']): void {
    const ether = sandbox?.ether;
    if (!ether) return;
    for (const field of ['enabled', 'required', 'gateHook', 'teardown', 'cloudSignals'] as const) {
      const value = ether[field];
      if (value !== undefined && typeof value !== 'boolean') {
        throw new ValidationError(`sandbox.ether.${field}`, value, 'Must be a boolean');
      }
    }
    if (ether.etherBinary !== undefined) {
      if (typeof ether.etherBinary !== 'string' || ether.etherBinary.trim().length === 0) {
        throw new ValidationError(
          'sandbox.ether.etherBinary',
          ether.etherBinary,
          'Must be a non-empty string path'
        );
      }
    }
    if (ether.minVersion !== undefined) {
      if (
        typeof ether.minVersion !== 'string' ||
        !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(ether.minVersion.trim())
      ) {
        throw new ValidationError(
          'sandbox.ether.minVersion',
          ether.minVersion,
          'Must be a SemVer version such as 0.1.5'
        );
      }
    }
  }

  private validateVisualParityConfig(vp?: CodeLoopConfig['visualParity']): void {
    if (!vp) return;
    if (vp.enabled !== undefined && typeof vp.enabled !== 'boolean') {
      throw new ValidationError('visualParity.enabled', vp.enabled, 'Must be a boolean');
    }
    if (
      vp.threshold !== undefined &&
      (typeof vp.threshold !== 'number' ||
        !Number.isFinite(vp.threshold) ||
        vp.threshold < 0 ||
        vp.threshold > 1)
    ) {
      throw new ValidationError(
        'visualParity.threshold',
        vp.threshold,
        'Must be a finite number in 0..1'
      );
    }
    if (
      vp.baselineDir !== undefined &&
      !isSafeRelativeVisualParityPath(vp.baselineDir)
    ) {
      throw new ValidationError(
        'visualParity.baselineDir',
        vp.baselineDir,
        'Must be a non-empty safe relative path with no traversal'
      );
    }
    if (
      vp.captureCommand !== undefined &&
      (typeof vp.captureCommand !== 'string' || vp.captureCommand.trim().length === 0)
    ) {
      throw new ValidationError(
        'visualParity.captureCommand',
        vp.captureCommand,
        'Must be a non-empty string'
      );
    }
    if (
      vp.captureTimeoutSeconds !== undefined &&
      (typeof vp.captureTimeoutSeconds !== 'number' ||
        !Number.isFinite(vp.captureTimeoutSeconds) ||
        vp.captureTimeoutSeconds <= 0)
    ) {
      throw new ValidationError(
        'visualParity.captureTimeoutSeconds',
        vp.captureTimeoutSeconds,
        'Must be a positive number'
      );
    }
  }

  private validateIngestConfig(ingest?: CodeLoopConfig['ingest']): void {
    if (!ingest) return;
    if (ingest.enabled !== undefined && typeof ingest.enabled !== 'boolean') {
      throw new ValidationError('ingest.enabled', ingest.enabled, 'Must be a boolean');
    }
    if (ingest.sources !== undefined && !Array.isArray(ingest.sources)) {
      throw new ValidationError('ingest.sources', ingest.sources, 'Must be an array of ingest sources');
    }
    const seenNames = new Set<string>();
    const sources = ingest.sources ?? [];
    for (let index = 0; index < sources.length; index += 1) {
      const raw = sources[index] as unknown;
      const prefix = `ingest.sources[${index}]`;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new ValidationError(prefix, raw, 'Each ingest source must be a plain object');
      }
      const source = raw as Record<string, unknown>;
      if (typeof source.name !== 'string' || !INGEST_SOURCE_NAME_PATTERN.test(source.name)) {
        throw new ValidationError(
          `${prefix}.name`,
          source.name,
          'Source name must match ^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$'
        );
      }
      const folded = source.name.toLowerCase();
      if (seenNames.has(folded)) {
        throw new ValidationError(
          `${prefix}.name`,
          source.name,
          `Duplicate ingest source name '${source.name}' (names are case-insensitive)`
        );
      }
      seenNames.add(folded);
      if (source.type !== 'mcp' && source.type !== 'cli') {
        throw new ValidationError(`${prefix}.type`, source.type, "Must be 'mcp' or 'cli'");
      }
      if (typeof source.prompt !== 'string' || source.prompt.trim().length === 0) {
        throw new ValidationError(`${prefix}.prompt`, source.prompt, 'Prompt must be a non-empty string');
      }
      if (source.type === 'mcp') {
        if (typeof source.server !== 'string' || source.server.trim().length === 0) {
          throw new ValidationError(`${prefix}.server`, source.server, 'MCP ingest source requires a non-empty server');
        }
        if (source.resources !== undefined) {
          if (!Array.isArray(source.resources)) {
            throw new ValidationError(`${prefix}.resources`, source.resources, 'resources must be an array of strings');
          }
          for (let ri = 0; ri < source.resources.length; ri += 1) {
            const resource = source.resources[ri];
            if (typeof resource !== 'string' || resource.trim().length === 0) {
              throw new ValidationError(
                `${prefix}.resources[${ri}]`,
                resource,
                'Each resource must be a non-empty string'
              );
            }
          }
        }
      } else {
        if (typeof source.command !== 'string' || source.command.trim().length === 0) {
          throw new ValidationError(`${prefix}.command`, source.command, 'CLI ingest source requires a non-empty command');
        }
        const parsed = parseReadOnlyIngestCommand(source.command);
        if (!parsed.ok) {
          throw new ValidationError(`${prefix}.command`, source.command, parsed.reason);
        }
        if (
          source.timeoutSeconds !== undefined &&
          (typeof source.timeoutSeconds !== 'number' ||
            !Number.isFinite(source.timeoutSeconds) ||
            source.timeoutSeconds <= 0)
        ) {
          throw new ValidationError(`${prefix}.timeoutSeconds`, source.timeoutSeconds, 'Must be a positive number');
        }
        if (
          source.maxOutputBytes !== undefined &&
          (typeof source.maxOutputBytes !== 'number' ||
            !Number.isSafeInteger(source.maxOutputBytes) ||
            source.maxOutputBytes <= 0)
        ) {
          throw new ValidationError(
            `${prefix}.maxOutputBytes`,
            source.maxOutputBytes,
            'Must be a positive safe integer'
          );
        }
      }
    }
  }

  private validateCircuitBreakers(cb?: CodeLoopConfig['circuitBreakers']): void {
    if (!cb) return;

    if (cb.maxTurnsPerSubagent !== undefined && (typeof cb.maxTurnsPerSubagent !== 'number' || cb.maxTurnsPerSubagent <= 0)) {
      throw new ValidationError('circuitBreakers.maxTurnsPerSubagent', cb.maxTurnsPerSubagent, 'Must be a positive number');
    }
    if (cb.maxGateRetries !== undefined && (typeof cb.maxGateRetries !== 'number' || cb.maxGateRetries < 0)) {
      throw new ValidationError('circuitBreakers.maxGateRetries', cb.maxGateRetries, 'Must be a non-negative number');
    }
    if (cb.maxConcurrentSubagents !== undefined && (typeof cb.maxConcurrentSubagents !== 'number' || cb.maxConcurrentSubagents <= 0)) {
      throw new ValidationError('circuitBreakers.maxConcurrentSubagents', cb.maxConcurrentSubagents, 'Must be a positive number');
    }
    if (cb.maxWallClockDurationSeconds !== undefined && (typeof cb.maxWallClockDurationSeconds !== 'number' || cb.maxWallClockDurationSeconds <= 0)) {
      throw new ValidationError('circuitBreakers.maxWallClockDurationSeconds', cb.maxWallClockDurationSeconds, 'Must be a positive number');
    }
    if (cb.tokenBudgetThreshold !== undefined && (typeof cb.tokenBudgetThreshold !== 'number' || cb.tokenBudgetThreshold <= 0)) {
      throw new ValidationError('circuitBreakers.tokenBudgetThreshold', cb.tokenBudgetThreshold, 'Must be a positive number');
    }
    if (
      cb.leaseTtlSeconds !== undefined &&
      (typeof cb.leaseTtlSeconds !== 'number' ||
        !Number.isFinite(cb.leaseTtlSeconds) ||
        cb.leaseTtlSeconds <= 0)
    ) {
      throw new ValidationError('circuitBreakers.leaseTtlSeconds', cb.leaseTtlSeconds, 'Must be a positive number');
    }
    if (
      cb.maxLeaseAbandons !== undefined &&
      (typeof cb.maxLeaseAbandons !== 'number' ||
        !Number.isFinite(cb.maxLeaseAbandons) ||
        cb.maxLeaseAbandons <= 0)
    ) {
      throw new ValidationError('circuitBreakers.maxLeaseAbandons', cb.maxLeaseAbandons, 'Must be a positive number');
    }
    if (cb.actionOnTrip !== undefined) {
      const allowedActions = Object.values(CB_ACTIONS);
      if (!(allowedActions as readonly string[]).includes(cb.actionOnTrip)) {
        throw new ValidationError('circuitBreakers.actionOnTrip', cb.actionOnTrip, `Must be one of: ${allowedActions.join(', ')}`);
      }
    }
  }

  public mapModelToTier(inputModel: string): ModelTierName {
    if (!inputModel || typeof inputModel !== 'string') {
      return TIER_INHERIT;
    }

    let norm = inputModel.toLowerCase().trim();
    if (norm.startsWith('models/')) {
      norm = norm.substring(7);
    }

    // Check direct tier matches
    if (norm === TIER_PRO) return TIER_PRO;
    if (norm === TIER_FLASH) return TIER_FLASH;
    if (norm === TIER_FLASH_LITE) return TIER_FLASH_LITE;
    if (norm === TIER_INHERIT) return TIER_INHERIT;

    // Check candidate lists
    for (const [tier, meta] of Object.entries(STATIC_MODELS)) {
      if (meta.candidates.includes(norm as never)) {
        return tier as ModelTierName;
      }
    }

    // Fallback heuristic by string matching
    if (norm.includes('flash-lite')) return TIER_FLASH_LITE;
    if (norm.includes('flash')) return TIER_FLASH;
    if (norm.includes('pro')) return TIER_PRO;

    return TIER_INHERIT;
  }

  public resolveModel(
    role: SubagentRoleName | string,
    config: CodeLoopConfig
  ): {
    role: string;
    configured: string;
    tier: ModelTierName;
    apiModel: string;
  } {
    const rawConfigured =
      (config.models && config.models[role]) || DEFAULT_CONFIG.models[role] || TIER_INHERIT;
    const tier = this.mapModelToTier(rawConfigured);
    const isDirectTier = (MODEL_TIERS as readonly string[]).includes(
      rawConfigured.toLowerCase().trim()
    );
    const apiModel = isDirectTier
      ? STATIC_MODELS[tier]?.default || rawConfigured
      : rawConfigured;

    return {
      role,
      configured: rawConfigured,
      tier,
      apiModel
    };
  }
}
