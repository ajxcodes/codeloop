/**
 * codeloop - FileStateRepository Infrastructure Adapter
 *
 * Implements StateRepository using atomic disk persistence in `.agyloop/state.json`.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as child_process from 'child_process';
import * as os from 'os';
import {
  StateMachineSnapshot,
  StateStorageError,
  DEFAULT_STATE_DIR,
  DEFAULT_STATE_FILE,
  DEFAULT_TASKS_STATE_DIR,
  IssueNumber,
  ValidationError,
  invalidIssueTokenMessage,
  parseIssueToken,
  MSG_STATE_MUTATION_FORBIDDEN_SMOKE_TEST,
  MSG_STATE_MUTATION_FORBIDDEN_ROOT_STATE,
  SMOKE_SANDBOX_HOME_SEGMENTS,
  SMOKE_SANDBOX_DIR_PREFIX,
  SMOKE_ISOLATION_ARTIFACTS_DIR,
  SMOKE_ISOLATION_ARTIFACTS_PREFIX,
  ENV_NODE_ENV,
  ENV_NODE_VALUE_TEST,
  ENV_NODE_TEST_CONTEXT,
  ENV_ALLOW_WORKTREE_ISSUE_MISMATCH,
  ENV_AGYLOOP_SMOKE,
  ENV_FLAG_ENABLED,
  AppendLedgerEventInput,
  LedgerEvent,
  LedgerEventType,
  LedgerVerificationResult,
  canonicalLedgerJson,
  isStateMachineSnapshot
} from '../domain';
import { StateRepository } from '../ports';
import { FileEventLedger, writeFileAtomicSync } from './file-event-ledger';

const REVIEW_METADATA_KEYS = [
  'reviewVerdict',
  'reviewTokens',
  'reviewSource',
  'critiqueVerified',
  'critiqueError',
  'reviewRound',
  'reviewedBaseCommit',
  'reviewerVerdict',
  'reviewRefutations',
  'reviewAcEvidence',
  'reviewCritiqueProvenance'
] as const;

const CONTEXT_EXCLUDED_KEYS = new Set([
  'currentStage',
  'updatedAt',
  'pausedAtGate',
  'pausedAtTimestamp',
  'history',
  'planDeviations',
  'triageDisposition'
]);

function pickReviewMetadata(snapshot: StateMachineSnapshot | null): Record<string, unknown> {
  if (!snapshot || !Array.isArray(snapshot.history) || snapshot.history.length === 0) {
    return {};
  }
  const last = snapshot.history[snapshot.history.length - 1] as unknown as Record<string, unknown>;
  const metadata = (last?.metadata ?? {}) as Record<string, unknown>;
  const picked: Record<string, unknown> = {};
  for (const key of REVIEW_METADATA_KEYS) {
    if (Object.prototype.hasOwnProperty.call(metadata, key)) {
      picked[key] = metadata[key];
    }
  }
  return picked;
}

function contextComparable(snapshot: StateMachineSnapshot): Record<string, unknown> {
  const record = snapshot as unknown as Record<string, unknown>;
  const comparable: Record<string, unknown> = {};
  for (const key of Object.keys(record)) {
    if (CONTEXT_EXCLUDED_KEYS.has(key)) continue;
    comparable[key] = record[key];
  }
  return comparable;
}

/** Derive the ordered semantic event types for one checkpoint save. */
function deriveStateEventTypes(
  previous: StateMachineSnapshot,
  next: StateMachineSnapshot
): LedgerEventType[] {
  const types: LedgerEventType[] = [];
  const prevHistory = Array.isArray(previous.history) ? previous.history : [];
  const nextHistory = Array.isArray(next.history) ? next.history : [];
  const prevLast = prevHistory.length > 0 ? prevHistory[prevHistory.length - 1] : null;
  const nextLast = nextHistory.length > 0 ? nextHistory[nextHistory.length - 1] : null;
  if (
    previous.currentStage !== next.currentStage ||
    canonicalLedgerJson(prevLast) !== canonicalLedgerJson(nextLast)
  ) {
    types.push('TRANSITION');
  }

  const prevPaused = previous.pausedAtGate ?? null;
  const nextPaused = next.pausedAtGate ?? null;
  const prevPausedTs = previous.pausedAtTimestamp ?? null;
  const nextPausedTs = next.pausedAtTimestamp ?? null;
  if (nextPaused || nextPausedTs) {
    if (prevPaused !== nextPaused || prevPausedTs !== nextPausedTs) {
      types.push('PAUSE');
    }
  } else if (prevPaused || prevPausedTs) {
    types.push('RESUME');
  }

  const prevDeviations = previous.planDeviations ?? [];
  const nextDeviations = next.planDeviations ?? [];
  let deviationChanged = nextDeviations.length > prevDeviations.length;
  if (!deviationChanged) {
    for (const record of nextDeviations) {
      const prior = prevDeviations.find((entry) => entry.id === record.id);
      if (prior && Boolean(prior.acknowledged) !== Boolean(record.acknowledged)) {
        deviationChanged = true;
        break;
      }
    }
  }
  if (deviationChanged) {
    types.push('DEVIATION');
  }

  if (
    canonicalLedgerJson(previous.triageDisposition ?? null) !==
    canonicalLedgerJson(next.triageDisposition ?? null)
  ) {
    types.push('TRIAGE_DISPOSITION');
  }

  const prevReview = pickReviewMetadata(previous);
  const nextReview = pickReviewMetadata(next);
  if (
    Object.keys(nextReview).length > 0 &&
    canonicalLedgerJson(prevReview) !== canonicalLedgerJson(nextReview)
  ) {
    types.push('REVIEW_VERDICT');
  }

  if (
    canonicalLedgerJson(contextComparable(previous)) !==
    canonicalLedgerJson(contextComparable(next))
  ) {
    types.push('CONTEXT');
  }

  if (types.length === 0) {
    types.push('STATE');
  }
  return types;
}

export class FileStateRepository implements StateRepository {
  private static readonly workspaceRootCache = new Map<string, string>();
  /** Main (canonical) worktree root of the repository owning this package. */
  private static readonly mainWorktreeRootCache = new Map<string, string>();
  private readonly stateFilePath: string;
  private readonly workspaceRoot: string;
  /**
   * Cross-worktree issue-match policy (issue #298).
   *
   * `undefined`  -> default policy: bypass under a test-run signal.
   * `true`       -> always bypass (an operator running a fixture).
   * `false`      -> always strict, even under NODE_ENV=test. This is what the
   *                 tests that pin the operator guard pass.
   */
  private readonly allowWorktreeIssueMismatch?: boolean;

  constructor(options: {
    workspaceDir?: string;
    stateFilePath?: string;
    issue?: number | null;
    allowWorktreeIssueMismatch?: boolean;
  } = {}) {
    const workspace = options.workspaceDir
      ? path.resolve(options.workspaceDir)
      : this.discoverWorkspaceRoot(process.cwd());
    this.workspaceRoot = workspace;
    this.allowWorktreeIssueMismatch = options.allowWorktreeIssueMismatch;

    if (options.stateFilePath) {
      this.stateFilePath = options.stateFilePath;
    } else {
      const inferredIssue = options.issue !== undefined && options.issue !== null
        ? options.issue
        : IssueNumber.inferFromPath(process.cwd());

      if (inferredIssue !== null && inferredIssue !== undefined) {
        this.stateFilePath = path.join(workspace, DEFAULT_STATE_DIR, DEFAULT_TASKS_STATE_DIR, `${inferredIssue}.json`);
      } else {
        this.stateFilePath = path.join(workspace, DEFAULT_STATE_DIR, DEFAULT_STATE_FILE);
      }
    }
  }

  /**
   * Resolves the git worktree root that contains `cwd`, with memoization by cwd.
   *
   * This deliberately resolves to the LOCAL worktree root -- the checkout the
   * caller is actually standing in -- so that state is read from and written to
   * that worktree's own `.agyloop` directory. A command run inside a task
   * worktree must never read or write the main repository's state.
   *
   * `git rev-parse --show-toplevel` is the only git probe, and it is exactly the
   * right one: it walks up from `cwd` and returns the root of the worktree that
   * contains `cwd`, including from nested subdirectories and from detached
   * worktrees.
   *
   * `git worktree list --porcelain` is deliberately NOT consulted. Git always
   * emits the main worktree as its first record regardless of the invoking cwd,
   * so taking that record as "the workspace root" made the *ordering* of git's
   * output decide where state landed -- every invocation from inside a task
   * worktree silently resolved to the main repository. Callers that genuinely
   * need the main worktree (e.g. GitWorktreeManager.getRepoRoot, which creates
   * worktrees under <main>/.worktrees/<id>) keep their own `worktree list` probe.
   *
   * On probe failure the resolution degrades to the cwd fallback WITHOUT caching,
   * so a transient git failure cannot pin workspaceRoot for the lifetime of the
   * process (#221).
   */
  private discoverWorkspaceRoot(cwd: string): string {
    const resolvedCwd = path.resolve(cwd);
    const cached = FileStateRepository.workspaceRootCache.get(resolvedCwd);
    if (cached !== undefined) {
      return cached;
    }

    let discoveredRoot = resolvedCwd;

    try {
      const stdout = child_process.execSync('git rev-parse --show-toplevel', {
        cwd: resolvedCwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore']
      });
      if (stdout && stdout.trim()) {
        discoveredRoot = path.resolve(stdout.trim());
        FileStateRepository.workspaceRootCache.set(resolvedCwd, discoveredRoot);
        return discoveredRoot;
      }
    } catch {
      // Fall through to cwd fallback (no cache) — a transient git failure
      // must not pin workspaceRoot to the cwd for the process lifetime.
    }

    // cwd fallback: return without caching so that a transient git failure
    // does not permanently pin workspaceRoot to the cwd for the process lifetime.
    // The root will be re-resolved on the next FileStateRepository instantiation.
    return discoveredRoot;
  }

  /**
   * Returns a repository bound to `issue`'s task checkpoint.
   *
   * Reuses the already-discovered workspaceRoot, so no git probe and no state
   * write happens here; `stateFilePath` resolves through the same branch the
   * constructor uses when an issue is known. Deliberately rooted at
   * `this.workspaceRoot` rather than at `process.cwd()`: the checkpoint a caller
   * is already reading must not silently move because the process changed
   * directory between the read and the write (#226 D6).
   *
   * The argument is parsed with the ONE shared grammar (`parseIssueToken`,
   * issue #250): a non-numeric argument used to yield `Number(issue) === NaN`
   * and produce the file `.agyloop/tasks/NaN.json`. It now throws a
   * `ValidationError` instead, so that path is structurally impossible.
   */
  public forIssue(issue: number | string): FileStateRepository {
    const parsed = parseIssueToken(issue);
    if (parsed.kind !== 'valid') {
      throw new ValidationError('issue', parsed.kind === 'invalid' ? parsed.raw : issue, invalidIssueTokenMessage(issue));
    }
    return new FileStateRepository({
      workspaceDir: this.workspaceRoot,
      issue: parsed.issue,
      allowWorktreeIssueMismatch: this.allowWorktreeIssueMismatch
    });
  }

  /**
   * Clears the cached workspace roots (useful for testing or cache invalidation).
   * Clears both the per-cwd workspace root cache and this package's main worktree
   * root cache, so no resolution can leak between tests.
   */
  public static clearWorkspaceRootCache(): void {
    FileStateRepository.workspaceRootCache.clear();
    FileStateRepository.mainWorktreeRootCache.clear();
  }

  public getStateFilePath(): string {
    return this.stateFilePath;
  }

  public getLedgerFilePath(): string {
    return FileEventLedger.resolveLedgerPaths(this.stateFilePath).ledgerPath;
  }

  private ledgerTargetsFor(stateFilePath: string = this.stateFilePath): string[] {
    const paths = FileEventLedger.resolveLedgerPaths(stateFilePath);
    return [paths.ledgerPath, paths.headPath, paths.lockPath];
  }

  public load(): StateMachineSnapshot | null {
    const ledger = new FileEventLedger({ stateFilePath: this.stateFilePath });
    if (ledger.exists()) {
      const verification = ledger.verify();
      if (!verification.ok) {
        throw new StateStorageError(
          this.stateFilePath,
          'read',
          verification.error?.message ??
            `Ledger chain invalid at seq ${verification.seq ?? 1}`
        );
      }
      return ledger.deriveSnapshot();
    }

    if (!fs.existsSync(this.stateFilePath)) {
      return null;
    }

    try {
      const content = fs.readFileSync(this.stateFilePath, 'utf8');
      return JSON.parse(content) as StateMachineSnapshot;
    } catch (err) {
      throw new StateStorageError(
        this.stateFilePath,
        'read',
        `Failed to parse state checkpoint at ${this.stateFilePath}`,
        err
      );
    }
  }

  /**
   * Refuses state mutations that could reach real orchestrator state.
   *
   * `additionalTargets` carries the extra paths an operation destroys beyond
   * `stateFilePath` (see `workspaceResetTargets`).
   *
   * The guard is TARGET-KEYED and positively recognises the tool's own smoke
   * sandbox (issue #279). The old predicate tested only `process.cwd()`, so it
   * refused every `/tmp` cwd (including the path the role prompts mandated)
   * while permitting `--workspace /tmp/smoke-x` from outside `/tmp`, although
   * the state it writes lives in the sandbox.
   *
   * Rule order matters:
   *  1. ESCAPE   — a sandbox cwd may not reach a target outside the sandbox.
   *  2. SANDBOX  — every target inside the tool's own sandbox is permitted.
   *  3. GATE SMOKE — with `AGYLOOP_SMOKE=1` (issue #440), every target must be
   *                 inside a recognised sandbox outside test mode.
   *  4. RESERVED — `/tmp` and `artifacts/smoke` are refused outside test mode.
   *  5. TEST ROOT — under test mode a target must be provably isolated from the
   *                 real workspace (unchanged).
   */
  private validateSmokeTestIsolation(
    operation: 'write' | 'delete',
    additionalTargets: string[] = []
  ): void {
    const testMode = process.env.NODE_ENV === 'test' || Boolean(process.env.NODE_TEST_CONTEXT);
    const sandboxRoot = this.realpathOfNearestExisting(this.resolveSmokeSandboxRoot());
    const legacySandboxRoot = this.realpathOfNearestExisting(path.join(os.homedir(), '.cache', 'agyloop'));
    const normalise = (target: string): string => this.realpathOfNearestExisting(target);

    const cwd = normalise(process.cwd());
    const targets = [
      this.stateFilePath,
      ...this.ledgerTargetsFor(),
      ...additionalTargets
    ].map(normalise);

    const inSandbox = (target: string): boolean =>
      this.isSmokeSandboxPath(target, sandboxRoot) || this.isSmokeSandboxPath(target, legacySandboxRoot);

    // 1. ESCAPE: the one case the old cwd check caught by accident is now
    //    caught on purpose — a sandbox checkout must not reach real state.
    if (inSandbox(cwd) && targets.some((target) => !inSandbox(target))) {
      throw new StateStorageError(
        this.stateFilePath,
        operation,
        MSG_STATE_MUTATION_FORBIDDEN_SMOKE_TEST
      );
    }

    // 2. SANDBOX: all targets inside the tool's own sandbox are permitted. This
    //    is checked BEFORE the reserved-path rule so a `$HOME` that is itself
    //    under the OS temp directory (containers, CI) still works (issue #279,R6).
    if (targets.length > 0 && targets.every(inSandbox)) {
      return;
    }

    // 3. GATE SMOKE: the quality gate executes the frozen smoke script with
    //    `AGYLOOP_SMOKE=1` (issue #440). While that signal is set, a target
    //    outside a recognised sandbox is the LIVE checkpoint — the #348
    //    incident shape — so refuse it before the write. A test run is exempt
    //    because a smoke check may legitimately run the repository's own suite,
    //    and the test-root rule already protects real state.
    const gateSmoke = process.env[ENV_AGYLOOP_SMOKE] === ENV_FLAG_ENABLED;
    if (gateSmoke && !testMode && targets.some((target) => !inSandbox(target))) {
      throw new StateStorageError(
        this.stateFilePath,
        operation,
        MSG_STATE_MUTATION_FORBIDDEN_SMOKE_TEST
      );
    }

    // 4. RESERVED: `/tmp` and `artifacts/smoke` obey the SAME rule — refused
    //    outside a test run, permitted inside one, where rule 5 protects the
    //    real state (issue #279, N3).
    const tmpRoot = normalise(os.tmpdir());
    const inTmp = (target: string): boolean =>
      target === tmpRoot || target.startsWith(tmpRoot + path.sep);
    const isReserved = (target: string): boolean =>
      inTmp(target) ||
      target.includes(
        `${path.sep}${SMOKE_ISOLATION_ARTIFACTS_DIR}${path.sep}${SMOKE_ISOLATION_ARTIFACTS_PREFIX}`
      );

    if (!testMode && [cwd, ...targets].some(isReserved)) {
      throw new StateStorageError(
        this.stateFilePath,
        operation,
        MSG_STATE_MUTATION_FORBIDDEN_SMOKE_TEST
      );
    }

    // 5. TEST ROOT: unchanged. A test-mode run may only touch state that is
    //    provably isolated from this package's real workspace roots.
    if (testMode) {
      const unproven = targets.find(
        (target) => !this.isProvenIsolatedFromRealState(target)
      );
      if (unproven !== undefined) {
        throw new StateStorageError(
          unproven,
          operation,
          MSG_STATE_MUTATION_FORBIDDEN_ROOT_STATE
        );
      }
    }
  }

  /**
   * The tool's own smoke-sandbox root: `$HOME/.cache/codeloop`.
   *
   * Composed from the SAME domain segments the role prompts print, so the
   * mandated path and the predicate cannot disagree (issue #279, AC2).
   */
  private resolveSmokeSandboxRoot(): string {
    return path.join(os.homedir(), ...SMOKE_SANDBOX_HOME_SEGMENTS);
  }

  /**
   * Realpath-normalises `target` through its nearest EXISTING ancestor, then
   * re-appends the not-yet-created remainder.
   *
   * A checkpoint path usually does not exist yet, so `fs.realpathSync` cannot be
   * called on it directly. Normalising the existing ancestor is what makes a
   * symlinked sandbox alias recognisable while a symlink into `/tmp` from
   * outside is still refused (issue #279, R7).
   */
  private realpathOfNearestExisting(target: string): string {
    const resolved = path.resolve(target);
    let current = resolved;
    const remainder: string[] = [];

    while (true) {
      try {
        const real = fs.realpathSync(current);
        return remainder.length === 0
          ? real
          : path.join(real, ...[...remainder].reverse());
      } catch {
        const parent = path.dirname(current);
        if (parent === current) {
          return resolved;
        }
        remainder.push(path.basename(current));
        current = parent;
      }
    }
  }

  /**
   * True when `target` is inside the tool's smoke sandbox — i.e. under
   * `sandboxRoot` and its first relative segment is a `smoke-*` directory.
   * `sandboxRoot` itself is the parent (`.cache/codeloop`), never a sandbox.
   */
  private isSmokeSandboxPath(target: string, sandboxRoot: string): boolean {
    if (!this.isInside(sandboxRoot, target)) {
      return false;
    }
    const relative = path.relative(sandboxRoot, target);
    const firstSegment = relative.split(path.sep)[0];
    return firstSegment.startsWith(SMOKE_SANDBOX_DIR_PREFIX);
  }

  /** True when `target` is strictly inside `root` (root itself is not inside). */
  private isInside(root: string, target: string): boolean {
    const relative = path.relative(root, target);
    return (
      relative.length > 0 &&
      relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    );
  }

  /**
   * Resolves the MAIN (canonical) worktree root of the repository that owns
   * `__dirname`, with memoization.
   *
   * `git rev-parse --path-format=absolute --git-common-dir` returns the shared
   * `.git` directory of the repository -- `.git` when asked from the main
   * worktree, and that same directory when asked from any linked worktree -- so,
   * for the standard `.git` layout, `path.dirname` of it is the main worktree
   * root. Three layouts break that identity, so the main root is simply not
   * discovered there:
   *
   *   - `git init --separate-git-dir=G W` -> `dirname` yields `parent(G)`
   *   - a submodule checked out at `<super>/sub` -> `<super>/.git/modules`
   *   - a bare repository at `<base>/bare` -> `<base>`, its *parent*
   *
   * That is bounded, not dangerous: this is a *negative* veto only, and
   * `discoverWorkspaceRoot`'s `localRoot` veto still covers the real target.
   *
   * This exists solely so the isolation guard can keep vetoing the main root
   * after `discoverWorkspaceRoot` started narrowing to the local worktree. It is
   * never used to locate state, and it is cached separately from
   * `workspaceRootCache` because it answers a different question and is keyed by
   * `__dirname` rather than by cwd.
   *
   * On probe failure -- or on probe output that does not look like a single
   * absolute path -- it degrades to `__dirname`, uncached, matching the
   * fail-safe fallback posture of `discoverWorkspaceRoot`.
   */
  private discoverMainWorktreeRoot(): string {
    const key = path.resolve(__dirname);
    const cached = FileStateRepository.mainWorktreeRootCache.get(key);
    if (cached !== undefined) {
      return cached;
    }

    try {
      const stdout = child_process.execSync('git rev-parse --path-format=absolute --git-common-dir', {
        cwd: key,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore']
      });
      const trimmed = stdout ? stdout.trim() : '';
      const lines = trimmed ? trimmed.split('\n') : [];
      // git < 2.31 does NOT reject an unknown `--flag=value`: it echoes the
      // argument back onto stdout and exits 0, so stdout becomes a two-line
      // string starting with `-`. Trusting it would resolve against
      // process.cwd() (NOT the `cwd:` above) and cache that garbage for the
      // process lifetime -- silently deleting the main-root veto this method
      // exists to provide. Require a single absolute line; anything else is
      // treated exactly like a failed probe.
      if (lines.length === 1 && path.isAbsolute(lines[0])) {
        const mainRoot = path.dirname(lines[0]);
        FileStateRepository.mainWorktreeRootCache.set(key, mainRoot);
        return mainRoot;
      }
    } catch {
      // Git unavailable: fall back to the package-owning directory, uncached.
      // Like malformed probe output, this only ever yields an extra veto target,
      // never a missing one.
    }

    return key;
  }

  /**
   * Fail-closed proof that `target` is provably isolated from real orchestrator state.
   *
   * Two conditions must BOTH hold:
   *
   *  1. `target` lives under the OS temp sandbox. This half is git-free and never
   *     fails open, so it is what keeps the guard alive when git is unusable.
   *  2. `target` is not EITHER workspace root of this package -- the local worktree
   *     the package is loaded from, nor the canonical main worktree of that
   *     repository -- nor the root state file of either. The second root is
   *     discovered independently via
   *     `git rev-parse --path-format=absolute --git-common-dir`; it is the one
   *     that keeps the main root refused once local resolution has narrowed to a
   *     task worktree. Both are *negative* vetoes: adding `mainRoot` to the union
   *     can never remove a refusal `localRoot` already makes, and it can only
   *     narrow the accepted set, never widen it. When the git probe fails or
   *     returns unusable output, `mainRoot` degrades to this package's own
   *     directory, so that one veto is simply absent -- never redirected at some
   *     unrelated path.
   *     This half is what stops condition 1 from being self-defeating: a
   *     checkout that lives under /tmp (or under a TMPDIR that is an ancestor of
   *     it) has its own `.agyloop/state.json` inside the sandbox, and condition 1
   *     alone would happily certify the real state file as isolated.
   *
   * `git` is consulted only as a *negative* veto in (2), never as positive proof.
   * That asymmetry is deliberate: the old implementation needed git to produce a
   * positive "these roots differ", and when git failed (container without a usable
   * `.git` indirection, CI tarball, broken worktree gitdir) the two resolutions
   * diverged and the guard silently disabled itself. Here a git failure can only
   * *remove* refusals, never grant permission, and the unconditional condition (1)
   * still stands -- so the guard degrades to "tempdir only", never to "off".
   */
  private isProvenIsolatedFromRealState(target: string): boolean {
    const tmpRoot = this.realpathOfNearestExisting(os.tmpdir());
    const resolved = this.realpathOfNearestExisting(target);

    if (!(resolved === tmpRoot || resolved.startsWith(tmpRoot + path.sep))) {
      return false;
    }

    // Two roots are vetoed, not one:
    //  - localRoot: the worktree this package is loaded from;
    //  - mainRoot:  the canonical main worktree of that repository, which matters
    //               when the package is loaded from inside a task worktree and the
    //               local resolution therefore narrows to that worktree.
    // Both comparisons are exact matches (the root itself and its root state file),
    // so adding `mainRoot` can never remove a refusal `localRoot` already makes --
    // it can only ever refuse, never grant permission the pre-#244 resolver
    // withheld. The converse does NOT hold: while the main-root probe resolves
    // (git >= 2.31, standard `.git` layout) the veto is a superset of the
    // pre-#244 one, but if that probe fails or returns unusable output `mainRoot`
    // degrades to this package's own directory and the main-root veto is absent.
    const localRoot = path.resolve(this.discoverWorkspaceRoot(__dirname));
    const mainRoot = this.discoverMainWorktreeRoot();

    for (const root of new Set([localRoot, mainRoot])) {
      if (resolved === root || resolved === path.resolve(root, DEFAULT_STATE_DIR, DEFAULT_STATE_FILE)) {
        return false;
      }
    }

    return true;
  }

  /**
   * Extra paths a workspace-wide reset can destroy. `resetTask`/`resetAll`
   * derive their deletion targets from `workspaceRoot` rather than from
   * `stateFilePath`, so that root must be proven isolated as well.
   */
  private workspaceResetTargets(): string[] {
    return [
      this.workspaceRoot,
      path.join(this.workspaceRoot, DEFAULT_STATE_DIR, DEFAULT_STATE_FILE),
      path.join(this.workspaceRoot, DEFAULT_STATE_DIR, DEFAULT_TASKS_STATE_DIR)
    ];
  }

  /**
   * True when this process is a TEST RUN (issue #298).
   *
   * The guard exists to stop an operator/CLI command from writing another
   * task's checkpoint while standing in a worktree. A test process that seeds
   * a fixture issue must not be refused for the cwd it happens to run in.
   *
   * Issue #412: the ADVERTISED hatch is the tool-owned
   * `AGYLOOP_ALLOW_WORKTREE_ISSUE_MISMATCH=1`. `NODE_TEST_CONTEXT` survives only
   * as a silent backward-compatible alias: `node --test` sets it on every
   * test-file child, and the suite's temp-state writes rely on that ambient
   * value. It is never advertised, because Node's own runner reads it to detect
   * a nested run and skips every test file when it is set.
   *
   * Deliberately NOT reused by `validateSmokeTestIsolation`: that policy is
   * about reaching REAL state and is stricter.
   */
  private isTestCaseRun(): boolean {
    return (
      process.env[ENV_NODE_ENV] === ENV_NODE_VALUE_TEST ||
      Boolean(process.env[ENV_NODE_TEST_CONTEXT]) ||
      process.env[ENV_ALLOW_WORKTREE_ISSUE_MISMATCH] === ENV_FLAG_ENABLED
    );
  }

  private validateWorktreeIssueMatch(snapshot: StateMachineSnapshot): void {
    if (this.allowWorktreeIssueMismatch === true) {
      return;
    }
    if (this.allowWorktreeIssueMismatch === undefined && this.isTestCaseRun()) {
      return;
    }

    const inferredIssue = IssueNumber.inferFromPath(process.cwd());
    if (inferredIssue !== null && snapshot.issue !== undefined && snapshot.issue !== inferredIssue) {
      throw new StateStorageError(
        this.stateFilePath,
        'write',
        `Cannot save state for issue ${snapshot.issue} from inside worktree for issue ${inferredIssue}. Use read-only commands inside worktrees.`
      );
    }
  }

  public save(snapshot: StateMachineSnapshot): void {
    this.validateSmokeTestIsolation('write');
    this.validateWorktreeIssueMatch(snapshot);

    const ledger = new FileEventLedger({ stateFilePath: this.stateFilePath });
    const ledgerExists = ledger.exists();
    let previous: StateMachineSnapshot | null = null;

    if (ledgerExists) {
      const verification = ledger.verify();
      if (!verification.ok) {
        throw new StateStorageError(
          this.stateFilePath,
          'write',
          verification.error?.message ??
            `Ledger chain invalid at seq ${verification.seq ?? 1}`
        );
      }
      previous = ledger.deriveSnapshot();
    } else if (fs.existsSync(this.stateFilePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.stateFilePath, 'utf8'));
        if (isStateMachineSnapshot(parsed)) {
          previous = parsed;
        }
      } catch {
        previous = null;
      }
    }

    try {
      if (!ledgerExists && previous !== null) {
        ledger.ensureSeeded(previous);
      }
      if (previous === null) {
        ledger.append({
          type: 'INIT',
          actor: 'cli:state',
          stage: snapshot.currentStage || 'UNKNOWN',
          payload: { snapshot }
        });
      } else {
        const eventTypes = deriveStateEventTypes(previous, snapshot);
        for (const type of eventTypes) {
          ledger.append({
            type,
            actor: 'cli:state',
            stage: snapshot.currentStage || 'UNKNOWN',
            payload: {
              snapshot,
              ...(type === 'TRANSITION'
                ? { from: previous.currentStage ?? null, to: snapshot.currentStage ?? null }
                : {})
            }
          });
        }
      }
      const serialized = JSON.stringify(snapshot, null, 2) + '\n';
      writeFileAtomicSync(this.stateFilePath, serialized);
    } catch (err) {
      if (err instanceof StateStorageError) {
        throw err;
      }
      throw new StateStorageError(
        this.stateFilePath,
        'write',
        `Failed to save state checkpoint to ${this.stateFilePath}`,
        err
      );
    }
  }

  public appendEvent(input: AppendLedgerEventInput): LedgerEvent {
    this.validateSmokeTestIsolation('write');
    const ledger = new FileEventLedger({ stateFilePath: this.stateFilePath });
    if (!ledger.exists()) {
      if (fs.existsSync(this.stateFilePath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(this.stateFilePath, 'utf8'));
          if (isStateMachineSnapshot(parsed)) {
            ledger.ensureSeeded(parsed);
          }
        } catch {
          // A corrupt legacy checkpoint is not evidence for an INIT seed.
        }
      }
    }
    return ledger.append(input);
  }

  public verifyLedger(): LedgerVerificationResult {
    return new FileEventLedger({ stateFilePath: this.stateFilePath }).verify();
  }

  public listLedgerFiles(): string[] {
    const ledgerRoot = path.join(this.workspaceRoot, DEFAULT_STATE_DIR, 'ledger');
    const found: string[] = [];
    const scan = (dir: string): void => {
      if (!fs.existsSync(dir)) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          scan(full);
        } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
          found.push(full);
        }
      }
    };
    scan(ledgerRoot);
    return found.sort();
  }

  public rebuildStateFromLedger(): StateMachineSnapshot | null {
    const ledger = new FileEventLedger({ stateFilePath: this.stateFilePath });
    if (!ledger.exists()) {
      return null;
    }
    const verification = ledger.verify();
    if (!verification.ok) {
      throw new StateStorageError(
        this.stateFilePath,
        'read',
        verification.error?.message ?? `Ledger chain invalid at seq ${verification.seq ?? 1}`
      );
    }
    const snapshot = ledger.deriveSnapshot();
    if (snapshot === null) {
      try {
        if (fs.existsSync(this.stateFilePath)) {
          fs.unlinkSync(this.stateFilePath);
        }
      } catch {
        // The cache is rebuildable; a failure to clear it is not fatal here.
      }
      return null;
    }
    this.validateSmokeTestIsolation('write');
    this.validateWorktreeIssueMatch(snapshot);
    writeFileAtomicSync(this.stateFilePath, JSON.stringify(snapshot, null, 2) + '\n');
    return snapshot;
  }

  /**
   * Append a RESET event to the addressed ledger when a ledger or checkpoint
   * exists, seeding a legacy checkpoint as INIT first. Returns true when an
   * event was appended.
   */
  private appendResetEventForStatePath(
    stateFilePath: string,
    scope: 'root' | 'task' | 'all',
    issue: number | null
  ): boolean {
    const ledgerPaths = FileEventLedger.resolveLedgerPaths(stateFilePath);
    const ledger = new FileEventLedger({ ledgerPath: ledgerPaths.ledgerPath });
    const hasLedger = ledger.exists();
    const hasCheckpoint = fs.existsSync(stateFilePath);
    if (!hasLedger && !hasCheckpoint) {
      return false;
    }

    let stage = 'UNKNOWN';
    let derivedIssue = issue;
    if (hasLedger) {
      const verification = ledger.verify();
      if (!verification.ok) {
        throw new StateStorageError(
          stateFilePath,
          'delete',
          verification.error?.message ??
            `Ledger chain invalid at seq ${verification.seq ?? 1}`
        );
      }
      const derived = ledger.deriveSnapshot();
      if (derived) {
        stage = derived.currentStage || 'UNKNOWN';
        if (derivedIssue === null && typeof derived.issue === 'number') {
          derivedIssue = derived.issue;
        }
      }
    } else if (hasCheckpoint) {
      try {
        const parsed = JSON.parse(fs.readFileSync(stateFilePath, 'utf8'));
        if (isStateMachineSnapshot(parsed)) {
          ledger.ensureSeeded(parsed);
          stage = parsed.currentStage || 'UNKNOWN';
          if (derivedIssue === null && typeof parsed.issue === 'number') {
            derivedIssue = parsed.issue;
          }
        }
      } catch {
        // A corrupt legacy checkpoint is still reset; history cannot be seeded.
      }
    }

    ledger.append({
      type: 'RESET',
      actor: 'cli:reset',
      stage,
      payload: { scope, issue: derivedIssue, snapshot: null }
    });
    return true;
  }

  public reset(): void {
    this.validateSmokeTestIsolation('delete');
    try {
      this.appendResetEventForStatePath(this.stateFilePath, 'root', null);
      if (fs.existsSync(this.stateFilePath)) {
        fs.unlinkSync(this.stateFilePath);
      }
    } catch (err) {
      if (err instanceof StateStorageError) {
        throw err;
      }
      throw new StateStorageError(
        this.stateFilePath,
        'delete',
        `Failed to remove state checkpoint file at ${this.stateFilePath}`,
        err
      );
    }
  }

  /**
   * Removes the task checkpoint for `issue` and reports whether a file was
   * ACTUALLY removed.
   *
   * The filename is built from a strictly parsed number, so `tasks/999abc.json`
   * can never be constructed (issue #250). The boolean is what lets the caller
   * distinguish "cleared" from "there was nothing to clear" — `reset` must not
   * claim a reset it did not perform.
   */
  public resetTask(issue: number): boolean {
    const taskFile = path.join(
      this.workspaceRoot,
      DEFAULT_STATE_DIR,
      DEFAULT_TASKS_STATE_DIR,
      `${issue}.json`
    );
    this.validateSmokeTestIsolation('delete', [
      ...this.workspaceResetTargets(),
      ...this.ledgerTargetsFor(taskFile)
    ]);
    const ledgerPaths = FileEventLedger.resolveLedgerPaths(taskFile);
    const ledger = new FileEventLedger({ ledgerPath: ledgerPaths.ledgerPath });
    const hasCheckpoint = fs.existsSync(taskFile);
    const hasLedger = ledger.exists();
    if (!hasCheckpoint && !hasLedger) {
      return false;
    }
    try {
      this.appendResetEventForStatePath(taskFile, 'task', issue);
      if (hasCheckpoint) {
        fs.unlinkSync(taskFile);
      }
      return true;
    } catch (err) {
      if (err instanceof StateStorageError) {
        throw err;
      }
      throw new StateStorageError(
        taskFile,
        'delete',
        `Failed to remove task state file at ${taskFile}`,
        err
      );
    }
  }

  private issueFromTaskStatePath(statePath: string): number | null {
    if (path.basename(path.dirname(statePath)) !== DEFAULT_TASKS_STATE_DIR) {
      return null;
    }
    const base = path.basename(statePath);
    const match = base.match(/^(\d+)\.json$/);
    return match ? Number(match[1]) : null;
  }

  public resetAll(): void {
    const rootStateFile = path.join(this.workspaceRoot, DEFAULT_STATE_DIR, DEFAULT_STATE_FILE);
    const tasksDir = path.join(this.workspaceRoot, DEFAULT_STATE_DIR, DEFAULT_TASKS_STATE_DIR);
    const statePaths = new Set<string>([rootStateFile, this.stateFilePath]);

    if (fs.existsSync(tasksDir)) {
      try {
        for (const file of fs.readdirSync(tasksDir)) {
          if (file.endsWith('.json')) {
            statePaths.add(path.join(tasksDir, file));
          }
        }
      } catch {
        // Ignore directory read error
      }
    }
    for (const ledgerFile of this.listLedgerFiles()) {
      statePaths.add(FileEventLedger.resolveStatePathFromLedger(ledgerFile));
    }

    const ledgerTargets = Array.from(statePaths).flatMap((statePath) =>
      this.ledgerTargetsFor(statePath)
    );
    this.validateSmokeTestIsolation('delete', [
      ...this.workspaceResetTargets(),
      ...ledgerTargets
    ]);

    // Append RESET to every addressed ledger before removing cache files.
    for (const statePath of statePaths) {
      try {
        this.appendResetEventForStatePath(
          statePath,
          'all',
          this.issueFromTaskStatePath(statePath)
        );
      } catch {
        // Never let one ledger stop the purge of the remaining cache files.
      }
    }

    // 1. Remove root state file
    try {
      if (fs.existsSync(rootStateFile)) {
        fs.unlinkSync(rootStateFile);
      }
    } catch {
      // Continue to tasks dir
    }

    // 2. Remove all task state files in tasks dir
    try {
      if (fs.existsSync(tasksDir)) {
        const files = fs.readdirSync(tasksDir);
        for (const file of files) {
          if (file.endsWith('.json')) {
            try {
              fs.unlinkSync(path.join(tasksDir, file));
            } catch {
              // Ignore individual delete error
            }
          }
        }
      }
    } catch {
      // Ignore directory read error
    }

    // 3. Also unlink current stateFilePath if distinct
    if (this.stateFilePath !== rootStateFile && fs.existsSync(this.stateFilePath)) {
      try {
        fs.unlinkSync(this.stateFilePath);
      } catch {
        // Ignore
      }
    }
  }

  /**
   * Scans and returns all known task snapshots and the singleton snapshot.
   * Ledgers are authoritative: when one exists for a state path, its derived
   * snapshot wins over the cache (and a ledger-only state is included even
   * when the cache file was deleted).
   */
  public listAllStates(): StateMachineSnapshot[] {
    const byStatePath = new Map<string, StateMachineSnapshot | null>();
    const rootStateFile = path.join(this.workspaceRoot, DEFAULT_STATE_DIR, DEFAULT_STATE_FILE);
    const tasksDir = path.join(this.workspaceRoot, DEFAULT_STATE_DIR, DEFAULT_TASKS_STATE_DIR);

    for (const ledgerFile of this.listLedgerFiles()) {
      const statePath = FileEventLedger.resolveStatePathFromLedger(ledgerFile);
      try {
        const ledger = new FileEventLedger({ ledgerPath: ledgerFile });
        const verification = ledger.verify();
        if (!verification.ok) {
          continue;
        }
        const derived = ledger.deriveSnapshot();
        byStatePath.set(
          statePath,
          derived && derived.currentStage ? derived : null
        );
      } catch {
        // Gracefully ignore corrupt or unreadable ledgers.
      }
    }

    if (fs.existsSync(rootStateFile) && !byStatePath.has(rootStateFile)) {
      try {
        const content = fs.readFileSync(rootStateFile, 'utf8');
        const snapshot = JSON.parse(content) as StateMachineSnapshot;
        if (snapshot && snapshot.currentStage) {
          byStatePath.set(rootStateFile, snapshot);
        }
      } catch {
        // Gracefully ignore corrupt or invalid state files
      }
    }

    if (fs.existsSync(tasksDir)) {
      try {
        const files = fs.readdirSync(tasksDir);
        for (const file of files) {
          if (!file.endsWith('.json')) {
            continue;
          }
          const taskFilePath = path.join(tasksDir, file);
          if (byStatePath.has(taskFilePath)) {
            continue;
          }
          try {
            const content = fs.readFileSync(taskFilePath, 'utf8');
            const snapshot = JSON.parse(content) as StateMachineSnapshot;
            if (snapshot && snapshot.currentStage) {
              byStatePath.set(taskFilePath, snapshot);
            }
          } catch {
            // Gracefully ignore corrupt or invalid task state files
          }
        }
      } catch {
        // Gracefully ignore directory read errors
      }
    }

    const results: StateMachineSnapshot[] = [];
    for (const snapshot of byStatePath.values()) {
      if (snapshot && snapshot.currentStage) {
        results.push(snapshot);
      }
    }
    return results;
  }
}
