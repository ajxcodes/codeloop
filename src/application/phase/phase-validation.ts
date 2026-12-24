/**
 * codeloop - Phase definition validation and live context resolution (#593)
 */

import {
  BranchInferenceEngine,
  PhaseDefinition,
  PhaseOrchestrationError,
  PHASE_STOP_CODES
} from '../../domain';
import type { GitHubGateway, PhaseGitGateway, PhaseDefinitionRepository } from '../../ports';
import type {
  ResolvedPhaseContext,
  ResolvedPhaseIssue,
  PhaseValidationDependencies
} from './types';
import { loadDefinitionOrThrow } from './phase-shared';

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function loadPhaseDefinition(
  repository: PhaseDefinitionRepository,
  argument: string,
  workspaceDir: string
): Promise<{ readonly definition: PhaseDefinition; readonly definitionPath: string }> {
  return loadDefinitionOrThrow(repository, argument, workspaceDir);
}

export async function resolveAndValidatePhase(input: {
  readonly definition: PhaseDefinition;
  readonly definitionPath: string;
  readonly gitGateway: PhaseGitGateway;
  readonly githubGateway?: GitHubGateway;
  readonly workspaceDir: string;
}): Promise<ResolvedPhaseContext> {
  const { definition, gitGateway, githubGateway, workspaceDir } = input;
  const workspaceRoot = await gitGateway.resolveWorkspaceRoot(workspaceDir);
  const currentBranch = await gitGateway.currentBranch(workspaceRoot);
  const branches = [...(await gitGateway.listBranches(workspaceRoot))];

  const mergedBranches: string[] = [];
  for (const branch of branches) {
    if (branch === definition.baseBranch) continue;
    try {
      if (await gitGateway.isAncestor(branch, definition.baseBranch, workspaceRoot)) {
        mergedBranches.push(branch);
      }
    } catch {
      // An unreadable branch is not evidence it is merged.
    }
  }
  if (branches.includes(definition.collectorBranch)) {
    let merged = false;
    try {
      merged = await gitGateway.isAncestor(
        definition.collectorBranch,
        definition.baseBranch,
        workspaceRoot
      );
    } catch {
      // An unreadable ancestry probe is not proof the collector is merged.
    }
    if (merged || mergedBranches.includes(definition.collectorBranch)) {
      throw new PhaseOrchestrationError(
        PHASE_STOP_CODES.COLLECTOR_ALREADY_MERGED,
        `Collector branch '${definition.collectorBranch}' is already merged into base branch '${definition.baseBranch}'.`
      );
    }
  }

  if (!githubGateway) {
    throw new PhaseOrchestrationError(
      PHASE_STOP_CODES.CAPABILITY_MISSING,
      'GitHub gateway is required to validate a phase definition.'
    );
  }

  const milestone = await resolveMilestone(definition, githubGateway, workspaceRoot);

  if (!githubGateway.fetchIssueStrict) {
    throw new PhaseOrchestrationError(
      PHASE_STOP_CODES.CAPABILITY_MISSING,
      'GitHub gateway lacks fetchIssueStrict; cannot validate the umbrella issue or ordered issues.'
    );
  }
  let umbrellaIssue;
  try {
    umbrellaIssue = await Promise.resolve(
      githubGateway.fetchIssueStrict(definition.umbrellaIssue, { cwd: workspaceRoot })
    );
  } catch (err) {
    throw new PhaseOrchestrationError(
      PHASE_STOP_CODES.ISSUE_MISSING,
      `Tracking umbrella issue #${definition.umbrellaIssue} could not be read: ${errorMessage(err)}`,
      { issue: definition.umbrellaIssue }
    );
  }

  let milestoneIssueNumbers: Set<number> | null = null;
  if (githubGateway.listMilestoneIssues) {
    try {
      const list = await Promise.resolve(
        githubGateway.listMilestoneIssues(milestone.title, { cwd: workspaceRoot })
      );
      milestoneIssueNumbers = new Set(
        list.map((issue) => issue.number).filter((n) => Number.isInteger(n) && n > 0)
      );
    } catch (err) {
      throw new PhaseOrchestrationError(
        PHASE_STOP_CODES.MILESTONE_MISSING,
        `Could not list issues for milestone '${milestone.title}': ${errorMessage(err)}`,
        { milestone: milestone.title }
      );
    }
  }

  const resolvedIssues: ResolvedPhaseIssue[] = [];
  for (const entry of definition.issues) {
    let issueData;
    try {
      issueData = await Promise.resolve(
        githubGateway.fetchIssueStrict(entry.number, { cwd: workspaceRoot })
      );
    } catch (err) {
      throw new PhaseOrchestrationError(
        PHASE_STOP_CODES.ISSUE_MISSING,
        `Ordered issue #${entry.number} could not be read: ${errorMessage(err)}`,
        { issue: entry.number }
      );
    }
    const issueMilestone = issueData.milestone?.title ?? null;
    if (issueMilestone !== milestone.title) {
      throw new PhaseOrchestrationError(
        PHASE_STOP_CODES.ISSUE_OUTSIDE_MILESTONE,
        `Issue #${entry.number} belongs to milestone '${issueMilestone ?? 'none'}', expected '${milestone.title}'.`,
        { issue: entry.number, milestone: milestone.title }
      );
    }
    if (milestoneIssueNumbers !== null && !milestoneIssueNumbers.has(entry.number)) {
      throw new PhaseOrchestrationError(
        PHASE_STOP_CODES.ISSUE_OUTSIDE_MILESTONE,
        `Issue #${entry.number} was not returned in milestone '${milestone.title}'.`,
        { issue: entry.number, milestone: milestone.title }
      );
    }
    const inference = BranchInferenceEngine.infer({
      issueNumber: entry.number,
      issueTitle: issueData.title,
      issueLabels: issueData.labels,
      milestoneTitle: milestone.title,
      availableBranches: [...branches, definition.collectorBranch],
      mergedBranches,
      defaultBranch: definition.baseBranch
    });
    if (
      inference.isMilestoneSealed ||
      inference.isHotfix ||
      inference.baseBranch !== definition.collectorBranch
    ) {
      throw new PhaseOrchestrationError(
        PHASE_STOP_CODES.BRANCH_MISMATCH,
        `Issue #${entry.number} infers base branch '${inference.baseBranch}' but the phase requires collector '${definition.collectorBranch}'.`,
        {
          issue: entry.number,
          inferredBase: inference.baseBranch,
          expectedBase: definition.collectorBranch
        }
      );
    }
    resolvedIssues.push({
      number: entry.number,
      title: issueData.title,
      state: String(issueData.state ?? ''),
      labels: [...issueData.labels],
      rationale: entry.rationale,
      mode: entry.mode,
      risks: [...entry.risks],
      inferredBaseBranch: inference.baseBranch,
      suggestedTaskBranch: inference.suggestedBranch
    });
  }

  return {
    workspaceRoot,
    currentBranch,
    branches,
    mergedBranches,
    milestone,
    umbrellaIssue,
    issues: resolvedIssues
  };
}

async function resolveMilestone(
  definition: PhaseDefinition,
  github: GitHubGateway,
  workspaceRoot: string
): Promise<{ readonly number: number; readonly title: string }> {
  if (github.listMilestoneSummaries) {
    let summaries;
    try {
      summaries = await Promise.resolve(
        github.listMilestoneSummaries({ cwd: workspaceRoot })
      );
    } catch (err) {
      throw new PhaseOrchestrationError(
        PHASE_STOP_CODES.MILESTONE_MISSING,
        `Could not list milestones while resolving '${definition.milestone.title ?? definition.milestone.number ?? 'unknown'}': ${errorMessage(err)}`
      );
    }
    if (definition.milestone.number !== undefined) {
      const found = summaries.find((m) => m.number === definition.milestone.number);
      if (!found) {
        throw new PhaseOrchestrationError(
          PHASE_STOP_CODES.MILESTONE_MISSING,
          `Milestone #${definition.milestone.number} was not found.`,
          { milestone: definition.milestone.number }
        );
      }
      if (definition.milestone.title !== undefined && found.title !== definition.milestone.title) {
        throw new PhaseOrchestrationError(
          PHASE_STOP_CODES.MILESTONE_MISSING,
          `Milestone #${definition.milestone.number} is titled '${found.title}', expected '${definition.milestone.title}'.`,
          { milestone: definition.milestone.title }
        );
      }
      return { number: found.number, title: found.title };
    }
    if (definition.milestone.title !== undefined) {
      const found = summaries.find((m) => m.title === definition.milestone.title);
      if (!found) {
        throw new PhaseOrchestrationError(
          PHASE_STOP_CODES.MILESTONE_MISSING,
          `Milestone '${definition.milestone.title}' was not found.`,
          { milestone: definition.milestone.title }
        );
      }
      return { number: found.number, title: found.title };
    }
  }
  if (!github.listMilestones) {
    throw new PhaseOrchestrationError(
      PHASE_STOP_CODES.CAPABILITY_MISSING,
      'GitHub gateway lacks milestone listing capability; cannot validate the phase milestone.'
    );
  }
  if (definition.milestone.title !== undefined) {
    let titles;
    try {
      titles = await Promise.resolve(github.listMilestones({ cwd: workspaceRoot }));
    } catch (err) {
      throw new PhaseOrchestrationError(
        PHASE_STOP_CODES.MILESTONE_MISSING,
        `Could not list milestones: ${errorMessage(err)}`
      );
    }
    if (!titles.includes(definition.milestone.title)) {
      throw new PhaseOrchestrationError(
        PHASE_STOP_CODES.MILESTONE_MISSING,
        `Milestone '${definition.milestone.title}' was not found.`,
        { milestone: definition.milestone.title }
      );
    }
    return {
      number: definition.milestone.number ?? 0,
      title: definition.milestone.title
    };
  }
  throw new PhaseOrchestrationError(
    PHASE_STOP_CODES.MILESTONE_MISSING,
    `Milestone #${definition.milestone.number ?? 'unknown'} cannot be resolved without milestone summaries.`,
    { milestone: definition.milestone.number }
  );
}

export { PhaseValidationDependencies };
