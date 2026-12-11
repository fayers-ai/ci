const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { tempDir } = require('../temp-dir.js');

const script = path.join(__dirname, 'plan.sh');

function plan({ event, commits = ['fix: a change'], files = {}, trees = { group: 't1', pr: 't2' }, prReadable = true, limited = 0 }) {
  const dir = tempDir('upgrade-smoke-plan-');
  const compare = {
    commits: commits.map((message) => ({ commit: { message } })),
    files: Object.entries(files).map(([filename, patch]) => ({ filename, patch })),
  };
  fs.writeFileSync(path.join(dir, 'compare.json'), JSON.stringify(compare));
  fs.writeFileSync(
    path.join(dir, 'gh'),
    `#!/bin/sh
echo >> '${dir}/calls'
if [ "$(wc -l < '${dir}/calls')" -le ${limited} ]; then echo 'HTTP 403: API rate limit exceeded for installation' >&2; exit 1; fi
case "$2" in
*/compare/*) cat '${dir}/compare.json' ;;
*/pulls/7) ${prReadable ? 'echo prhead' : 'exit 1'} ;;
*/commits/grouphead) echo ${trees.group} ;;
*/commits/prhead) echo ${trees.pr} ;;
*) exit 1 ;;
esac
`,
  );
  fs.chmodSync(path.join(dir, 'gh'), 0o755);
  const env = {
    ...process.env,
    PATH: `${dir}:${process.env.PATH}`,
    EVENT: event,
    REPO: 'owner/repo',
    BASE_SHA: 'base',
    HEAD_SHA: 'grouphead',
    GROUP_REF: 'refs/heads/gh-readonly-queue/main/pr-7-0123abc',
    CALLER: '.github/workflows/ci.yml',
    RECIPES: 'test test-ts',
    RETRY_DELAYS: '0 0',
  };
  const result = spawnSync('sh', [script], { env, encoding: 'utf8' });
  assert.strictEqual(result.status, 0, result.stderr);
  return result.stdout;
}

test('a release merge group runs both jobs', () => {
  assert.strictEqual(plan({ event: 'merge_group', commits: ['chore(main): release 1.2.0'], trees: { group: 't', pr: 't' } }), 'ubuntu=true\nmacos=true\n');
});

test('a merge group whose tree matches its PR head runs neither job', () => {
  assert.strictEqual(plan({ event: 'merge_group', trees: { group: 't', pr: 't' } }), 'ubuntu=false\nmacos=false\n');
});

test('a merge group whose tree differs from its PR head runs Ubuntu only', () => {
  assert.strictEqual(plan({ event: 'merge_group' }), 'ubuntu=true\nmacos=false\n');
});

test('a merge group whose PR head cannot be read runs Ubuntu only', () => {
  assert.strictEqual(plan({ event: 'merge_group', trees: { group: 't', pr: 't' }, prReadable: false }), 'ubuntu=true\nmacos=false\n');
});

test('a PR runs macOS on a changed macos-test line or recipe header, not a recipe body', () => {
  assert.strictEqual(plan({ event: 'pull_request' }), 'ubuntu=true\nmacos=false\n');
  assert.strictEqual(plan({ event: 'pull_request', files: { '.github/workflows/ci.yml': '@@ -1 +1 @@\n-      macos-test: test\n+      macos-test: test test-ts' } }), 'ubuntu=true\nmacos=true\n');
  assert.strictEqual(plan({ event: 'pull_request', files: { justfile: '@@ -1 +1 @@\n-test-ts:\n+test-ts: build' } }), 'ubuntu=true\nmacos=true\n');
  assert.strictEqual(plan({ event: 'pull_request', files: { justfile: '@@ -1 +1 @@\n test:\n-    pytest\n+    pytest -x' } }), 'ubuntu=true\nmacos=false\n');
});

test('a push runs both jobs, with no API call', () => {
  assert.strictEqual(plan({ event: 'push' }), 'ubuntu=true\nmacos=true\n');
});

test('a rate-limited API read is retried', () => {
  assert.strictEqual(plan({ event: 'pull_request', limited: 2 }), 'ubuntu=true\nmacos=false\n');
});
