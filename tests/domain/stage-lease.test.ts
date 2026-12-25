const { test, describe } = require('node:test');
const assert = require('node:assert');

const {
  StageLease,
  STAGE_IMPLEMENT,
  ROLE_IMPLEMENTER
} = require('../../dist/domain');

describe('StageLease value object (issue #606)', () => {
  test('acquires a lease with deterministic expiry and renews without changing identity', () => {
    const lease = StageLease.acquire({
      issue: 606,
      stage: STAGE_IMPLEMENT,
      role: ROLE_IMPLEMENTER,
      attempt: 1,
      now: '2026-12-24T00:00:00.000Z',
      ttlSeconds: 120
    });

    assert.strictEqual(lease.expiresAt, '2026-12-24T00:02:00.000Z');
    assert.strictEqual(lease.isExpired('2026-12-24T00:02:00.000Z'), true);
    assert.strictEqual(lease.isExpired('2026-12-24T00:01:59.999Z'), false);

    const renewed = lease.renew('2026-12-24T00:01:00.000Z', 120);
    assert.strictEqual(renewed.leaseId, lease.leaseId);
    assert.strictEqual(renewed.acquiredAt, lease.acquiredAt);
    assert.strictEqual(renewed.attempt, lease.attempt);
    assert.strictEqual(renewed.expiresAt, '2026-12-24T00:03:00.000Z');

    const roundTrip = StageLease.fromJSON(lease.toJSON());
    assert.ok(roundTrip);
    assert.deepStrictEqual(roundTrip.toJSON(), lease.toJSON());
    assert.strictEqual(StageLease.fromJSON({ leaseId: 'bad' }), null);
    assert.strictEqual(
      StageLease.acquire({
        issue: 606,
        stage: STAGE_IMPLEMENT,
        role: ROLE_IMPLEMENTER,
        attempt: 1,
        now: '2026-12-24T00:00:00.000Z',
        ttlSeconds: 120
      }).leaseId,
      lease.leaseId,
      'lease id must be deterministic'
    );
  });
});
