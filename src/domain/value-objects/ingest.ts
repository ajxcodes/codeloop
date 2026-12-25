/**
 * codeloop - Inbound Context Ingest Domain Contract (issue #609)
 *
 * Pure, I/O-free types and helpers for the optional INGEST stage. Ingest is
 * strictly read-only context distillation: it never mutates the repository or
 * VCS state, and every helper here is deterministic and filesystem-free.
 */

export type IngestSourceType = 'mcp' | 'cli';

export type IngestSourceStatus = 'PENDING' | 'COMPLETED' | 'FAILED' | 'SKIPPED';

export interface IngestMcpSourceConfig {
  readonly name: string;
  readonly type: 'mcp';
  readonly server: string;
  readonly prompt: string;
  readonly resources?: readonly string[];
}

export interface IngestCliSourceConfig {
  readonly name: string;
  readonly type: 'cli';
  readonly command: string;
  readonly prompt: string;
  readonly timeoutSeconds?: number;
  readonly maxOutputBytes?: number;
}

export type IngestSourceConfig = IngestMcpSourceConfig | IngestCliSourceConfig;

export interface IngestConfig {
  readonly enabled?: boolean;
  readonly sources?: readonly IngestSourceConfig[];
}

export interface IngestSourceRecord {
  readonly name: string;
  readonly type: IngestSourceType;
  readonly status: IngestSourceStatus;
  readonly digestPath: string | null;
  readonly error: string | null;
  readonly updatedAt: string;
}

export const INGEST_SOURCE_STATUSES = Object.freeze([
  'PENDING',
  'COMPLETED',
  'FAILED',
  'SKIPPED'
] as const);

export const INGEST_TERMINAL_STATUSES = Object.freeze(['COMPLETED', 'SKIPPED'] as const);

export const INGEST_DIGEST_MARKER = 'INGEST_DIGEST:' as const;

export const INGEST_SOURCE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function isIngestActive(
  config: { readonly ingest?: IngestConfig } | null | undefined,
  options: { readonly noIngest?: boolean } = {}
): boolean {
  if (options.noIngest === true) return false;
  if (!config || !config.ingest) return false;
  if (config.ingest.enabled !== true) return false;
  return Array.isArray(config.ingest.sources) && config.ingest.sources.length > 0;
}

export function resolveEffectiveMcpInPlanner(
  config:
    | {
        readonly options?: { readonly enableMcpInPlanner?: boolean };
        readonly ingest?: IngestConfig;
      }
    | null
    | undefined
): boolean {
  if (isIngestActive(config)) return false;
  if (!config || !config.options) return true;
  return config.options.enableMcpInPlanner !== false;
}

export function ingestSourceRoleName(
  source: Pick<IngestSourceConfig, 'name' | 'type'>
): string {
  return `ingest:${source.type}:${source.name}`;
}

export function parseIngestRole(
  role: string
): { readonly type: IngestSourceType; readonly name: string } | null {
  if (typeof role !== 'string') return null;
  const match = role.match(/^ingest:(mcp|cli):([A-Za-z0-9][A-Za-z0-9_-]{0,63})$/);
  if (!match) return null;
  return { type: match[1] as IngestSourceType, name: match[2] };
}

export type ParseReadOnlyCommandResult =
  | { readonly ok: true; readonly argv: readonly string[] }
  | { readonly ok: false; readonly reason: string };

const MUTATION_PROGRAMS = new Set([
  'rm',
  'mv',
  'cp',
  'tee',
  'touch',
  'chmod',
  'chown',
  'dd',
  'truncate',
  'sh',
  'bash',
  'zsh',
  'fish',
  'env',
  'sudo',
  'xargs'
]);

const GIT_MUTATION_SUBCOMMANDS = new Set([
  'push',
  'commit',
  'reset',
  'checkout',
  'switch',
  'merge',
  'rebase',
  'add',
  'rm',
  'mv',
  'apply',
  'clean',
  'stash',
  'init',
  'clone',
  'fetch',
  'pull',
  'restore',
  'cherry-pick',
  'revert',
  'am',
  'bisect',
  'gc',
  'prune'
]);

const GH_MUTATION_VERBS = new Set([
  'create',
  'edit',
  'delete',
  'close',
  'reopen',
  'merge',
  'comment',
  'review',
  'checkout',
  'upload',
  'set',
  'remove',
  'rerun',
  'cancel',
  'enable',
  'disable',
  'transfer',
  'pin',
  'unpin',
  'lock',
  'unlock',
  'apply',
  'patch',
  'add',
  'rename',
  'clone',
  'fork'
]);

const KUBECTL_MUTATION_SUBCOMMANDS = new Set([
  'delete',
  'apply',
  'exec',
  'patch',
  'create',
  'edit',
  'scale',
  'rollout',
  'replace',
  'drain',
  'cordon',
  'uncordon',
  'taint',
  'label',
  'annotate',
  'set',
  'run',
  'expose',
  'autoscale',
  'cp',
  'attach'
]);

const SENTRY_MUTATION_TOKENS = new Set([
  'delete',
  'remove',
  'rm',
  'create',
  'new',
  'update',
  'edit',
  'set-commits',
  'finalize',
  'deploy',
  'uploads',
  'upload',
  'resolve',
  'ignore',
  'assign',
  'merge'
]);

const ACLI_MUTATION_TOKENS = new Set([
  'create',
  'edit',
  'delete',
  'transition',
  'comment',
  'assign',
  'update',
  'remove',
  'close',
  'reopen',
  'move',
  'link',
  'unlink',
  'archive'
]);

function shellMetacharReason(token: string): string | null {
  // Any backtick or command substitution is rejected in ANY position.
  if (token.includes('`')) return 'command contains a backtick (shell command substitution is forbidden)';
  if (token.includes('$(')) return 'command contains $(...) command substitution';
  if (/[\r\n]/.test(token)) return 'command contains a newline';
  return null;
}

function tokenizeCommand(
  command: string
): { readonly ok: true; readonly tokens: string[] } | { readonly ok: false; readonly reason: string } {
  const globalReason = shellMetacharReason(command);
  if (globalReason) return { ok: false, reason: globalReason };
  if (typeof command !== 'string' || command.trim().length === 0) {
    return { ok: false, reason: 'command must be a non-empty string' };
  }

  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let hasToken = false;

  const finishToken = (): void => {
    if (hasToken) {
      tokens.push(current);
      current = '';
      hasToken = false;
    }
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === "'") {
      quote = "'";
      hasToken = true;
      continue;
    }
    if (ch === '"') {
      quote = '"';
      hasToken = true;
      continue;
    }
    if (ch === ';' || ch === '&' || ch === '|' || ch === '>' || ch === '<' || ch === '(' || ch === ')' || ch === '$') {
      return { ok: false, reason: `unquoted shell metacharacter '${ch}' is forbidden` };
    }
    if (/\s/.test(ch)) {
      finishToken();
      continue;
    }
    current += ch;
    hasToken = true;
  }

  if (quote !== null) {
    return { ok: false, reason: 'unterminated quote in command' };
  }
  finishToken();

  if (tokens.length === 0 || tokens[0].length === 0) {
    return { ok: false, reason: 'command must name an executable' };
  }
  return { ok: true, tokens };
}

function programBasename(program: string): string {
  const normalized = program.replace(/\\/g, '/');
  const parts = normalized.split('/');
  return (parts[parts.length - 1] || normalized).toLowerCase();
}

function validateReadOnlyArgv(argv: readonly string[]): string | null {
  const program = programBasename(argv[0]);
  if (MUTATION_PROGRAMS.has(program)) {
    return `program '${program}' is not read-only`;
  }
  const args = argv.slice(1);

  if (program === 'git') {
    let subcommand: string | null = null;
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i];
      if (arg === '-C' || arg === '-c' || arg === '--git-dir' || arg === '--work-tree' || arg === '--namespace') {
        i += 1;
        continue;
      }
      if (arg.startsWith('-')) continue;
      subcommand = arg.toLowerCase();
      break;
    }
    if (subcommand && GIT_MUTATION_SUBCOMMANDS.has(subcommand)) {
      return `git ${subcommand} is a mutating command and is forbidden for ingest`;
    }
    if (args.some((arg) => arg.toLowerCase() === 'tag')) {
      if (args.some((arg) => arg === '-d' || arg === '-D' || arg === '--delete')) {
        return 'git tag deletion is forbidden for ingest';
      }
      const tagIndex = args.findIndex((arg) => arg.toLowerCase() === 'tag');
      const trailing = args.slice(tagIndex + 1).filter((arg) => !arg.startsWith('-'));
      if (trailing.length > 0) {
        return 'git tag creation is forbidden for ingest';
      }
    }
    if (args.some((arg) => arg.toLowerCase() === 'branch')) {
      const branchIndex = args.findIndex((arg) => arg.toLowerCase() === 'branch');
      const trailing = args.slice(branchIndex + 1);
      if (trailing.some((arg) => /^-[A-Za-z]*[dD]/.test(arg) || arg === '--delete')) {
        return 'git branch deletion is forbidden for ingest';
      }
      if (trailing.some((arg) => !arg.startsWith('-'))) {
        return 'git branch creation is forbidden for ingest';
      }
    }
    return null;
  }

  if (program === 'gh') {
    const firstIndex = args.findIndex((arg) => !arg.startsWith('-'));
    if (firstIndex === -1) return null;
    const noun = args[firstIndex].toLowerCase();
    const rest = args.slice(firstIndex + 1);
    const secondIndex = rest.findIndex((arg) => !arg.startsWith('-'));
    const verb = secondIndex === -1 ? null : rest[secondIndex].toLowerCase();

    if (noun === 'api') {
      for (let i = 0; i < rest.length; i += 1) {
        const arg = rest[i];
        if (arg === '-X' || arg === '--method') {
          const method = (rest[i + 1] ?? '').toUpperCase();
          if (method !== 'GET') return `gh api with non-GET method '${method}' is forbidden for ingest`;
          i += 1;
          continue;
        }
        if (arg.startsWith('--method=')) {
          const method = arg.slice('--method='.length).toUpperCase();
          if (method !== 'GET') return `gh api with non-GET method '${method}' is forbidden for ingest`;
          continue;
        }
        if (arg.startsWith('-X') && arg.length > 2) {
          const method = arg.slice(2).toUpperCase();
          if (method !== 'GET') return `gh api with non-GET method '${method}' is forbidden for ingest`;
          continue;
        }
        if (
          arg === '-f' ||
          arg === '-F' ||
          arg === '--field' ||
          arg === '--raw-field' ||
          arg === '--input' ||
          arg.startsWith('--field=') ||
          arg.startsWith('--raw-field=') ||
          arg.startsWith('--input=') ||
          arg.startsWith('-f=') ||
          arg.startsWith('-F=')
        ) {
          return 'gh api field/input mutations are forbidden for ingest';
        }
      }
      return null;
    }

    if (verb && GH_MUTATION_VERBS.has(verb)) {
      return `gh ${noun} ${verb} is a mutating command and is forbidden for ingest`;
    }
    if (noun === 'api') return null;
    return null;
  }

  if (program === 'kubectl') {
    const subcommand = args.find((arg) => !arg.startsWith('-'))?.toLowerCase() ?? null;
    if (subcommand && KUBECTL_MUTATION_SUBCOMMANDS.has(subcommand)) {
      return `kubectl ${subcommand} is a mutating command and is forbidden for ingest`;
    }
    if (subcommand === 'config') {
      const mutatingConfig = args.some(
        (arg) =>
          arg.startsWith('set-') ||
          arg.startsWith('unset-') ||
          arg === 'delete' ||
          arg === 'use-context' ||
          arg === 'rename-context'
      );
      if (mutatingConfig) return 'kubectl config mutation is forbidden for ingest';
    }
    return null;
  }

  if (program === 'sentry-cli') {
    const mutating = args.find((arg) => SENTRY_MUTATION_TOKENS.has(arg.toLowerCase()));
    if (mutating) {
      return `sentry-cli ${mutating} is a mutating command and is forbidden for ingest`;
    }
    return null;
  }

  if (program === 'acli') {
    const mutating = args.find((arg) => ACLI_MUTATION_TOKENS.has(arg.toLowerCase()));
    if (mutating) {
      return `acli ${mutating} is a mutating command and is forbidden for ingest`;
    }
    return null;
  }

  return null;
}

export function parseReadOnlyIngestCommand(command: string): ParseReadOnlyCommandResult {
  const tokenized = tokenizeCommand(command);
  if (!tokenized.ok) return tokenized;
  const refused = validateReadOnlyArgv(tokenized.tokens);
  if (refused) return { ok: false, reason: refused };
  return { ok: true, argv: Object.freeze([...tokenized.tokens]) };
}

export function substituteIngestPrompt(
  template: string,
  vars: { readonly issue?: number | string | null; readonly repo?: string | null; readonly title?: string | null }
): string {
  if (typeof template !== 'string') return '';
  const issue =
    vars.issue === undefined || vars.issue === null || String(vars.issue).trim().length === 0
      ? 'unknown'
      : String(vars.issue);
  const repo = vars.repo === undefined || vars.repo === null ? '' : String(vars.repo);
  const title = vars.title === undefined || vars.title === null ? '' : String(vars.title);
  return template
    .split('{{issue}}')
    .join(issue)
    .split('{{repo}}')
    .join(repo)
    .split('{{title}}')
    .join(title)
    .trim();
}

const DIGEST_TITLE_MAX_CHARS = 100;
const INGEST_DIGEST_TITLE_FALLBACK = 'Task Plan' as const;

export function ingestDigestTitle(title?: string | null): string {
  const raw = typeof title === 'string' ? title : '';
  const replaced = raw
    .replace(/[\\/:*?"<>|]/g, '-')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
  if (replaced.length === 0 || /^-+$/.test(replaced)) {
    return INGEST_DIGEST_TITLE_FALLBACK;
  }
  return replaced.length > DIGEST_TITLE_MAX_CHARS
    ? replaced.slice(0, DIGEST_TITLE_MAX_CHARS).trim()
    : replaced;
}

export function ingestDigestFileName(sourceName: string, title?: string | null): string {
  const safeSource = String(sourceName).trim();
  return `[Ingest - ${safeSource}] - ${ingestDigestTitle(title)}.md`;
}

function isValidStatus(value: unknown): value is IngestSourceStatus {
  return typeof value === 'string' && (INGEST_SOURCE_STATUSES as readonly string[]).includes(value);
}

function isValidType(value: unknown): value is IngestSourceType {
  return value === 'mcp' || value === 'cli';
}

export function hydrateIngestSourceRecords(value: unknown): IngestSourceRecord[] {
  if (!Array.isArray(value)) return [];
  const records: IngestSourceRecord[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const raw = item as Record<string, unknown>;
    if (typeof raw.name !== 'string' || !INGEST_SOURCE_NAME_PATTERN.test(raw.name)) continue;
    if (!isValidType(raw.type) || !isValidStatus(raw.status)) continue;
    if (seen.has(raw.name)) continue;
    seen.add(raw.name);
    const digestPath = typeof raw.digestPath === 'string' && raw.digestPath.trim() ? raw.digestPath : null;
    const error = typeof raw.error === 'string' && raw.error.trim() ? raw.error : null;
    const updatedAt =
      typeof raw.updatedAt === 'string' && raw.updatedAt.trim().length > 0
        ? raw.updatedAt
        : new Date().toISOString();
    records.push(
      Object.freeze({
        name: raw.name,
        type: raw.type,
        status: raw.status,
        digestPath,
        error,
        updatedAt
      })
    );
  }
  return records;
}

export function configuredIngestSourceRecords(
  sources: readonly IngestSourceConfig[],
  now?: string
): IngestSourceRecord[] {
  const timestamp = now ?? new Date().toISOString();
  return sources.map((source) =>
    Object.freeze({
      name: source.name,
      type: source.type,
      status: 'PENDING' as const,
      digestPath: null,
      error: null,
      updatedAt: timestamp
    })
  );
}

export function reconcileIngestSourceRecords(
  configured: readonly Pick<IngestSourceConfig, 'name' | 'type'>[],
  existing: readonly IngestSourceRecord[] | null | undefined,
  now?: string
): IngestSourceRecord[] {
  const timestamp = now ?? new Date().toISOString();
  const existingByName = new Map<string, IngestSourceRecord>();
  for (const record of existing ?? []) {
    existingByName.set(record.name, record);
  }
  const reconciled: IngestSourceRecord[] = [];
  for (const source of configured) {
    const existingRecord = existingByName.get(source.name);
    if (existingRecord) {
      reconciled.push(existingRecord);
    } else {
      reconciled.push(
        Object.freeze({
          name: source.name,
          type: source.type,
          status: 'PENDING' as const,
          digestPath: null,
          error: null,
          updatedAt: timestamp
        })
      );
    }
  }
  return reconciled;
}

export function summariseIngestSources(records: readonly IngestSourceRecord[]): string {
  return records.map((record) => `${record.name}=${record.status}`).join(', ');
}
