import { describeWorktreeTruth } from './renderers';
import type { StateRepository } from '../../ports';
import { StateMachineSnapshot, WorktreeDescriptor } from '../../domain';
import { CheckpointScope, resolveCheckpointScope } from '../../application';

/**
 * The ONE command context every task-scoped branch reads
 * (issue #441 Step 2: the repeated per-branch checkpoint/worktree resolution).
 *
 * Each branch used to re-derive the same three questions inline — the
 * authoritative checkpoint scope, the repository to write through and the
 * liveness of the checkpoint's worktree descriptor — and each answered them
 * from slightly different code. The resolver answers all three once and each
 * branch picks the fields it needs.
 *
 * - It composes the UNCHANGED internals: the strict checkpoint scope (called
 *   exactly once, here) and, for `abort` only, the tolerant teardown resolver.
 *   Strict is the default; tolerance is a parameter, not a second family of
 *   call sites.
 * - `worktreeTruth` comes from the SNAPSHOT's descriptor via the existing
 *   liveness classifier (a read-only diagnostic never repairs anything). The
 *   `next` directive consumer keeps classifying the DIRECTIVE's result path —
 *   a different subject — itself.
 * - The strict path still throws on an unreadable NAMED checkpoint, so each
 *   branch keeps its rendered-failure try/catch preamble.
 */
interface CommandContext {
  /** CHOKEPOINT 2 (#250): the repository the branch reads AND writes through. */
  readonly repo: StateRepository;
  /** The authoritative snapshot, null when none could be read (tolerant path). */
  readonly snapshot: StateMachineSnapshot | null;
  /** The resolved authoritative issue; null = the root checkpoint. */
  readonly issue: number | null;
  /** The checkpoint file the scope resolved. */
  readonly path: string;
  /** The descriptor recorded on the snapshot, when one is present. */
  readonly worktree: WorktreeDescriptor | null;
  /** Liveness of the snapshot's own descriptor (issue #282): nothing is repaired here. */
  readonly worktreeTruth: { livePath: string | null; stalePath: string | null };
  /**
   * The tolerant path's failure sentinel (`abort` only): `null` is the
   * "no failure" value, an unknown error otherwise — the abort branch renders
   * it as a `⚠` and continues the teardown. Absent on the strict path, which
   * THROWS instead of reporting.
   */
  readonly error?: unknown;
}

/**
 * Resolves the authoritative checkpoint for a command and returns the scope.
 *
 * CHOKEPOINT 2 (issue #250, Scope A): ONE answer to "which checkpoint is
 * authoritative, and which repository must be read AND written".
 *
 * The scope is ALWAYS resolved from the SAME repository the CLI constructed —
 * never from a repository that a previous scope already narrowed. Resolving a
 * scope from an already-scoped repository drops the ROOT from the candidate set
 * and can select a DIFFERENT file than `status`/`resume` select, which is
 * exactly the disagreement this issue removes. `scope.repo` is therefore only
 * ever a WRITE target; it is never re-resolved.
 */
async function resolveScope(
  stateRepo: StateRepository,
  issue: number | undefined
): Promise<CheckpointScope> {
  return resolveCheckpointScope(stateRepo, issue);
}

/**
 * Resolves the scope for a command whose WORK must not depend on the
 * checkpoint being readable, and reports the failure instead of throwing it.
 *
 * `abort` is the emergency teardown, and a corrupt `tasks/<n>.json` is
 * PRECISELY the state an operator aborts FROM — the resolver's own note says
 * saves use a plain `writeFileSync`, so a crash mid-write leaves a truncated
 * file. The strict resolver deliberately lets an unreadable NAMED checkpoint
 * throw, which is right for a command that must READ the snapshot, and wrong
 * for the one command whose job is to clean up after a broken state: the
 * teardown (process termination, `.git/index.lock` clearing, worktree
 * quarantine, container termination) must still run.
 *
 * The scope is still resolved when it CAN be, so `abort --issue 999` addresses
 * `tasks/999.json`; when it cannot, the repository bound to the SAME issue is
 * used. The abort use case only reads the checkpoint for an OPTIONAL audit log,
 * and that read is already wrapped in a try/catch of its own.
 */
async function resolveScopeTolerantly(
  stateRepo: StateRepository,
  issue: number | undefined
): Promise<{ repo: StateRepository; error: unknown }> {
  // `error` is `unknown`, NOT `unknown | null` — the latter collapses to
  // `unknown` and loses the fact that `null` is the "no failure" sentinel. The
  // caller MUST therefore test `error !== null` explicitly: a truthiness test
  // would silently swallow a thrown `undefined`/`0`/`''` as "no failure".
  try {
    return { repo: (await resolveScope(stateRepo, issue)).repo, error: null };
  } catch (error) {
    let repo = stateRepo;
    if (issue !== undefined && stateRepo.forIssue) {
      try {
        repo = stateRepo.forIssue(issue);
      } catch {
        // The issue itself is unusable — the unscoped repository is the last
        // resort, and the abort use case tolerates an unreadable checkpoint.
        repo = stateRepo;
      }
    }
    return { repo, error };
  }
}

export async function resolveCommandContext(
  stateRepo: StateRepository,
  issueValue: number | undefined,
  opts?: { tolerant?: boolean }
): Promise<CommandContext> {
  if (opts?.tolerant === true) {
    // The ONLY tolerant consumer is `abort`: its teardown must run even when
    // the checkpoint cannot be read, so the context is assembled around the
    // tolerant repository and the failure is reported instead of thrown. A
    // snapshot that could not be read is null, and the descriptor fields are
    // correspondingly absent — the abort use case renders its own ⚠ note.
    const tolerant = await resolveScopeTolerantly(stateRepo, issueValue);
    return {
      repo: tolerant.repo,
      snapshot: null,
      issue: issueValue ?? null,
      path: tolerant.repo.getStateFilePath(),
      worktree: null,
      worktreeTruth: { livePath: null, stalePath: null }
    };
  }

  const scope = await resolveScope(stateRepo, issueValue);
  return {
    repo: scope.repo,
    snapshot: scope.snapshot,
    issue: scope.issue,
    path: scope.path,
    // The snapshot holds the descriptor's serialized JSON record; the context
    // rehydrates it so every consumer reads the same value object.
    worktree: scope.snapshot?.worktree
      ? WorktreeDescriptor.fromJSON(scope.snapshot.worktree)
      : null,
    worktreeTruth: describeWorktreeTruth(
      (scope.snapshot?.worktree?.worktreePath as string | undefined) || null
    )
  };
}
