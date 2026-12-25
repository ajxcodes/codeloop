const { test, describe } = require('node:test');
const assert = require('node:assert');

const { SecretRedactor } = require('../../dist/domain');

describe('SecretRedactor', () => {
  test('PH-RED-1 redacts tokens, bearer headers, URL credentials and secret query params', () => {
    const token = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
    const pat = 'github_pat_abcdefghijklmnopqrstuvwxyz0123456789';
    const sk = 'sk-abcdefghijklmnop1234567890';
    const cases = [
      `token ${token} end`,
      `pat ${pat} end`,
      `key ${sk} end`,
      'Authorization: Bearer abcdefghijklmnopqrstuvwxyz',
      'https://alice:supersecret@example.com/path',
      'https://example.com/stream?token=supersecret&x=1',
      'api_key=supersecretvalue',
      'password: hunter2value'
    ];
    const secrets = [token, pat, sk, 'abcdefghijklmnopqrstuvwxyz', 'supersecret', 'supersecretvalue', 'hunter2value'];
    for (const input of cases) {
      const out = SecretRedactor.redact(input);
      assert.ok(out.includes('[REDACTED]'), `expected redaction for ${input}: ${out}`);
      for (const secret of secrets) {
        if (input.includes(secret)) {
          assert.ok(!out.includes(secret), `secret '${secret}' leaked in ${out}`);
        }
      }
    }
  });

  test('PH-RED-2 applies extra redact patterns and preserves non-secret URLs', () => {
    const extra = ['private\\.example\\.com'];
    const input = 'see https://private.example.com/dashboard and https://example.com/docs';
    const out = SecretRedactor.redact(input, { extraPatterns: extra });
    assert.ok(!out.includes('private.example.com'));
    assert.ok(out.includes('[REDACTED]'));
    assert.ok(out.includes('https://example.com/docs'));
    assert.strictEqual(SecretRedactor.redact('ordinary markdown prose stays intact'), 'ordinary markdown prose stays intact');

    const nested = SecretRedactor.redactValue(
      { title: 'Authorization: Bearer abcdefghijklmnop', items: ['https://user:pass@host/path', { ok: 'https://example.com/docs' }] },
      { extraPatterns: extra }
    );
    assert.ok(!JSON.stringify(nested).includes('abcdefghijklmnop'));
    assert.ok(!JSON.stringify(nested).includes('user:pass'));
    assert.ok(JSON.stringify(nested).includes('https://example.com/docs'));
  });
});
