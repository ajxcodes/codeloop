/**
 * codeloop - GitHubGateway compatibility shim
 *
 * Legacy GitHub-named port types now alias the platform-neutral
 * VcsPlatformGateway contract.
 */

export type {
  VcsPlatformGateway as GitHubGateway,
  VcsGatewayOptions as GitHubGatewayOptions,
  VcsComment as GitHubComment,
  VcsIssueMilestone as GitHubIssueMilestone,
  VcsIssueData as GitHubIssueData,
  VcsPullRequestData as GitHubPullRequestData,
  VcsPullRequestComment as PullRequestReviewComment,
  VcsReviewThread as ReviewThread,
  VcsReviewThread as UnresolvedReviewThread,
  VcsCommentCategory as PRCommentCategory,
  VcsCommentSurface as PRCommentSurface,
  VcsMilestoneSummary as GitHubMilestoneSummary,
  VcsCheckStatus as GitHubCheckStatus,
  VcsCheckStatusOptions as GitHubCheckStatusOptions,
  VcsFailedCheck as GitHubFailedCheck,
  VcsCheckLog as GitHubCheckLog
} from './vcs-platform-gateway';

export { formatIssueForPrompt } from './vcs-platform-gateway';
