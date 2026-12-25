/**
 * codeloop - WorktreeDescriptor Value Object (Domain Layer)
 *
 * Immutable, self-validating value object representing an isolated git worktree session.
 * Pure domain value object: zero external dependencies, zero direct I/O.
 */

import { ValidationError } from '../errors';
import { DEFAULT_WORKTREES_DIR } from '../defaults';
import { DEFAULT_TASK_BRANCH_PREFIX } from '../defaults';
import { IssueNumber } from './issue-number';

export interface WorktreeDescriptorProps {
  readonly taskId: string | number;
  readonly worktreePath: string;
  readonly branch: string;
  readonly baseBranch: string;
  readonly slug?: string;
  readonly isIsolated?: boolean;
  /**
   * Tip commit of a pre-existing local branch that was reused when the worktree
   * was created (#264). Presence of the field IS the reuse signal; undefined on
   * a freshly created branch.
   */
  readonly reusedBranchCommit?: string;
  /**
   * Git reports the registration `prunable` (its directory is gone), issue
   * #340 in #339. Defaults `false`; the key is serialised ONLY when true so
   * existing fixtures' key sets do not change.
   */
  readonly prunable?: boolean;
}

export class WorktreeDescriptor {
  public readonly taskId: string;
  public readonly worktreePath: string;
  public readonly branch: string;
  public readonly baseBranch: string;
  public readonly slug: string;
  public readonly isIsolated: boolean;
  public readonly reusedBranchCommit: string | undefined;
  public readonly prunable: boolean;

  constructor(props: WorktreeDescriptorProps) {
    if (!props.taskId && props.taskId !== 0) {
      throw new ValidationError('taskId', props.taskId, 'Worktree taskId must not be empty.');
    }
    const cleanTaskId = String(props.taskId).trim();
    if (!cleanTaskId) {
      throw new ValidationError('taskId', props.taskId, 'Worktree taskId must not be blank.');
    }

    const cleanPath = (props.worktreePath || '').trim();
    if (!cleanPath) {
      throw new ValidationError('worktreePath', props.worktreePath, 'Worktree path must not be blank.');
    }

    const cleanBranch = (props.branch || '').trim();
    if (!cleanBranch) {
      throw new ValidationError('branch', props.branch, 'Worktree branch must not be blank.');
    }

    const cleanBase = (props.baseBranch || '').trim();
    if (!cleanBase) {
      throw new ValidationError('baseBranch', props.baseBranch, 'Worktree baseBranch must not be blank.');
    }

    this.taskId = cleanTaskId;
    this.worktreePath = cleanPath;
    this.branch = cleanBranch;
    this.baseBranch = cleanBase;
    this.slug = props.slug !== undefined ? props.slug.trim() : WorktreeDescriptor.extractSlugFromBranch(cleanBranch, cleanTaskId);
    this.isIsolated = props.isIsolated ?? true;
    const cleanReusedCommit = props.reusedBranchCommit ? props.reusedBranchCommit.trim() : '';
    this.reusedBranchCommit = cleanReusedCommit ? cleanReusedCommit : undefined;
    this.prunable = props.prunable === true;

    Object.freeze(this);
  }

  public static create(props: WorktreeDescriptorProps): WorktreeDescriptor {
    return new WorktreeDescriptor(props);
  }

  /**
   * Generates a clean URL/branch-safe kebab-case slug from arbitrary title string.
   */
  public static slugify(text: string): string {
    if (!text) return '';
    return text
      .toLowerCase()
      .replace(/\[[^\]]*\]/g, '') // remove bracketed tags like [Feature]
      .replace(/[^a-z0-9]+/g, '-') // convert non-alphanumeric chars to hyphens
      .replace(/^-+|-+$/g, '') // strip leading and trailing hyphens
      .replace(/-+/g, '-'); // collapse multiple hyphens
  }

  /**
   * Formats deterministic task branch name: task/<task-id>-<slug> or task/<task-id>
   */
  public static formatBranchName(
    taskId: string | number,
    slug?: string,
    prefix: string = DEFAULT_TASK_BRANCH_PREFIX
  ): string {
    const cleanId = String(taskId).trim();
    const cleanSlug = slug ? WorktreeDescriptor.slugify(slug) : '';
    const branchSuffix = cleanSlug ? `${cleanId}-${cleanSlug}` : cleanId;
    return `${prefix}${branchSuffix}`;
  }

  /**
   * Formats standard worktree relative directory path: .worktrees/<task-id>
   */
  public static formatWorktreePath(
    taskId: string | number,
    baseDir: string = DEFAULT_WORKTREES_DIR
  ): string {
    const cleanId = String(taskId).trim();
    const cleanDir = baseDir.replace(/\/+$/, '');
    return `${cleanDir}/${cleanId}`;
  }

  private static extractSlugFromBranch(branch: string, taskId: string): string {
    const cleanBranch = branch.replace(/^.*(?:task|fix)\//, '');
    const prefix = `${taskId}-`;
    if (cleanBranch.startsWith(prefix)) {
      return cleanBranch.substring(prefix.length);
    }
    return cleanBranch === taskId ? '' : cleanBranch;
  }

  public equals(other: WorktreeDescriptor | null | undefined): boolean {
    if (!other) return false;
    return (
      this.taskId === other.taskId &&
      this.worktreePath === other.worktreePath &&
      this.branch === other.branch &&
      this.baseBranch === other.baseBranch
    );
  }

  public toJSON(): Record<string, unknown> {
    return {
      taskId: this.taskId,
      worktreePath: this.worktreePath,
      branch: this.branch,
      baseBranch: this.baseBranch,
      slug: this.slug,
      isIsolated: this.isIsolated,
      // Trace metadata: included only when a pre-existing local branch was reused,
      // so the key set of a non-reusing descriptor stays exactly as before (#264).
      ...(this.reusedBranchCommit !== undefined ? { reusedBranchCommit: this.reusedBranchCommit } : {}),
      // Same conditional-key pattern (#339 item 5): an ACTIVE registration
      // serialises exactly as it always did; only `prunable` adds the key.
      ...(this.prunable ? { prunable: true } : {})
    };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  public static fromJSON(json: any): WorktreeDescriptor {
    if (!json || typeof json !== 'object') {
      throw new ValidationError('worktree', json, 'WorktreeDescriptor json must be an object.');
    }
    const pathStr = typeof json.worktreePath === 'string' ? json.worktreePath : '';
    const inferredIssue = IssueNumber.inferFromPath(pathStr);
    const inferredId = inferredIssue !== null ? String(inferredIssue) : 'adhoc';
    const reusedCommit =
      typeof json.reusedBranchCommit === 'string' && json.reusedBranchCommit.trim()
        ? json.reusedBranchCommit.trim()
        : undefined;

    return new WorktreeDescriptor({
      taskId: json.taskId !== undefined && json.taskId !== null && json.taskId !== '' ? json.taskId : inferredId,
      worktreePath: json.worktreePath,
      branch: json.branch,
      baseBranch: json.baseBranch,
      slug: json.slug,
      isIsolated: json.isIsolated,
      reusedBranchCommit: reusedCommit,
      prunable: json.prunable === true
    });
  }
}
