/**
 * codeloop - IssueNumber.inferFromPath package-scoped worktree paths
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const { IssueNumber } = require('../../dist/domain');

describe('IssueNumber worktree path inference', () => {
  test('INP-1 infers the issue id from package-scoped .worktrees paths', () => {
    assert.strictEqual(IssueNumber.inferFromPath('/repo/.worktrees/web/611'), 611);
    assert.strictEqual(IssueNumber.inferFromPath('/repo/.worktrees/611'), 611);
    assert.strictEqual(IssueNumber.inferFromPath('/repo/.worktrees/web/not-an-id'), null);
  });
});
