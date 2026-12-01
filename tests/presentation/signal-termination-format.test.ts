/**
 * codeloop - preserved-termination report formatter (issue #542)
 *
 * The passive path must tell the operator WHAT survived and where. These are
 * the exact bytes the CLI writes to stderr before exiting `128 + signo`.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');

const {
  formatPreservedTermination
} = require('../../dist/presentation/signal-termination');

describe('preserved termination report (#542)', () => {
  test('preserved report names the stage, checkpoint, worktree and that the abort protocol did not run', () => {
    const report = formatPreservedTermination({
      signal: 'SIGTERM',
      stage: 'IMPLEMENT',
      checkpointPath: '/tmp/x/.agyloop/tasks/542.json',
      worktreePath: '/tmp/x/.worktrees/542',
      resumeCommand: 'codeloop next --issue 542',
      abortCommand: 'codeloop abort --issue 542'
    });

    assert.ok(report.startsWith('\n[SIGTERM] '), JSON.stringify(report));
    assert.ok(report.endsWith('\n'), JSON.stringify(report));
    assert.ok(report.includes('abort protocol NOT run'), report);
    assert.ok(report.includes('checkpoint preserved'), report);
    assert.ok(
      report.includes('checkpoint : IMPLEMENT (/tmp/x/.agyloop/tasks/542.json)'),
      report
    );
    assert.ok(
      report.includes('worktree   : /tmp/x/.worktrees/542 (left intact: no stash, no quarantine)'),
      report
    );
    assert.ok(report.includes('resume     : codeloop next --issue 542'), report);
    assert.ok(report.includes('abort      : codeloop abort --issue 542'), report);
  });

  test('a missing worktree and stage are reported as none recorded', () => {
    const report = formatPreservedTermination({
      signal: 'SIGINT',
      stage: null,
      checkpointPath: '/tmp/x/.agyloop/state.json',
      worktreePath: null,
      resumeCommand: null,
      abortCommand: null
    });

    assert.ok(report.includes('checkpoint : none recorded (/tmp/x/.agyloop/state.json)'), report);
    assert.ok(report.includes('worktree   : none recorded'), report);
    assert.ok(!report.includes('resume'), report);
    assert.ok(!report.includes('\n  abort'), report);
    assert.ok(report.includes('[SIGINT] '), report);
  });
});
