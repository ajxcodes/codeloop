/**
 * codeloop - `implement` wires the lifecycle warning channel (issue #426, AC7)
 *
 * `RunLifecycleParams.onProgress` is the ONLY channel the #420 refusal teardown
 * writes to, and before this change no call site passed a callback: a retained
 * branch was reported to nobody. The pin is a source contract because the wiring
 * is the whole fix — a behavioural test cannot observe an unreachable callback.
 *
 * Issue #533 deliberately extends the channel to `plan` (sync progress, skip
 * and failure lines), so this contract now pins BOTH wirings to stderr instead
 * of asserting implement exclusivity.
 */

const { describe, test } = require('node:test');
const assert = require('node:assert');

const { readSourceTree } = require('../helpers/source-tree.ts');

/**
 * The body of one extracted handler, from its declaration to the next one.
 *
 * Issue #547 moved each `case` arm into `commands/*.ts` behind a one-line
 * dispatch, so the arm is resolved through the dispatcher: label -> handler ->
 * handler body. Arms that stayed inline in the dispatcher (`gate`/`gates`)
 * still return the inline text.
 */
function handlerSlice(source: string, fnName: string): string {
  const start = source.indexOf(`export async function ${fnName}(`);
  assert.notStrictEqual(start, -1, `the CLI must define ${fnName}`);
  const rest = source.slice(start);
  const end = rest.indexOf('\nexport async function ');
  return end === -1 ? rest : rest.slice(0, end);
}

/** The `case '<name>':` arm body, resolved through the dispatcher. */
function caseSlice(source: string, name: string): string {
  const start = source.indexOf(`\n    case '${name}':`);
  assert.notStrictEqual(start, -1, `the CLI must have a \`case '${name}':\` arm`);
  const rest = source.slice(start + 1);
  const end = rest.indexOf('\n    case ');
  const arm = end === -1 ? rest : rest.slice(0, end);
  const dispatch = arm.match(/return await (run[A-Za-z]+Command)\(ctx\);/);
  return dispatch ? handlerSlice(source, dispatch[1]) : arm;
}

describe('implement wires onProgress to stderr (issue #426 WIRE-426-1)', () => {
  const cli = readSourceTree('src/presentation/cli');

  test('WIRE-426-1: the implement entry point forwards onProgress to stderr', () => {
    const implement = caseSlice(cli, 'implement');
    assert.match(implement, /onProgress:\s*\(?\s*\w+\s*\)?\s*=>/, implement.slice(0, 400));
    assert.match(implement, /console\.error\(/, 'the warning must reach stderr');

    // Issue #533: `plan` wires the same channel for its sync progress/skip
    // lines, also on stderr, so plan's stdout report stays parseable.
    const plan = caseSlice(cli, 'plan');
    assert.match(plan, /onProgress:\s*\(?\s*\w+\s*\)?\s*=>/, plan.slice(0, 400));
    assert.match(plan, /console\.error\(/, 'the planning progress must reach stderr');

    for (const other of ['yolo', 'commit', 'gates']) {
      const slice = caseSlice(cli, other);
      assert.ok(
        !slice.includes('onProgress'),
        `only the implement and plan entry points write to onProgress; \`${other}\` must not wire it`
      );
    }
  });
});
