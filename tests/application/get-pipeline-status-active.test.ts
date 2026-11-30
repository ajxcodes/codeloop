/**
 * codeloop - `status` matrix lists only in-flight checkpoints (issue #554, AC1)
 *
 * Every checkpoint used to be pushed into `activeTasks`, including COMPLETED
 * ones. The filter lives in the use case so the text matrix and `status --json`
 * cannot diverge.
 *
 * GPA1 - activeTasks contains only in-flight checkpoints; COMPLETED still resolves
 * GPA2 - a corrupt row still reaches skippedCorrupt
 */

const { describe, test } = require('node:test');
const assert = require('node:assert');

const { GetPipelineStatusUseCase } = require('../../dist/application');

const NOW = '2026-11-01T00:00:00.000Z';

function snapshot(issue: number | null, currentStage: string): any {
  return {
    version: '1.0.0',
    currentStage,
    mode: 'standard',
    issue,
    baseBranch: 'main',
    createdAt: NOW,
    updatedAt: NOW,
    history: [{ stage: currentStage, timestamp: NOW }]
  };
}

/** A state repository double whose scan returns exactly `all`. */
function repo(all: any[], own: any): any {
  return {
    load: async () => own,
    getStateFilePath: () => '/repo/.agyloop/state.json',
    listAllStates: async () => all,
    forIssue: (issue: number) => ({
      load: async () => all.find((entry) => entry?.issue === issue) ?? null,
      getStateFilePath: () => `/repo/.agyloop/tasks/${issue}.json`
    })
  };
}

describe('GetPipelineStatusUseCase active matrix (issue #554)', () => {
  test('GPA1: activeTasks contains only in-flight checkpoints and a completed resolution still reports COMPLETED', async () => {
    const inFlight = snapshot(901, 'IMPLEMENT');
    const completed = snapshot(902, 'COMPLETED');
    const both = await new GetPipelineStatusUseCase(repo([inFlight, completed], inFlight)).execute();

    assert.deepStrictEqual(both.activeTasks.map((task: any) => task.issue), [901]);

    const completedOnly = await new GetPipelineStatusUseCase(
      repo([completed], completed)
    ).execute();
    assert.strictEqual(completedOnly.status.currentStage, 'COMPLETED');
    assert.deepStrictEqual(completedOnly.activeTasks, []);
  });

  test('GPA2: a corrupt row is still reported as skippedCorrupt', async () => {
    const inFlight = snapshot(901, 'PLAN');
    const corrupt = { currentStage: 'GARBAGE' };
    const corruptRepo: any = {
      load: async () => inFlight,
      getStateFilePath: () => '/repo/.agyloop/state.json',
      listAllStates: async () => [inFlight, corrupt],
      forIssue: (issue: number) => ({
        load: async () => (issue === 901 ? inFlight : corrupt),
        getStateFilePath: () => `/repo/.agyloop/tasks/${issue}.json`
      })
    };

    const result = await new GetPipelineStatusUseCase(corruptRepo).execute();

    assert.deepStrictEqual(result.activeTasks.map((task: any) => task.issue), [901]);
    assert.strictEqual(result.skippedCorrupt.length, 1);
  });
});
