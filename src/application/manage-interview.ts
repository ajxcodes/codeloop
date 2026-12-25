/**
 * codeloop - ManageInterviewUseCase (issue #610)
 *
 * Records INTERVIEW answers (/--skip-interview) or yolo assumptions, writes
 * spec.md beside the plan, records its hash in the checkpoint and plan, and
 * advances INTERVIEW -> PLAN. Validation runs before any mutation.
 */

import {
  StateMachine,
  STAGE_INTERVIEW,
  STAGE_PLAN,
  ValidationError,
  buildInterviewQuestions,
  buildSpecAssumptions,
  parseInterviewAnswers,
  renderInterviewSpec,
  SPEC_FILENAME
} from '../domain';
import type { PlanGeneratorPort, StateRepository } from '../ports';
import { hashSpecContent, upsertPlanSpecHash } from './interview-contract';

export interface RecordInterviewAnswersParams {
  readonly issue?: number | string | null;
  readonly answers: unknown;
  readonly workspaceDir?: string;
  readonly planDir?: string | null;
  readonly title?: string | null;
  readonly dryRun?: boolean;
}

export interface RecordInterviewAssumptionsParams {
  readonly issue?: number | string | null;
  readonly workspaceDir?: string;
  readonly planDir?: string | null;
  readonly title?: string | null;
  readonly dryRun?: boolean;
}

export interface SkipInterviewParams {
  readonly issue?: number | string | null;
  readonly workspaceDir?: string;
  readonly dryRun?: boolean;
}

export interface ManageInterviewResult {
  readonly success: boolean;
  readonly dryRun: boolean;
  readonly persisted: boolean;
  readonly issue: number | null;
  readonly specPath: string | null;
  readonly specHash: string | null;
  readonly assumptions: boolean;
  readonly currentStage: string | null;
  readonly wouldWrite?: readonly string[];
  readonly error: string | null;
  readonly message: string;
}

export class ManageInterviewUseCase {
  private readonly stateRepo: StateRepository;
  private readonly planGenerator?: PlanGeneratorPort;

  constructor(stateRepo: StateRepository, planGenerator?: PlanGeneratorPort) {
    this.stateRepo = stateRepo;
    this.planGenerator = planGenerator;
  }

  private failure(
    message: string,
    dryRun: boolean,
    issue: number | null,
    currentStage: string | null
  ): ManageInterviewResult {
    return {
      success: false,
      dryRun,
      persisted: false,
      issue,
      specPath: null,
      specHash: null,
      assumptions: false,
      currentStage,
      error: message,
      message
    };
  }

  private async loadAtInterview(
    issue: number | string | null | undefined,
    dryRun: boolean
  ): Promise<
    | { readonly ok: true; readonly sm: StateMachine }
    | { readonly ok: false; readonly result: ManageInterviewResult }
  > {
    const snapshot = await this.stateRepo.load();
    if (!snapshot) {
      return {
        ok: false,
        result: this.failure(
          `No pipeline checkpoint exists at ${this.stateRepo.getStateFilePath()}. Nothing was written.`,
          dryRun,
          issue === undefined ? null : (issue as number | null),
          null
        )
      };
    }
    const sm = StateMachine.fromSnapshot(snapshot);
    if (issue !== undefined && issue !== null && issue !== '' && sm.issue === null) {
      sm.setIssue(issue);
    }
    if (sm.currentStage !== STAGE_INTERVIEW) {
      return {
        ok: false,
        result: this.failure(
          `Interview can only be recorded at stage INTERVIEW (current stage: ${sm.currentStage}). Nothing was written.`,
          dryRun,
          sm.issue,
          sm.currentStage
        )
      };
    }
    return { ok: true, sm };
  }

  private planResolution(
    sm: StateMachine,
    workspaceDir: string,
    planDir?: string | null,
    title?: string | null
  ): { planDir: string; planPath: string } | null {
    if (!this.planGenerator) return null;
    const resolved = this.planGenerator.resolvePlanFile({
      projectRoot: workspaceDir,
      issue: sm.issue,
      planPath: sm.planPath,
      planDir: planDir ?? sm.planDir,
      title: title ?? null
    });
    return resolved ? { planDir: resolved.planDir, planPath: resolved.planPath } : null;
  }

  private applyPlanHash(
    sm: StateMachine,
    workspaceDir: string,
    planDir: string | null | undefined,
    title: string | null | undefined,
    hash: string,
    dryRun: boolean
  ): void {
    if (!this.planGenerator) return;
    const resolved = this.planResolution(sm, workspaceDir, planDir, title);
    if (!resolved) return;
    const original = this.planGenerator.readPlanDocument(resolved.planPath);
    const updated = upsertPlanSpecHash(original, hash);
    if (updated === original) return;
    if (!dryRun && typeof this.planGenerator.writePlanDocument === 'function') {
      this.planGenerator.writePlanDocument(resolved.planPath, updated);
    }
  }

  public async recordAnswers(
    params: RecordInterviewAnswersParams
  ): Promise<ManageInterviewResult> {
    const workspaceDir = params.workspaceDir || process.cwd();
    const dryRun = params.dryRun === true;
    const loaded = await this.loadAtInterview(params.issue, dryRun);
    if (!loaded.ok) return loaded.result;
    const sm = loaded.sm;

    let answers;
    try {
      answers = parseInterviewAnswers(params.answers);
    } catch (err: unknown) {
      const message = err instanceof ValidationError ? err.message : err instanceof Error ? err.message : String(err);
      return this.failure(message, dryRun, sm.issue, sm.currentStage);
    }

    if (!this.planGenerator || typeof this.planGenerator.writeSpecDocument !== 'function') {
      return this.failure(
        'No plan generator is available to write spec.md. Nothing was written.',
        dryRun,
        sm.issue,
        sm.currentStage
      );
    }
    const questions = buildInterviewQuestions({
      issue: sm.issue ?? params.issue,
      title: params.title ?? null
    });
    const title = (params.title ?? '').trim() || `issue #${sm.issue ?? params.issue ?? 'unknown'}`;
    const specContent = renderInterviewSpec({
      issue: sm.issue ?? params.issue,
      title,
      questions,
      answers,
      mode: 'interview'
    });
    const specHash = hashSpecContent(specContent);
    const resolvedSpec = this.planGenerator.resolveSpecPath?.({
      projectRoot: workspaceDir,
      issue: sm.issue,
      planPath: sm.planPath,
      planDir: params.planDir ?? sm.planDir,
      title: params.title ?? null
    });
    if (!resolvedSpec) {
      return this.failure(
        'Could not resolve an existing plan directory for spec.md. Nothing was written.',
        dryRun,
        sm.issue,
        sm.currentStage
      );
    }
    if (dryRun) {
      const wouldWrite = [
        `spec: ${resolvedSpec.path}`,
        `plan spec hash: ${specHash}`,
        'checkpoint: INTERVIEW -> PLAN (answered)'
      ];
      return {
        success: true,
        dryRun: true,
        persisted: false,
        issue: sm.issue,
        specPath: resolvedSpec.path,
        specHash,
        assumptions: false,
        currentStage: sm.currentStage,
        wouldWrite,
        error: null,
        message: `[dry-run] Would record interview answers and write ${resolvedSpec.path}. Nothing was written.`
      };
    }

    const written = this.planGenerator.writeSpecDocument({
      projectRoot: workspaceDir,
      issue: sm.issue,
      planPath: sm.planPath,
      planDir: params.planDir ?? sm.planDir,
      title: params.title ?? null,
      content: specContent
    });
    if (!written) {
      return this.failure(
        `Could not write ${SPEC_FILENAME} in the plan directory. Nothing was written.`,
        dryRun,
        sm.issue,
        sm.currentStage
      );
    }
    this.applyPlanHash(sm, workspaceDir, params.planDir ?? sm.planDir, params.title, specHash, false);
    sm.recordSpecReference({ path: written.path, hash: specHash, assumptions: false });
    sm.transition(STAGE_PLAN, {
      interview: 'answered',
      specPath: written.path,
      specHash
    });
    await this.stateRepo.save(sm.toSnapshot());
    return {
      success: true,
      dryRun: false,
      persisted: true,
      issue: sm.issue,
      specPath: written.path,
      specHash,
      assumptions: false,
      currentStage: sm.currentStage,
      error: null,
      message: `Recorded interview answers in ${written.path} and advanced INTERVIEW -> PLAN.`
    };
  }

  public async recordAssumptions(
    params: RecordInterviewAssumptionsParams = {}
  ): Promise<ManageInterviewResult> {
    const workspaceDir = params.workspaceDir || process.cwd();
    const dryRun = params.dryRun === true;
    const loaded = await this.loadAtInterview(params.issue, dryRun);
    if (!loaded.ok) return loaded.result;
    const sm = loaded.sm;

    if (!this.planGenerator || typeof this.planGenerator.writeSpecDocument !== 'function') {
      return this.failure(
        'No plan generator is available to write spec.md. Nothing was written.',
        dryRun,
        sm.issue,
        sm.currentStage
      );
    }
    const answers = buildSpecAssumptions({
      issue: sm.issue ?? params.issue,
      title: params.title ?? null
    });
    const questions = buildInterviewQuestions({
      issue: sm.issue ?? params.issue,
      title: params.title ?? null
    });
    const title = (params.title ?? '').trim() || `issue #${sm.issue ?? params.issue ?? 'unknown'}`;
    const specContent = renderInterviewSpec({
      issue: sm.issue ?? params.issue,
      title,
      questions,
      answers,
      mode: 'yolo'
    });
    const specHash = hashSpecContent(specContent);
    const resolvedSpec = this.planGenerator.resolveSpecPath?.({
      projectRoot: workspaceDir,
      issue: sm.issue,
      planPath: sm.planPath,
      planDir: params.planDir ?? sm.planDir,
      title: params.title ?? null
    });
    if (!resolvedSpec) {
      return this.failure(
        'Could not resolve an existing plan directory for spec.md. Nothing was written.',
        dryRun,
        sm.issue,
        sm.currentStage
      );
    }
    if (dryRun) {
      return {
        success: true,
        dryRun: true,
        persisted: false,
        issue: sm.issue,
        specPath: resolvedSpec.path,
        specHash,
        assumptions: true,
        currentStage: sm.currentStage,
        wouldWrite: [
          `spec: ${resolvedSpec.path} (ASSUMPTIONS)`,
          `plan spec hash: ${specHash}`,
          'checkpoint: INTERVIEW -> PLAN (assumptions)'
        ],
        error: null,
        message: `[dry-run] Would record ASSUMPTIONS and write ${resolvedSpec.path}. Nothing was written.`
      };
    }

    const written = this.planGenerator.writeSpecDocument({
      projectRoot: workspaceDir,
      issue: sm.issue,
      planPath: sm.planPath,
      planDir: params.planDir ?? sm.planDir,
      title: params.title ?? null,
      content: specContent
    });
    if (!written) {
      return this.failure(
        `Could not write ${SPEC_FILENAME} in the plan directory. Nothing was written.`,
        dryRun,
        sm.issue,
        sm.currentStage
      );
    }
    this.applyPlanHash(sm, workspaceDir, params.planDir ?? sm.planDir, params.title, specHash, false);
    sm.recordSpecReference({ path: written.path, hash: specHash, assumptions: true });
    sm.transition(STAGE_PLAN, {
      interview: 'assumptions',
      specPath: written.path,
      specHash
    });
    await this.stateRepo.save(sm.toSnapshot());
    return {
      success: true,
      dryRun: false,
      persisted: true,
      issue: sm.issue,
      specPath: written.path,
      specHash,
      assumptions: true,
      currentStage: sm.currentStage,
      error: null,
      message: `Recorded ASSUMPTIONS in ${written.path} and advanced INTERVIEW -> PLAN.`
    };
  }

  public async skip(params: SkipInterviewParams = {}): Promise<ManageInterviewResult> {
    const workspaceDir = params.workspaceDir || process.cwd();
    const dryRun = params.dryRun === true;
    const loaded = await this.loadAtInterview(params.issue, dryRun);
    if (!loaded.ok) return loaded.result;
    const sm = loaded.sm;
    if (dryRun) {
      return {
        success: true,
        dryRun: true,
        persisted: false,
        issue: sm.issue,
        specPath: null,
        specHash: null,
        assumptions: false,
        currentStage: sm.currentStage,
        wouldWrite: ['checkpoint: INTERVIEW -> PLAN (skipped)'],
        error: null,
        message: `[dry-run] Would skip INTERVIEW and advance to PLAN. Nothing was written. (${workspaceDir})`
      };
    }
    sm.transition(STAGE_PLAN, { interview: 'skipped' });
    await this.stateRepo.save(sm.toSnapshot());
    return {
      success: true,
      dryRun: false,
      persisted: true,
      issue: sm.issue,
      specPath: null,
      specHash: null,
      assumptions: false,
      currentStage: sm.currentStage,
      error: null,
      message: 'Skipped INTERVIEW and advanced to PLAN.'
    };
  }
}
