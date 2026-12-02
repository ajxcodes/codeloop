/**
 * codeloop - built CLI barrel resolution (issue #547)
 *
 * TR-547.5: `dist/presentation/cli` must resolve to the SPLIT barrel
 * (`cli/index.js`), never to a stale pre-split `cli.js` that an earlier build
 * left behind, and the module's runtime key set must still be exactly the 18
 * values #441 pinned.
 *
 * `tsc` never deletes stale outputs, so this suite is what catches the failure
 * mode the plan calls out as the highest-risk regression vector.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

/** The 18 value exports of the CLI module (issue #441). */
const EXPECTED_EXPORTS = [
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
].sort();

const PROJECT_ROOT = path.resolve(__dirname, '../..');
const CLI_ENTRY = path.join(PROJECT_ROOT, 'dist', 'presentation', 'cli');

describe('the built CLI barrel resolves to the split directory (TR-547.5)', () => {
  test('TR-547.5: the built CLI barrel resolves to cli/index.js and keeps the 18-name surface', () => {
    const resolved = require.resolve(CLI_ENTRY);

    assert.ok(
      resolved.endsWith(path.join('presentation', 'cli', 'index.js')),
      `dist/presentation/cli must resolve to presentation/cli/index.js, got ${resolved}`
    );

    const cli = require(CLI_ENTRY);
    assert.deepStrictEqual(
      Object.keys(cli).sort(),
      EXPECTED_EXPORTS,
      'the runtime export surface must be exactly the pre-split 18 values'
    );
  });
});
