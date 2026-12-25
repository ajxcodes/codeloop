/**
 * codeloop - Ether documentation contract tests (issue #608)
 */

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

test('ETH-DOCS-1: sandbox integration docs link Ether codeloop-smoke-hooks consumer contract and document envelope, env, teardown, and scoping', () => {
  const docPath = path.resolve(__dirname, '..', '..', 'docs', 'sandbox-integration.md');
  const doc = fs.readFileSync(docPath, 'utf8');
  assert.ok(doc.includes('docs/codeloop-smoke-hooks.md'));
  assert.match(doc, /envelope/i);
  assert.match(doc, /data\.env/);
  assert.match(doc, /teardown/i);
  assert.match(doc, /scoping/i);
  assert.match(doc, /dry-run/i);
  assert.match(doc, /prune --sandbox/);
  assert.match(doc, /ETHER_SOURCE_DIR/);

  const readme = fs.readFileSync(path.resolve(__dirname, '..', '..', 'README.md'), 'utf8');
  assert.ok(readme.includes('docs/sandbox-integration.md'));
  assert.ok(readme.includes('codeloop ether'));
});
