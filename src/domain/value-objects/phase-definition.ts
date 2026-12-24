/**
 * codeloop - PhaseDefinition Value Object (issue #593)
 *
 * Declarative, tracked phase definition validated structurally before any
 * live GitHub/git check or write. Pure domain: no I/O.
 */

import { PhaseOrchestrationError } from '../errors';
import { releaseLabelDefinition } from './release-label';
import {
  PHASE_DEFAULT_BASE_BRANCH,
  PHASE_DEFAULT_CHECK_TIMEOUT_SECONDS,
  PHASE_DEFAULT_TAG_PREFIX,
  PHASE_DEFAULT_TAG_WAIT_TIMEOUT_SECONDS,
  PHASE_DEFAULT_VERIFY_TIMEOUT_SECONDS,
  PHASE_DEFAULT_WAIT_POLICY,
  PHASE_REGEX_CHECK_ID,
  PHASE_REGEX_DRIVE_PREFIX,
  PHASE_REGEX_PATH_SEPARATOR,
  PHASE_REGEX_PHASE_ID,
  PHASE_REGEX_SEMVER,
  PHASE_SCHEMA_VERSION,
  PHASE_STOP_CODES
} from './phase-constants';

export type PhaseIssueMode = 'auto' | 'bug' | 'discovery' | 'enhancement' | 'plan';
export type PhaseMergeMethod = 'merge' | 'squash' | 'rebase';
export type PhaseTagPolicy = 'optional' | 'required' | 'forbidden';

export interface PhaseMilestone {
  readonly title?: string;
  readonly number?: number;
}

export interface PhaseIssueEntry {
  readonly number: number;
  readonly rationale: string;
  readonly mode: PhaseIssueMode;
  readonly risks: readonly string[];
}

export interface PhaseMergePolicy {
  readonly method: PhaseMergeMethod;
  readonly allowNoChecks: boolean;
}

export interface PhaseWaitPolicy {
  readonly checkTimeoutSeconds: number;
  readonly checkIntervalSeconds: number;
  readonly noChecksGraceSeconds: number;
  readonly commentGraceSeconds: number;
  readonly maxTriageRounds: number;
  readonly maxReviewRounds: number;
}

export type PhaseVersionSource =
  | { readonly kind: 'json'; readonly file: string; readonly field: string }
  | { readonly kind: 'regex'; readonly file: string; readonly pattern: string };

export interface PhaseReleasePolicy {
  readonly targetVersion: string;
  readonly baseBranch: string;
  readonly expectedSemVerLabel: string;
  readonly tagPolicy: PhaseTagPolicy;
  readonly tagPrefix: string;
  readonly tagWaitTimeoutSeconds: number;
  readonly versionSource: PhaseVersionSource;
  readonly preBumpCommand?: string;
  readonly verifyCommand?: string;
  readonly verifyTimeoutSeconds: number;
}

export interface PhasePostReleaseCheck {
  readonly id: string;
  readonly title: string;
  readonly type: 'command' | 'checklist';
  readonly command?: string;
  readonly items?: readonly string[];
  readonly timeoutSeconds?: number;
  readonly readOnly: boolean;
  readonly restoreCommand?: string;
}

export interface PhasePostReleasePolicy {
  readonly checks: readonly PhasePostReleaseCheck[];
}

export interface PhaseReportingPolicy {
  readonly updateUmbrella: boolean;
  readonly redactPatterns: readonly string[];
}

export interface PhaseDefinitionProps {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly title: string;
  readonly collectorBranch: string;
  readonly baseBranch: string;
  readonly milestone: PhaseMilestone;
  readonly label: string;
  readonly umbrellaIssue: number;
  readonly excludedIssues: readonly number[];
  readonly issues: readonly PhaseIssueEntry[];
  readonly mergePolicy: PhaseMergePolicy;
  readonly waitPolicy: PhaseWaitPolicy;
  readonly release: PhaseReleasePolicy;
  readonly postRelease: PhasePostReleasePolicy;
  readonly standingRules: readonly string[];
  readonly stopConditions: readonly string[];
  readonly reporting: PhaseReportingPolicy;
}

const ISSUE_MODES: readonly PhaseIssueMode[] = ['auto', 'bug', 'discovery', 'enhancement', 'plan'];
const MERGE_METHODS: readonly PhaseMergeMethod[] = ['merge', 'squash', 'rebase'];
const TAG_POLICIES: readonly PhaseTagPolicy[] = ['optional', 'required', 'forbidden'];
const DEFAULT_WAIT_POLICY: PhaseWaitPolicy = PHASE_DEFAULT_WAIT_POLICY;

function malformed(path: string, reason: string): never {
  throw new PhaseOrchestrationError(PHASE_STOP_CODES.MALFORMED_DEFINITION, reason, { path });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertObject(value: unknown, path: string): Record<string, unknown> {
  if (!isPlainObject(value)) {
    malformed(path, `${path} must be an object.`);
  }
  return value;
}

function rejectUnknownKeys(obj: Record<string, unknown>, allowed: readonly string[], path: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      malformed(path ? `${path}.${key}` : key, `Unknown field '${key}' at ${path || '(root)'}.`);
    }
  }
}

function requireString(value: unknown, path: string, nonEmpty = true): string {
  if (typeof value !== 'string') {
    malformed(path, `${path} must be a string.`);
  }
  if (nonEmpty && value.trim().length === 0) {
    malformed(path, `${path} must be a non-empty string.`);
  }
  return value;
}

function requirePositiveInteger(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    malformed(path, `${path} must be a positive integer.`);
  }
  return value;
}

function requirePositiveNumber(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    malformed(path, `${path} must be a positive number.`);
  }
  return value;
}

function optionalString(value: unknown, path: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  return requireString(value, path);
}

function stringList(value: unknown, path: string): readonly string[] {
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value)) malformed(path, `${path} must be an array of strings.`);
  return Object.freeze(
    value.map((entry, index) => requireString(entry, `${path}[${index}]`))
  );
}

function parseMilestone(raw: unknown): PhaseMilestone {
  const obj = assertObject(raw, 'milestone');
  rejectUnknownKeys(obj, ['title', 'number'], 'milestone');
  const result: { title?: string; number?: number } = {};
  if (obj.title !== undefined) {
    result.title = requireString(obj.title, 'milestone.title');
  }
  if (obj.number !== undefined) {
    result.number = requirePositiveInteger(obj.number, 'milestone.number');
  }
  if (result.title === undefined && result.number === undefined) {
    malformed('milestone.title', 'milestone must declare title or number.');
  }
  return Object.freeze(result);
}

function parseIssues(raw: unknown): readonly PhaseIssueEntry[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    malformed('issues', 'issues must be a non-empty array.');
  }
  const seen = new Set<number>();
  const issues = raw.map((entry, index) => {
    const path = `issues[${index}]`;
    const obj = assertObject(entry, path);
    rejectUnknownKeys(obj, ['number', 'rationale', 'mode', 'risks'], path);
    const number = requirePositiveInteger(obj.number, `${path}.number`);
    if (seen.has(number)) {
      malformed(`${path}.number`, `Duplicate issue #${number} in issues ordering.`);
    }
    seen.add(number);
    const rationale =
      obj.rationale === undefined ? '' : requireString(obj.rationale, `${path}.rationale`, false);
    const modeRaw = obj.mode === undefined ? 'auto' : obj.mode;
    if (typeof modeRaw !== 'string' || !ISSUE_MODES.includes(modeRaw as PhaseIssueMode)) {
      malformed(`${path}.mode`, `Invalid issue mode '${String(modeRaw)}'; expected ${ISSUE_MODES.join('|')}.`);
    }
    const risks =
      obj.risks === undefined
        ? Object.freeze([])
        : (() => {
            if (!Array.isArray(obj.risks)) malformed(`${path}.risks`, `${path}.risks must be an array of strings.`);
            return Object.freeze(
              obj.risks.map((risk, riskIndex) =>
                requireString(risk, `${path}.risks[${riskIndex}]`)
              )
            );
          })();
    return Object.freeze({ number, rationale, mode: modeRaw as PhaseIssueMode, risks });
  });
  return Object.freeze(issues);
}

function parseMergePolicy(raw: unknown): PhaseMergePolicy {
  if (raw === undefined) {
    return Object.freeze({ method: 'merge', allowNoChecks: false });
  }
  const obj = assertObject(raw, 'mergePolicy');
  rejectUnknownKeys(obj, ['method', 'allowNoChecks'], 'mergePolicy');
  const methodRaw = obj.method === undefined ? 'merge' : obj.method;
  if (typeof methodRaw !== 'string' || !MERGE_METHODS.includes(methodRaw as PhaseMergeMethod)) {
    malformed('mergePolicy.method', `Invalid merge method '${String(methodRaw)}'; expected merge|squash|rebase.`);
  }
  const allowNoChecks = obj.allowNoChecks === undefined ? false : obj.allowNoChecks;
  if (typeof allowNoChecks !== 'boolean') {
    malformed('mergePolicy.allowNoChecks', 'mergePolicy.allowNoChecks must be a boolean.');
  }
  return Object.freeze({ method: methodRaw as PhaseMergeMethod, allowNoChecks });
}

function parseWaitPolicy(raw: unknown): PhaseWaitPolicy {
  if (raw === undefined) return Object.freeze({ ...DEFAULT_WAIT_POLICY });
  const obj = assertObject(raw, 'waitPolicy');
  rejectUnknownKeys(
    obj,
    [
      'checkTimeoutSeconds',
      'checkIntervalSeconds',
      'noChecksGraceSeconds',
      'commentGraceSeconds',
      'maxTriageRounds',
      'maxReviewRounds'
    ],
    'waitPolicy'
  );
  const result = { ...DEFAULT_WAIT_POLICY } as Record<string, number>;
  for (const key of Object.keys(result)) {
    if (obj[key] !== undefined) {
      result[key] = requirePositiveNumber(obj[key], `waitPolicy.${key}`);
    }
  }
  for (const key of ['maxTriageRounds', 'maxReviewRounds']) {
    if (!Number.isInteger(result[key])) {
      malformed(`waitPolicy.${key}`, `waitPolicy.${key} must be a positive integer.`);
    }
  }
  return Object.freeze(result as unknown as PhaseWaitPolicy);
}

function parseVersionSource(raw: unknown): PhaseVersionSource {
  const obj = assertObject(raw, 'release.versionSource');
  const kind = obj.kind;
  if (kind === 'json') {
    rejectUnknownKeys(obj, ['kind', 'file', 'field'], 'release.versionSource');
    const file = requireString(obj.file, 'release.versionSource.file');
    assertSafeRelativePath(file, 'release.versionSource.file');
    const field = requireString(obj.field, 'release.versionSource.field');
    return Object.freeze({ kind: 'json', file, field });
  }
  if (kind === 'regex') {
    rejectUnknownKeys(obj, ['kind', 'file', 'pattern'], 'release.versionSource');
    const file = requireString(obj.file, 'release.versionSource.file');
    assertSafeRelativePath(file, 'release.versionSource.file');
    const pattern = requireString(obj.pattern, 'release.versionSource.pattern');
    try {
      new RegExp(pattern);
    } catch {
      malformed('release.versionSource.pattern', 'release.versionSource.pattern must compile as a RegExp.');
    }
    return Object.freeze({ kind: 'regex', file, pattern });
  }
  malformed('release.versionSource.kind', `Invalid versionSource kind '${String(kind)}'; expected json|regex.`);
}

function assertSafeRelativePath(file: string, path: string): void {
  if (file.startsWith('/') || file.startsWith('\\') || PHASE_REGEX_DRIVE_PREFIX.test(file)) {
    malformed(path, `${path} must be a relative path.`);
  }
  const segments = file.split(PHASE_REGEX_PATH_SEPARATOR);
  if (segments.includes('..')) {
    malformed(path, `${path} must not traverse with '..'.`);
  }
}

function parseRelease(raw: unknown, baseBranch: string): PhaseReleasePolicy {
  const obj = assertObject(raw, 'release');
  rejectUnknownKeys(
    obj,
    [
      'targetVersion',
      'baseBranch',
      'expectedSemVerLabel',
      'tagPolicy',
      'tagPrefix',
      'tagWaitTimeoutSeconds',
      'versionSource',
      'preBumpCommand',
      'verifyCommand',
      'verifyTimeoutSeconds'
    ],
    'release'
  );
  const targetVersion = requireString(obj.targetVersion, 'release.targetVersion');
  if (!PHASE_REGEX_SEMVER.test(targetVersion)) {
    malformed('release.targetVersion', `release.targetVersion '${targetVersion}' is not valid SemVer.`);
  }
  const releaseBase =
    obj.baseBranch === undefined ? baseBranch : requireString(obj.baseBranch, 'release.baseBranch');
  if (releaseBase !== baseBranch) {
    malformed(
      'release.baseBranch',
      `release.baseBranch '${releaseBase}' must equal baseBranch '${baseBranch}'.`
    );
  }
  const expectedSemVerLabel = requireString(
    obj.expectedSemVerLabel,
    'release.expectedSemVerLabel'
  );
  if (!releaseLabelDefinition(expectedSemVerLabel)) {
    malformed(
      'release.expectedSemVerLabel',
      `release.expectedSemVerLabel '${expectedSemVerLabel}' is not a defined release label.`
    );
  }
  const tagPolicyRaw = obj.tagPolicy === undefined ? 'optional' : obj.tagPolicy;
  if (typeof tagPolicyRaw !== 'string' || !TAG_POLICIES.includes(tagPolicyRaw as PhaseTagPolicy)) {
    malformed('release.tagPolicy', `Invalid release.tagPolicy '${String(tagPolicyRaw)}'.`);
  }
  const tagPrefix = obj.tagPrefix === undefined ? PHASE_DEFAULT_TAG_PREFIX : requireString(obj.tagPrefix, 'release.tagPrefix');
  const tagWaitTimeoutSeconds =
    obj.tagWaitTimeoutSeconds === undefined
      ? PHASE_DEFAULT_TAG_WAIT_TIMEOUT_SECONDS
      : requirePositiveNumber(obj.tagWaitTimeoutSeconds, 'release.tagWaitTimeoutSeconds');
  const versionSource = parseVersionSource(obj.versionSource);
  const preBumpCommand = optionalString(obj.preBumpCommand, 'release.preBumpCommand');
  const verifyCommand = optionalString(obj.verifyCommand, 'release.verifyCommand');
  const verifyTimeoutSeconds =
    obj.verifyTimeoutSeconds === undefined
      ? PHASE_DEFAULT_VERIFY_TIMEOUT_SECONDS
      : requirePositiveNumber(obj.verifyTimeoutSeconds, 'release.verifyTimeoutSeconds');
  return Object.freeze({
    targetVersion,
    baseBranch: releaseBase,
    expectedSemVerLabel,
    tagPolicy: tagPolicyRaw as PhaseTagPolicy,
    tagPrefix,
    tagWaitTimeoutSeconds,
    versionSource,
    ...(preBumpCommand !== undefined ? { preBumpCommand } : {}),
    ...(verifyCommand !== undefined ? { verifyCommand } : {}),
    verifyTimeoutSeconds
  });
}

function parsePostRelease(raw: unknown): PhasePostReleasePolicy {
  if (raw === undefined) return Object.freeze({ checks: Object.freeze([]) });
  const obj = assertObject(raw, 'postRelease');
  rejectUnknownKeys(obj, ['checks'], 'postRelease');
  const checksRaw = obj.checks === undefined ? [] : obj.checks;
  if (!Array.isArray(checksRaw)) malformed('postRelease.checks', 'postRelease.checks must be an array.');
  const seen = new Set<string>();
  const checks = checksRaw.map((entry, index) => {
    const path = `postRelease.checks[${index}]`;
    const check = assertObject(entry, path);
    const typeRaw = check.type;
    if (typeRaw !== 'command' && typeRaw !== 'checklist') {
      malformed(`${path}.type`, `${path}.type must be 'command' or 'checklist'.`);
    }
    const id = requireString(check.id, `${path}.id`);
    if (!PHASE_REGEX_CHECK_ID.test(id)) {
      malformed(`${path}.id`, `${path}.id '${id}' is invalid.`);
    }
    if (seen.has(id)) {
      malformed(`${path}.id`, `Duplicate postRelease check id '${id}'.`);
    }
    seen.add(id);
    const title = requireString(check.title, `${path}.title`);
    const readOnly = check.readOnly === undefined ? true : check.readOnly;
    if (typeof readOnly !== 'boolean') {
      malformed(`${path}.readOnly`, `${path}.readOnly must be a boolean.`);
    }
    const timeoutSeconds =
      check.timeoutSeconds === undefined
        ? undefined
        : requirePositiveNumber(check.timeoutSeconds, `${path}.timeoutSeconds`);
    const restoreCommand = optionalString(check.restoreCommand, `${path}.restoreCommand`);

    if (typeRaw === 'command') {
      rejectUnknownKeys(
        check,
        ['id', 'title', 'type', 'command', 'timeoutSeconds', 'readOnly', 'restoreCommand'],
        path
      );
      const command = requireString(check.command, `${path}.command`);
      if (!readOnly && restoreCommand === undefined) {
        malformed(`${path}.restoreCommand`, `${path}.restoreCommand is required when readOnly is false.`);
      }
      return Object.freeze({
        id,
        title,
        type: 'command' as const,
        command,
        timeoutSeconds: timeoutSeconds ?? PHASE_DEFAULT_CHECK_TIMEOUT_SECONDS,
        readOnly,
        ...(restoreCommand !== undefined ? { restoreCommand } : {})
      });
    }

    rejectUnknownKeys(check, ['id', 'title', 'type', 'items', 'readOnly'], path);
    if (check.command !== undefined) {
      malformed(`${path}.command`, `${path}.command is only valid for command checks.`);
    }
    if (restoreCommand !== undefined) {
      malformed(`${path}.restoreCommand`, `${path}.restoreCommand is only valid for command checks.`);
    }
    if (!Array.isArray(check.items) || check.items.length === 0) {
      malformed(`${path}.items`, `${path}.items must be a non-empty array of strings.`);
    }
    const items = Object.freeze(
      check.items.map((item, itemIndex) => requireString(item, `${path}.items[${itemIndex}]`))
    );
    return Object.freeze({
      id,
      title,
      type: 'checklist' as const,
      items,
      readOnly
    });
  });
  return Object.freeze({ checks: Object.freeze(checks) });
}

function parseReporting(raw: unknown): PhaseReportingPolicy {
  if (raw === undefined) {
    return Object.freeze({ updateUmbrella: true, redactPatterns: Object.freeze([]) });
  }
  const obj = assertObject(raw, 'reporting');
  rejectUnknownKeys(obj, ['updateUmbrella', 'redactPatterns'], 'reporting');
  const updateUmbrella = obj.updateUmbrella === undefined ? true : obj.updateUmbrella;
  if (typeof updateUmbrella !== 'boolean') {
    malformed('reporting.updateUmbrella', 'reporting.updateUmbrella must be a boolean.');
  }
  const patternsRaw = obj.redactPatterns === undefined ? [] : obj.redactPatterns;
  if (!Array.isArray(patternsRaw)) {
    malformed('reporting.redactPatterns', 'reporting.redactPatterns must be an array of strings.');
  }
  const redactPatterns = patternsRaw.map((entry, index) => {
    const pattern = requireString(entry, `reporting.redactPatterns[${index}]`);
    try {
      new RegExp(pattern);
    } catch {
      malformed(`reporting.redactPatterns[${index}]`, `reporting.redactPatterns[${index}] must compile as a RegExp.`);
    }
    return pattern;
  });
  return Object.freeze({
    updateUmbrella,
    redactPatterns: Object.freeze(redactPatterns)
  });
}

export class PhaseDefinition {
  public readonly schemaVersion = PHASE_SCHEMA_VERSION;
  public readonly id: string;
  public readonly title: string;
  public readonly collectorBranch: string;
  public readonly baseBranch: string;
  public readonly milestone: PhaseMilestone;
  public readonly label: string;
  public readonly umbrellaIssue: number;
  public readonly excludedIssues: readonly number[];
  public readonly issues: readonly PhaseIssueEntry[];
  public readonly mergePolicy: PhaseMergePolicy;
  public readonly waitPolicy: PhaseWaitPolicy;
  public readonly release: PhaseReleasePolicy;
  public readonly postRelease: PhasePostReleasePolicy;
  public readonly standingRules: readonly string[];
  public readonly stopConditions: readonly string[];
  public readonly reporting: PhaseReportingPolicy;

  private constructor(props: PhaseDefinitionProps) {
    this.id = props.id;
    this.title = props.title;
    this.collectorBranch = props.collectorBranch;
    this.baseBranch = props.baseBranch;
    this.milestone = props.milestone;
    this.label = props.label;
    this.umbrellaIssue = props.umbrellaIssue;
    this.excludedIssues = props.excludedIssues;
    this.issues = props.issues;
    this.mergePolicy = props.mergePolicy;
    this.waitPolicy = props.waitPolicy;
    this.release = props.release;
    this.postRelease = props.postRelease;
    this.standingRules = props.standingRules;
    this.stopConditions = props.stopConditions;
    this.reporting = props.reporting;
    Object.freeze(this);
  }

  public static parse(raw: unknown): PhaseDefinition {
    const obj = assertObject(raw, 'definition');
    rejectUnknownKeys(
      obj,
      [
        'schemaVersion',
        'id',
        'title',
        'collectorBranch',
        'baseBranch',
        'milestone',
        'label',
        'umbrellaIssue',
        'excludedIssues',
        'issues',
        'mergePolicy',
        'waitPolicy',
        'release',
        'postRelease',
        'standingRules',
        'stopConditions',
        'reporting'
      ],
      ''
    );
    if (obj.schemaVersion !== PHASE_SCHEMA_VERSION) {
      malformed('schemaVersion', `schemaVersion must be ${PHASE_SCHEMA_VERSION} (got '${String(obj.schemaVersion)}').`);
    }
    const id = requireString(obj.id, 'id');
    if (!PHASE_REGEX_PHASE_ID.test(id)) {
      malformed('id', `Phase id '${id}' must match ${PHASE_REGEX_PHASE_ID.source}.`);
    }
    const title = requireString(obj.title, 'title');
    const collectorBranch = requireString(obj.collectorBranch, 'collectorBranch');
    if (!collectorBranch.startsWith('phase/') && !collectorBranch.startsWith('feature/')) {
      malformed('collectorBranch', `collectorBranch '${collectorBranch}' must start with 'phase/' or 'feature/'.`);
    }
    const baseBranch = obj.baseBranch === undefined ? PHASE_DEFAULT_BASE_BRANCH : requireString(obj.baseBranch, 'baseBranch');
    if (collectorBranch === baseBranch) {
      malformed('collectorBranch', 'collectorBranch must differ from baseBranch.');
    }
    const milestone = parseMilestone(obj.milestone);
    const label = requireString(obj.label, 'label');
    const umbrellaIssue = requirePositiveInteger(obj.umbrellaIssue, 'umbrellaIssue');

    let excludedIssues: readonly number[] = Object.freeze([]);
    if (obj.excludedIssues !== undefined) {
      if (!Array.isArray(obj.excludedIssues)) {
        malformed('excludedIssues', 'excludedIssues must be an array of positive integers.');
      }
      const seen = new Set<number>();
      excludedIssues = Object.freeze(
        obj.excludedIssues.map((entry, index) => {
          const n = requirePositiveInteger(entry, `excludedIssues[${index}]`);
          if (seen.has(n)) {
            malformed(`excludedIssues[${index}]`, `Duplicate excluded issue #${n}.`);
          }
          seen.add(n);
          return n;
        })
      );
    }

    const issues = parseIssues(obj.issues);
    for (const [index, issue] of issues.entries()) {
      if (issue.number === umbrellaIssue) {
        malformed(`issues[${index}].number`, `Tracking umbrella issue #${umbrellaIssue} must not be in issues ordering.`);
      }
      if (excludedIssues.includes(issue.number)) {
        malformed(`issues[${index}].number`, `Excluded issue #${issue.number} must not be in issues ordering.`);
      }
    }
    if (excludedIssues.includes(umbrellaIssue)) {
      malformed('excludedIssues', `Umbrella issue #${umbrellaIssue} must not be listed as excluded.`);
    }

    const mergePolicy = parseMergePolicy(obj.mergePolicy);
    const waitPolicy = parseWaitPolicy(obj.waitPolicy);
    const release = parseRelease(obj.release, baseBranch);
    const postRelease = parsePostRelease(obj.postRelease);
    const standingRules = stringList(obj.standingRules, 'standingRules');
    const stopConditions = stringList(obj.stopConditions, 'stopConditions');
    const reporting = parseReporting(obj.reporting);

    return new PhaseDefinition({
      schemaVersion: PHASE_SCHEMA_VERSION,
      id,
      title,
      collectorBranch,
      baseBranch,
      milestone,
      label,
      umbrellaIssue,
      excludedIssues,
      issues,
      mergePolicy,
      waitPolicy,
      release,
      postRelease,
      standingRules,
      stopConditions,
      reporting
    });
  }

  public toJSON(): Record<string, unknown> {
    const milestone: Record<string, unknown> = {};
    if (this.milestone.title !== undefined) milestone.title = this.milestone.title;
    if (this.milestone.number !== undefined) milestone.number = this.milestone.number;
    const release: Record<string, unknown> = {
      targetVersion: this.release.targetVersion,
      baseBranch: this.release.baseBranch,
      expectedSemVerLabel: this.release.expectedSemVerLabel,
      tagPolicy: this.release.tagPolicy,
      tagPrefix: this.release.tagPrefix,
      tagWaitTimeoutSeconds: this.release.tagWaitTimeoutSeconds,
      versionSource: { ...this.release.versionSource }
    };
    if (this.release.preBumpCommand !== undefined) {
      release.preBumpCommand = this.release.preBumpCommand;
    }
    if (this.release.verifyCommand !== undefined) {
      release.verifyCommand = this.release.verifyCommand;
    }
    if (this.release.verifyTimeoutSeconds !== PHASE_DEFAULT_VERIFY_TIMEOUT_SECONDS) {
      release.verifyTimeoutSeconds = this.release.verifyTimeoutSeconds;
    }
    return {
      schemaVersion: this.schemaVersion,
      id: this.id,
      title: this.title,
      collectorBranch: this.collectorBranch,
      baseBranch: this.baseBranch,
      milestone,
      label: this.label,
      umbrellaIssue: this.umbrellaIssue,
      excludedIssues: [...this.excludedIssues],
      issues: this.issues.map((issue) => ({
        number: issue.number,
        rationale: issue.rationale,
        mode: issue.mode,
        risks: [...issue.risks]
      })),
      mergePolicy: { ...this.mergePolicy },
      waitPolicy: { ...this.waitPolicy },
      release,
      postRelease: {
        checks: this.postRelease.checks.map((check) => ({
          id: check.id,
          title: check.title,
          type: check.type,
          ...(check.command !== undefined ? { command: check.command } : {}),
          ...(check.items !== undefined ? { items: [...check.items] } : {}),
          ...(check.timeoutSeconds !== undefined ? { timeoutSeconds: check.timeoutSeconds } : {}),
          readOnly: check.readOnly,
          ...(check.restoreCommand !== undefined ? { restoreCommand: check.restoreCommand } : {})
        }))
      },
      standingRules: [...this.standingRules],
      stopConditions: [...this.stopConditions],
      reporting: {
        updateUmbrella: this.reporting.updateUmbrella,
        redactPatterns: [...this.reporting.redactPatterns]
      }
    };
  }
}
