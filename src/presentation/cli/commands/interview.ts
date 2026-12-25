import * as fs from 'fs';
import * as path from 'path';
import {
  EXIT_CODE_FAILURE,
  EXIT_CODE_SUCCESS
} from '../../../domain';
import { ManageInterviewUseCase } from '../../../application';
import { resolveCommandContext } from '../scope';
import type { CliCommandContext } from '../context';

function readStdin(): string {
  return fs.readFileSync(0, 'utf8');
}

export async function runInterviewCommand(cliContext: CliCommandContext): Promise<number> {
  const { options, stateRepo, planGenerator, issueValue, lifecycleWorkspaceDir } = cliContext;

  try {
    const ctx = await resolveCommandContext(stateRepo, issueValue);
    const useCase = new ManageInterviewUseCase(ctx.repo, planGenerator);
    const workspaceDir = lifecycleWorkspaceDir;
    const issue = ctx.issue ?? issueValue ?? null;

    if (options.skipInterview) {
      const skipped = await useCase.skip({
        issue,
        workspaceDir,
        dryRun: options.dryRun === true
      });
      if (!skipped.success) {
        if (options.json) console.log(JSON.stringify(skipped, null, 2));
        console.error(`✗ Interview failed: ${skipped.message}`);
        return EXIT_CODE_FAILURE;
      }
      if (options.json) {
        console.log(JSON.stringify(skipped, null, 2));
      } else {
        console.log(`\n=== CodeLoop: Interview ===`);
        console.log(`✓ ${skipped.message}`);
        console.log('');
      }
      return EXIT_CODE_SUCCESS;
    }

    if (!options.answersFileRequested && !options.answersStdin) {
      console.error(
        "✗ 'interview' requires '--answers-file <path|->' or '--answers-stdin' (or '--skip-interview'). Nothing was changed."
      );
      return EXIT_CODE_FAILURE;
    }

    let raw: string;
    try {
      if (options.answersStdin || options.answersFile === '-') {
        raw = readStdin();
      } else if (options.answersFileRequested && options.answersFile !== null) {
        raw = fs.readFileSync(path.resolve(options.answersFile), 'utf8');
      } else {
        console.error("✗ '--answers-file' requires a path (or '-'). Nothing was changed.");
        return EXIT_CODE_FAILURE;
      }
    } catch (err: unknown) {
      console.error(
        `✗ Could not read interview answers: ${err instanceof Error ? err.message : String(err)}`
      );
      return EXIT_CODE_FAILURE;
    }

    let answers: unknown;
    try {
      answers = JSON.parse(raw);
    } catch (err: unknown) {
      console.error(
        `✗ Could not parse interview answers JSON: ${err instanceof Error ? err.message : String(err)}`
      );
      return EXIT_CODE_FAILURE;
    }

    const result = await useCase.recordAnswers({
      issue,
      answers,
      workspaceDir,
      planDir: options.planDir,
      title: options.title,
      dryRun: options.dryRun === true
    });

    if (!result.success) {
      if (options.json) console.log(JSON.stringify(result, null, 2));
      console.error(`✗ Interview failed: ${result.message}`);
      return EXIT_CODE_FAILURE;
    }

    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
      return EXIT_CODE_SUCCESS;
    }

    console.log(`\n=== CodeLoop: Interview ===`);
    console.log(`${result.dryRun ? '[dry-run] ' : '✓ '}${result.message}`);
    if (result.specPath) console.log(`Spec Path     : ${result.specPath}`);
    if (result.specHash) console.log(`Spec Hash     : ${result.specHash}`);
    if (result.wouldWrite && result.wouldWrite.length > 0) {
      for (const entry of result.wouldWrite) console.log(`  would write: ${entry}`);
    }
    console.log('');
    return EXIT_CODE_SUCCESS;
  } catch (err: unknown) {
    console.error(`✗ Interview failed: ${err instanceof Error ? err.message : String(err)}`);
    return EXIT_CODE_FAILURE;
  }
}
