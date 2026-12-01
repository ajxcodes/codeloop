/**
 * codeloop - Module split fitness tests (issue #547)
 *
 * The five largest `src/` modules are now directories with an explicit barrel
 * each. These assertions pin the MECHANICAL contract of that split:
 *
 *   TR-547.1 — every monolithic module is a directory barrel holding at least
 *              two implementation modules, and the original `.ts` is gone;
 *   TR-547.2 — no extracted module re-forms the monolith (<= 900 lines);
 *   TR-547.3 — every barrel enumerates its public surface (no `export *`);
 *   TR-547.4 — every moved helper is defined exactly once across `src/`.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const PROJECT_ROOT = path.resolve(__dirname, '../..');
const SRC_ROOT = path.join(PROJECT_ROOT, 'src');

/** The five split directories, keyed by their pre-split module path. */
const SPLIT_MODULES: Array<{ original: string; dir: string }> = [
  { original: 'src/presentation/cli.ts', dir: 'src/presentation/cli' },
  { original: 'src/application/get-next-action.ts', dir: 'src/application/get-next-action' },
  { original: 'src/application/run-lifecycle.ts', dir: 'src/application/run-lifecycle' },
  { original: 'src/domain/value-objects/smoke-protocol.ts', dir: 'src/domain/value-objects/smoke-protocol' },
  { original: 'src/application/resolve-subagent.ts', dir: 'src/application/resolve-subagent' }
];

/** Every `.ts` file under `dir`, recursively, sorted by relative path. */
function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listTsFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(full);
  }
  return out.sort();
}

function countLines(file: string): number {
  return fs.readFileSync(file, 'utf8').split('\n').length;
}

/** Every `.ts` file under `src/`, for the one-definition check. */
function allSourceFiles(): string[] {
  return listTsFiles(SRC_ROOT);
}

describe('module split (issue #547)', () => {
  test('TR-547.1: every monolithic module is a directory barrel with at least two implementation modules', () => {
    for (const { original, dir } of SPLIT_MODULES) {
      const absoluteDir = path.join(PROJECT_ROOT, dir);
      assert.ok(fs.existsSync(absoluteDir), `${dir} must exist`);
      assert.ok(
        fs.statSync(absoluteDir).isDirectory(),
        `${dir} must be a directory, not a file`
      );
      assert.ok(fs.existsSync(path.join(absoluteDir, 'index.ts')), `${dir}/index.ts must exist`);

      const implementationModules = listTsFiles(absoluteDir).filter(
        (file) => path.basename(file) !== 'index.ts'
      );
      assert.ok(
        implementationModules.length >= 2,
        `${dir} must hold at least two implementation modules, found ${implementationModules.length}`
      );

      assert.ok(
        !fs.existsSync(path.join(PROJECT_ROOT, original)),
        `${original} must no longer exist (the directory replaces it)`
      );
    }
  });

  test('TR-547.2: no extracted module re-forms the monolith', () => {
    for (const { dir } of SPLIT_MODULES) {
      for (const file of listTsFiles(path.join(PROJECT_ROOT, dir))) {
        const lines = countLines(file);
        assert.ok(
          lines <= 900,
          `${path.relative(PROJECT_ROOT, file)} has ${lines} lines; the split ceiling is 900`
        );
      }
    }
  });

  test('TR-547.3: the barrels re-export the frozen public surface explicitly', () => {
    const barrels: Record<string, string[]> = {
      'src/presentation/cli': [
        'runCli',
        'main',
        'printHelp',
        'parseArguments',
        'computePromptsAllowed',
        'RESUME_COMMAND',
        'COMMIT_GATE_COMMAND',
        'APPROVAL_GATE_COMMAND',
        'synthesiseHumanGatePause',
        'readPersistedGatePause',
        'formatVerdictInputMissing',
        'formatStageBadge',
        'dismissCountLines',
        'printTriageRefusal',
        'printTriageDismissOutcome',
        'lifecycleHaltExitCode',
        'persistedHaltExitCode',
        'installStreamErrorGuards'
      ],
      'src/application/get-next-action': [
        'GetNextActionUseCase',
        'GetNextActionParams',
        'SubagentInvocationItem',
        'SubagentInvocationPayload',
        'NextActionResult'
      ],
      'src/application/run-lifecycle': [
        'RunLifecycleUseCase',
        'RunLifecycleParams',
        'PersistedPauseAdvisory',
        'RunLifecycleResult',
        'RunLifecycleDependencies'
      ],
      'src/domain/value-objects/smoke-protocol': [
        'SmokeProtocol',
        'SmokeCheck',
        'SmokeFinding',
        'SmokeFailure',
        'SmokeProtocolWireValue',
        'SMOKE_PROTOCOL_VALUES',
        'SMOKE_PROTOCOL_VOCABULARY',
        'SMOKE_SANDBOX_RECOMMENDED_PATH',
        'SMOKE_SANDBOX_HOME_SEGMENTS',
        'formatGateSmokeCoverageRefusal'
      ],
      'src/application/resolve-subagent': [
        'ResolveSubagentUseCase',
        'PLANNER_SUBAGENT_DEF',
        'DISCOVERY_SUBAGENT_DEF',
        'IMPLEMENTER_SUBAGENT_DEF',
        'GATE_SUBAGENT_DEF',
        'REVIEWER_SUBAGENT_DEF',
        'TRIAGE_SUBAGENT_DEF',
        'SubagentCapabilities',
        'SubagentDescriptor',
        'ResolveSubagentOptions',
        'SystemPromptOptions',
        'PlanningTaskPromptParams',
        'ImplementationTaskPromptParams',
        'GateTaskPromptParams',
        'ReviewerTaskPromptParams',
        'TriageTaskPromptParams',
        'DIFF_EXCLUDED_PATHSPECS',
        'DIFF_EXCLUDED_PATTERNS',
        'DIFF_EXCLUDE_ARGS',
        'MAX_INLINE_DIFF_LINES',
        'ANTI_INCEPTION_GUARDRAIL'
      ]
    };

    for (const [dir, names] of Object.entries(barrels)) {
      const barrel = path.join(PROJECT_ROOT, dir, 'index.ts');
      const source = fs.readFileSync(barrel, 'utf8');
      // Comments legitimately NAME the banned form; only code counts.
      const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      assert.ok(
        !/export\s+\*/.test(code),
        `${dir}/index.ts must enumerate its exports, never \`export *\``
      );
      for (const name of names) {
        assert.ok(
          new RegExp(`\\b${name}\\b`).test(source),
          `${dir}/index.ts must re-export ${name}`
        );
      }
    }
  });

  test('TR-547.4: every moved helper is defined exactly once', () => {
    const helpers = [
      'function collectFindings',
      'function collectSandboxCwdFindings',
      'function shellProgramRegions',
      'function buildReviewerTaskPrompt',
      'function buildDiscoveryTaskPrompt',
      'function buildCommitGateDescription',
      'function resolveCommandContext',
      'function parseArguments',
      'class SmokeProtocol',
      'class GetNextActionUseCase',
      'class RunLifecycleUseCase',
      'class ResolveSubagentUseCase'
    ];

    const sources = allSourceFiles().map((file) => ({
      file: path.relative(PROJECT_ROOT, file),
      source: fs.readFileSync(file, 'utf8')
    }));

    for (const helper of helpers) {
      const pattern = new RegExp(`^\\s*(export\\s+)?(async\\s+)?${helper}\\b`, 'gm');
      const hits: string[] = [];
      for (const { file, source } of sources) {
        const matches = source.match(pattern);
        if (matches) for (let i = 0; i < matches.length; i++) hits.push(file);
      }
      assert.strictEqual(
        hits.length,
        1,
        `${helper} must be defined exactly once across src/, found ${hits.length}: ${JSON.stringify(hits)}`
      );
    }
  });
});
