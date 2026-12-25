/**
 * codeloop - StateMachine clean-room persistence tests (issue #614)
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');

const { CleanRoomPolicy, StateMachine } = require('../../dist/domain');

describe('StateMachine clean-room persistence (issue #614)', () => {
  test('StateMachine persists clean-room policy only when set and clears it on reset', () => {
    const fresh = new StateMachine();
    assert.strictEqual(
      Object.prototype.hasOwnProperty.call(fresh.toSnapshot(), 'cleanRoom'),
      false,
      'a fresh snapshot must omit the cleanRoom key'
    );

    const policy = CleanRoomPolicy.fromLists({
      allowedInputs: ['specs/spec.md', 'screenshots/*.png'],
      forbiddenPaths: ['reference-src/**']
    });
    assert.strictEqual(fresh.setCleanRoomPolicy(policy), true);
    assert.deepStrictEqual(fresh.toSnapshot().cleanRoom, policy.toJSON());
    assert.strictEqual(fresh.setCleanRoomPolicy(policy), false, 'equal policy must be a no-op');

    const hydrated = StateMachine.fromSnapshot(fresh.toSnapshot());
    assert.deepStrictEqual([...hydrated.cleanRoom.allowedInputs], [...policy.allowedInputs]);
    assert.deepStrictEqual([...hydrated.cleanRoom.forbiddenPaths], [...policy.forbiddenPaths]);

    const withoutKey = { ...fresh.toSnapshot() };
    delete withoutKey.cleanRoom;
    assert.strictEqual(StateMachine.fromSnapshot(withoutKey).cleanRoom, null);

    assert.strictEqual(
      StateMachine.fromSnapshot({
        ...fresh.toSnapshot(),
        cleanRoom: { enabled: true, allowedInputs: [], forbiddenPaths: [] }
      }).cleanRoom,
      null,
      'malformed cleanRoom must hydrate as null'
    );
    assert.strictEqual(
      StateMachine.fromSnapshot({
        ...fresh.toSnapshot(),
        cleanRoom: 'not-an-object'
      }).cleanRoom,
      null
    );

    fresh.reset();
    assert.strictEqual(fresh.cleanRoom, null);
    assert.strictEqual(
      Object.prototype.hasOwnProperty.call(fresh.toSnapshot(), 'cleanRoom'),
      false,
      'reset must remove the cleanRoom snapshot key'
    );
  });
});
