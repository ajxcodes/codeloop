const { test, describe } = require('node:test');
const assert = require('node:assert');

const {
  validateRunnerRouting,
  parseRunnerHop,
  resolveRunnerRoute,
  ValidationError,
  DEFAULT_OPENCODE_MODEL
} = require('../../dist/domain');

describe('runner routing domain (issue #605)', () => {
  test('validates routing roles rejects unknown roles and rejects cyclic or repeated chains', () => {
    assert.throws(
      () =>
        validateRunnerRouting({
          roles: { bogus: { runner: 'opencode', model: 'some/model' } }
        }),
      (err: any) =>
        err instanceof ValidationError &&
        err.field === 'routing.roles.bogus' &&
        /Unknown routing role/.test(err.message)
    );

    assert.throws(
      () =>
        validateRunnerRouting({
          roles: {
            planner: {
              runner: 'antigravity',
              model: 'pro',
              fallback: [{ runner: 'antigravity', model: 'pro' }]
            }
          }
        }),
      (err: any) =>
        err instanceof ValidationError &&
        err.field === 'routing.roles.planner.fallback' &&
        /Cyclic or repeated runner chain/.test(err.message)
    );

    assert.throws(
      () =>
        validateRunnerRouting({
          roles: {
            planner: {
              runner: 'antigravity',
              model: 'pro',
              fallback: ['opencode:a', 'opencode:b', 'antigravity:pro']
            }
          }
        }),
      (err: any) =>
        err instanceof ValidationError &&
        err.field === 'routing.roles.planner.fallback' &&
        /Cyclic or repeated runner chain/.test(err.message)
    );

    assert.throws(
      () => validateRunnerRouting({ roles: { planner: { runner: 'auto', model: 'x' } } }),
      ValidationError
    );
    assert.throws(
      () => validateRunnerRouting({ roles: { planner: { runner: 'opencode', model: '' } } }),
      ValidationError
    );
    assert.throws(
      () => validateRunnerRouting({ roles: { planner: { runner: 'opencode', model: 'a', fallback: ['nocolon'] } } }),
      ValidationError
    );
    assert.throws(
      () => validateRunnerRouting({ roles: { planner: { runner: 'opencode', model: 'a', fallback: 'opencode:b' } } }),
      ValidationError
    );
  });

  test('resolves explicit role chains parses shorthand hops and applies localFirst only when no explicit route', () => {
    assert.deepStrictEqual(parseRunnerHop('opencode:ollama/ornith:9b-128k', 'hop'), {
      runner: 'opencode',
      model: 'ollama/ornith:9b-128k'
    });

    const explicitSource = {
      routing: {
        roles: {
          planner: {
            runner: 'antigravity',
            model: 'pro',
            fallback: ['opencode:cloud', 'opencode:ollama/ornith:9b-128k']
          }
        }
      }
    };
    const explicit = resolveRunnerRoute('planner', explicitSource);
    assert.strictEqual(explicit.source, 'explicit');
    assert.deepStrictEqual(explicit.hops, [
      { runner: 'antigravity', model: 'pro' },
      { runner: 'opencode', model: 'cloud' },
      { runner: 'opencode', model: 'ollama/ornith:9b-128k' }
    ]);

    const localSource = { routing: { localFirst: true }, roleModel: 'gemini-2.5-pro' };
    const local = resolveRunnerRoute('planner', localSource);
    assert.strictEqual(local.source, 'localFirst');
    assert.deepStrictEqual(local.hops, [
      { runner: 'opencode', model: DEFAULT_OPENCODE_MODEL },
      { runner: 'antigravity', model: 'gemini-2.5-pro' }
    ]);

    const discoveryLocal = resolveRunnerRoute('discovery', localSource);
    assert.deepStrictEqual(discoveryLocal.hops, local.hops);

    const discoveryExplicit = resolveRunnerRoute('discovery', explicitSource);
    assert.strictEqual(discoveryExplicit.source, 'explicit');
    assert.deepStrictEqual(discoveryExplicit.hops, explicit.hops);

    const explicitWins = resolveRunnerRoute('planner', {
      routing: {
        localFirst: true,
        roles: {
          planner: { runner: 'opencode', model: 'cloud/model', fallback: ['opencode:backup/model'] }
        }
      },
      roleModel: 'gemini-2.5-pro'
    });
    assert.strictEqual(explicitWins.source, 'explicit');
    assert.deepStrictEqual(explicitWins.hops, [
      { runner: 'opencode', model: 'cloud/model' },
      { runner: 'opencode', model: 'backup/model' }
    ]);

    assert.strictEqual(resolveRunnerRoute('planner', {}), null);
  });
});
