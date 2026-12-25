import { SystemPromptOptions } from './types';
import { renderSystemPromptForHost, ROLE_PLANNER, DEFAULT_PLANNER_SYSTEM_PROMPT, ROLE_DISCOVERY, DEFAULT_DISCOVERY_SYSTEM_PROMPT, ROLE_IMPLEMENTER, DEFAULT_IMPLEMENTER_SYSTEM_PROMPT, ROLE_GATE, DEFAULT_GATE_SYSTEM_PROMPT, ROLE_REVIEWER, DEFAULT_REVIEWER_SUBAGENT_SYSTEM_PROMPT, ROLE_TRIAGE, ROLE_INGESTER, DEFAULT_INGEST_SYSTEM_PROMPT, buildDefaultTriageSystemPrompt } from '../../domain';
import type { PromptBuilderDeps } from './deps';

export function buildPlannerSystemPrompt(deps: PromptBuilderDeps, options: SystemPromptOptions = {}): string {
  if (deps.promptRepo) {
    return renderSystemPromptForHost(
      deps.promptRepo.loadPrompt(ROLE_PLANNER, {
        promptPath: options.promptPath,
        cwd: options.workspaceDir
      }),
      options.vocabulary
    );
  }
  return renderSystemPromptForHost(DEFAULT_PLANNER_SYSTEM_PROMPT, options.vocabulary);
}

export function buildDiscoverySystemPrompt(deps: PromptBuilderDeps, options: SystemPromptOptions = {}): string {
  if (deps.promptRepo) {
    return renderSystemPromptForHost(
      deps.promptRepo.loadPrompt(ROLE_DISCOVERY, {
        promptPath: options.promptPath,
        cwd: options.workspaceDir
      }),
      options.vocabulary
    );
  }
  return renderSystemPromptForHost(DEFAULT_DISCOVERY_SYSTEM_PROMPT, options.vocabulary);
}

export function buildImplementerSystemPrompt(deps: PromptBuilderDeps, options: SystemPromptOptions = {}): string {
  if (deps.promptRepo) {
    return renderSystemPromptForHost(
      deps.promptRepo.loadPrompt(ROLE_IMPLEMENTER, {
        promptPath: options.promptPath,
        cwd: options.workspaceDir
      }),
      options.vocabulary
    );
  }
  return renderSystemPromptForHost(DEFAULT_IMPLEMENTER_SYSTEM_PROMPT, options.vocabulary);
}

export function buildGateSystemPrompt(deps: PromptBuilderDeps, options: SystemPromptOptions = {}): string {
  if (deps.promptRepo) {
    return renderSystemPromptForHost(
      deps.promptRepo.loadPrompt(ROLE_GATE, {
        promptPath: options.promptPath,
        cwd: options.workspaceDir
      }),
      options.vocabulary
    );
  }
  return renderSystemPromptForHost(DEFAULT_GATE_SYSTEM_PROMPT, options.vocabulary);
}

export function buildReviewerSystemPrompt(deps: PromptBuilderDeps, options: SystemPromptOptions = {}): string {
  if (deps.promptRepo) {
    return renderSystemPromptForHost(
      deps.promptRepo.loadPrompt(ROLE_REVIEWER, {
        promptPath: options.promptPath,
        cwd: options.workspaceDir
      }),
      options.vocabulary
    );
  }
  return renderSystemPromptForHost(DEFAULT_REVIEWER_SUBAGENT_SYSTEM_PROMPT, options.vocabulary);
}

export function buildTriageSystemPrompt(deps: PromptBuilderDeps, options: SystemPromptOptions = {}): string {
  if (deps.promptRepo) {
    return renderSystemPromptForHost(
      deps.promptRepo.loadPrompt(ROLE_TRIAGE, {
        promptPath: options.promptPath,
        cwd: options.workspaceDir
      }),
      options.vocabulary
    );
  }
  return renderSystemPromptForHost(buildDefaultTriageSystemPrompt(), options.vocabulary);
}

export function buildIngestSystemPrompt(deps: PromptBuilderDeps, options: SystemPromptOptions = {}): string {
  if (deps.promptRepo) {
    const loaded = deps.promptRepo.loadPrompt(ROLE_INGESTER, {
      promptPath: options.promptPath,
      cwd: options.workspaceDir
    });
    if (typeof loaded === 'string' && loaded.trim().length > 0) {
      return renderSystemPromptForHost(loaded, options.vocabulary);
    }
  }
  return renderSystemPromptForHost(DEFAULT_INGEST_SYSTEM_PROMPT, options.vocabulary);
}
