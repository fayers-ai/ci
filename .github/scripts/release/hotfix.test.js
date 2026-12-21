const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { tempDir } = require('../temp-dir.js');

const script = path.join(__dirname, 'hotfix.sh');
const identity = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };

function git(cwd, ...args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...identity } });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

// Origin: tagged v1.10.1, then a change and the fix commit on main.
// `conflict` makes the fix clash with that change. `inTag` moves the tag onto the fix.
function fixture({ conflict = false, inTag = false, noConfig = false } = {}) {
  const dir = tempDir('hotfix-');
  const origin = path.join(dir, 'origin.git');
  const work = path.join(dir, 'work');
  fs.mkdirSync(work);
  const commit = (file, content, message) => {
    fs.writeFileSync(path.join(work, file), content);
    git(work, 'add', file);
    git(work, 'commit', '--quiet', '-m', message);
  };
  git(work, 'init', '--quiet', '-b', 'main');
  commit('a.txt', '1\n', 'init');
  if (!noConfig) {
    commit('release-please-config.json', '{"packages": {".": {}}}\n', 'config');
  }
  git(work, 'tag', 'v1.10.1');
  commit(conflict ? 'a.txt' : 'b.txt', '2\n', 'change');
  commit(conflict ? 'a.txt' : 'c.txt', '3\n', 'fix: a bug');
  const sha = git(work, 'rev-parse', 'HEAD');
  if (inTag) {
    git(work, 'tag', '-f', 'v1.10.1');
  }
  git(dir, 'clone', '--quiet', '--bare', work, origin);
  const repos = Buffer.from(JSON.stringify({ repos: [{ repo: 'prompts' }] })).toString('base64');
  const calls = path.join(dir, 'calls');
  fs.writeFileSync(
    path.join(dir, 'gh'),
    `#!/bin/sh
echo "$*" >> '${calls}'
case "$1 $2" in
"api repos/fayers-ai/ci/contents/.github/repos.json") echo '${repos}' ;;
"api repos/fayers-ai/prompts/tags") git -C '${origin}' tag ;;
"pr view") printf 'MERGED\\t${sha}\\tfix: a bug\\n' ;;
"repo clone") git clone --quiet '${origin}' "$4" ;;
"auth setup-git" | "workflow run") ;;
*) echo "unexpected gh $*" >&2; exit 1 ;;
esac
`,
    { mode: 0o755 },
  );
  const run = () => {
    const result = spawnSync('bash', [script, 'prompts', '7'], { encoding: 'utf8', env: { ...process.env, ...identity, PATH: `${dir}:${process.env.PATH}` } });
    const log = fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8') : '';
    return { ...result, dispatched: /^workflow run/m.test(log), branches: git(origin, 'branch', '--list', '*.x').replace(/[* ]/g, '') };
  };
  return { origin, sha, run };
}

test('cuts the branch with the patch-only config, cherry-picks and dispatches, then skips a pick it already holds', () => {
  const f = fixture();
  const first = f.run();
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.branches, '1.10.x');
  assert.equal(first.dispatched, true);
  assert.match(git(f.origin, 'show', '1.10.x:release-please-config.json'), /"versioning": "always-bump-patch"/);
  assert.equal(git(f.origin, 'show', '1.10.x:c.txt'), '3');
  const head = git(f.origin, 'rev-parse', '1.10.x');
  const second = f.run();
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /already holds/);
  assert.equal(git(f.origin, 'rev-parse', '1.10.x'), head);
  assert.equal(second.dispatched, true);
});

for (const [name, options, message] of [
  ['a conflicting pick', { conflict: true }, /conflicts in:\na\.txt/],
  ['a PR already in the latest tag', { inTag: true }, /is already in v1\.10\.1/],
  ['a tag without release-please-config.json', { noConfig: true }, /has no release-please-config\.json/],
]) {
  test(`${name} fails and dispatches nothing`, () => {
    const result = fixture(options).run();
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
    assert.equal(result.branches, options.conflict ? '1.10.x' : '');
    assert.equal(result.dispatched, false);
  });
}
