const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { tempDir } = require('../temp-dir.js');

const SCRIPT = path.join(__dirname, 'commit_scopes.py');

/** Run the check on a title, with the scopes file text when given. */
function run(title, scopes) {
  const root = tempDir('commit-scopes-');
  const file = path.join(root, 'commit-scopes.json');
  if (scopes !== undefined) fs.writeFileSync(file, scopes);
  const result = spawnSync('python3', [SCRIPT, '--title', title, '--scopes', file], { encoding: 'utf8' });
  return { code: result.status, out: result.stdout + result.stderr };
}

const SCOPES = JSON.stringify({ aliases: { plugin: 'plugins' } });

test('a title with a current scope passes', () => {
  assert.equal(run('feat(plugins): add x', SCOPES).code, 0);
});

test('a title with a retired scope fails and names the new one', () => {
  const r = run('feat(plugin)!: add x', SCOPES);
  assert.equal(r.code, 1);
  assert.match(r.out, /scope `plugin` is retired\. Use `plugins`\./);
});

test('a title without a scope passes', () => {
  assert.equal(run('fix: add x', SCOPES).code, 0);
});

test('a missing or invalid scopes file passes', () => {
  assert.equal(run('feat(plugin): x').code, 0);
  assert.equal(run('feat(plugin): x', 'not json').code, 0);
});
