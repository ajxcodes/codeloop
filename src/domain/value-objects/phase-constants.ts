/**
 * codeloop - Phase orchestration constants (issue #593)
 *
 * Single source for phase stop/evaluation codes, default timeout/wait values
 * and phase regex patterns, so domain/application/infrastructure never repeat
 * inline literals.
 */

import {
  DEFAULT_CI_GRACE_SECONDS,
  DEFAULT_CI_INTERVAL_SECONDS,
  DEFAULT_CI_TIMEOUT_SECONDS,
  DEFAULT_SMOKE_TIMEOUT_SECONDS
} from '../defaults';
import { MAX_REVIEW_DISPATCH_LOOPS } from '../vocabulary';

export const PHASE_SCHEMA_VERSION = 1 as const;

export const PHASE_DEFAULT_BASE_BRANCH = 'main' as const;

export const PHASE_DEFAULT_TAG_PREFIX = 'v' as const;

export const PHASE_DEFAULT_MAX_ROUNDS = MAX_REVIEW_DISPATCH_LOOPS;

export const PHASE_DEFAULT_WAIT_POLICY = Object.freeze({
  checkTimeoutSeconds: DEFAULT_CI_TIMEOUT_SECONDS,
  checkIntervalSeconds: DEFAULT_CI_INTERVAL_SECONDS,
  noChecksGraceSeconds: DEFAULT_CI_GRACE_SECONDS,
  commentGraceSeconds: DEFAULT_CI_GRACE_SECONDS,
  maxTriageRounds: PHASE_DEFAULT_MAX_ROUNDS,
  maxReviewRounds: PHASE_DEFAULT_MAX_ROUNDS
});

export const PHASE_DEFAULT_TAG_WAIT_TIMEOUT_SECONDS = DEFAULT_CI_TIMEOUT_SECONDS;
export const PHASE_DEFAULT_VERIFY_TIMEOUT_SECONDS = DEFAULT_SMOKE_TIMEOUT_SECONDS;
export const PHASE_DEFAULT_CHECK_TIMEOUT_SECONDS = DEFAULT_SMOKE_TIMEOUT_SECONDS;

export const PHASE_REGEX_PHASE_ID = /^[a-z0-9][a-z0-9._-]*$/;
export const PHASE_REGEX_CHECK_ID = /^[A-Za-z0-9._-]+$/;
export const PHASE_REGEX_SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
export const PHASE_REGEX_DRIVE_PREFIX = /^[A-Za-z]:/;
export const PHASE_REGEX_PATH_SEPARATOR = /[\\/]+/;
export const PHASE_REGEX_MERGE_HEAD_HINT = /head|commit/i;
export const PHASE_REGEX_MERGE_CHANGE_HINT = /match|different|changed/i;
export const PHASE_REGEX_CONFLICT_HINT = /conflict/i;
export const PHASE_REGEX_EXPECTED_RELEASE_LABEL = /expected release label/i;
export const PHASE_REGEX_WHITESPACE_RUN = /\s+/;

export const PHASE_DEFAULT_TIMEOUTS = Object.freeze({
  tagWaitSeconds: PHASE_DEFAULT_TAG_WAIT_TIMEOUT_SECONDS,
  verifySeconds: PHASE_DEFAULT_VERIFY_TIMEOUT_SECONDS,
  checkSeconds: PHASE_DEFAULT_CHECK_TIMEOUT_SECONDS
});

/** Stop/evaluation reason codes shared across phase orchestration layers. */
export const PHASE_STOP_CODES = Object.freeze({
  MALFORMED_DEFINITION: 'malformed_definition',
  DEFINITION_MISSING: 'definition_missing',
  CORRUPT_STATE: 'corrupt_state',
  COLLECTOR_ALREADY_MERGED: 'collector_already_merged',
  COLLECTOR_DIVERGED: 'collector_diverged',
  COLLECTOR_NON_FAST_FORWARD: 'collector_non_fast_forward',
  DIRTY_WORKTREE: 'dirty_worktree',
  MILESTONE_MISSING: 'milestone_missing',
  ISSUE_MISSING: 'issue_missing',
  ISSUE_OUTSIDE_MILESTONE: 'issue_outside_milestone',
  BRANCH_MISMATCH: 'branch_mismatch',
  PR_UNRESOLVED: 'pr_unresolved',
  PR_MISSING: 'pr_missing',
  PR_AMBIGUOUS: 'pr_ambiguous',
  PR_BASE_MISMATCH: 'pr_base_mismatch',
  PR_HEAD_MISMATCH: 'pr_head_mismatch',
  PR_HEAD_UNKNOWN: 'pr_head_unknown',
  PR_HEAD_SHA_CHANGED: 'pr_head_sha_changed',
  PR_CLOSED_UNMERGED: 'pr_closed_unmerged',
  MERGE_COMMIT_UNVERIFIABLE: 'merge_commit_unverifiable',
  CHECKS_FAILED: 'checks_failed',
  CHECKS_TIMEOUT: 'checks_timeout',
  CHECKS_INFRA_ERROR: 'checks_infra_error',
  CHECKS_PENDING: 'checks_pending',
  NO_CHECKS_BLOCKED: 'no_checks_blocked',
  COMMENT_GRACE_PENDING: 'comment_grace_pending',
  TRIAGE_ROUND_CAP: 'triage_round_cap',
  REVIEW_ROUND_CAP: 'review_round_cap',
  MERGE_CONFLICT: 'merge_conflict',
  SYNC_INCOMPLETE: 'sync_incomplete',
  ISSUE_CLOSURE_UNVERIFIED: 'issue_closure_unverified',
  RELEASE_ISSUES_OPEN: 'release_issues_open',
  RELEASE_LABEL_MISMATCH: 'release_label_mismatch',
  RELEASE_PR_MISSING: 'release_pr_missing',
  RELEASE_CHECKS_FAILED: 'release_checks_failed',
  RELEASE_VERSION_MISMATCH: 'release_version_mismatch',
  RECORD_REFUSED: 'record_refused',
  PRE_BUMP_FAILED: 'pre_bump_failed',
  TAG_TIMEOUT: 'tag_timeout',
  TAG_MISMATCH: 'tag_mismatch',
  UNEXPECTED_TAG: 'unexpected_tag',
  RELEASE_VERIFICATION_FAILED: 'release_verification_failed',
  POST_RELEASE_FAILED: 'post_release_failed',
  POST_RELEASE_BLOCKED: 'post_release_blocked',
  REPORTING_UNAVAILABLE: 'reporting_unavailable',
  CAPABILITY_MISSING: 'capability_missing',
  INVALID_STATE: 'invalid_state',
  RESET_REFUSED: 'reset_refused'
});

export type PhaseStopCode = (typeof PHASE_STOP_CODES)[keyof typeof PHASE_STOP_CODES];

export const PHASE_ISSUE_STATES = Object.freeze({
  OPEN: 'OPEN',
  CLOSED: 'CLOSED',
  MERGED: 'MERGED'
});
