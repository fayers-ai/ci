const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { tempDir } = require('../temp-dir.js');

const script = path.join(__dirname, 'plan.sh');

function plan({ event, commits = ['fix: a change'], files = {}, trees = { group: 't1', pr: 't2' }, prReadable = true, limited = 0, macosPaths = '' }) {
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
    RETRY_DELAYS: '0 0',
    MACOS_PATHS: macosPaths,
  };
  const result = spawnSync('sh', [script], { env, encoding: 'utf8' });
  assert.strictEqual(result.status, 0, result.stderr);
  return result.stdout;
}

test('a release merge group runs both jobs', () => {
  assert.strictEqual(plan({ event: 'merge_group', commits: ['chore(main): release 1.2.0'], trees: { group: 't', pr: 't' } }), 'ubuntu=true\nmacos=true\n');
});

test('a merge group whose tree matches its PR head runs no job', () => {
  assert.strictEqual(plan({ event: 'merge_group', trees: { group: 't', pr: 't' } }), 'ubuntu=false\nmacos=false\n');
});

test('a merge group whose tree differs from its PR head runs macOS and Ubuntu', () => {
  assert.strictEqual(plan({ event: 'merge_group' }), 'ubuntu=true\nmacos=true\n');
});

test('a merge group whose PR head cannot be read runs macOS and Ubuntu', () => {
  assert.strictEqual(plan({ event: 'merge_group', trees: { group: 't', pr: 't' }, prReadable: false }), 'ubuntu=true\nmacos=true\n');
});

test('a PR runs macOS and Ubuntu', () => {
  assert.strictEqual(plan({ event: 'pull_request' }), 'ubuntu=true\nmacos=true\n');
});

test('a push runs macOS and Ubuntu, with no API call', () => {
  assert.strictEqual(plan({ event: 'push', macosPaths: 'src/**' }), 'ubuntu=true\nmacos=true\n');
});

const files = (...names) => Object.fromEntries(names.map((n) => [n, '@@']));
const paths = 'src/**\n*.toml docs/?.md';

test('a PR with no changed file under the macOS paths skips macOS', () => {
  assert.strictEqual(plan({ event: 'pull_request', macosPaths: paths, files: files('README.md', 'lib/a/b.js') }), 'ubuntu=true\nmacos=false\n');
});

test('a PR with a changed file under a macOS path glob runs macOS', () => {
  for (const name of ['src/a/b.js', 'pyproject.toml', 'docs/a.md']) {
    assert.strictEqual(plan({ event: 'pull_request', macosPaths: paths, files: files('README.md', name) }), 'ubuntu=true\nmacos=true\n', name);
  }
});

test('a single star stays inside one folder and ? matches one character', () => {
  assert.strictEqual(plan({ event: 'pull_request', macosPaths: paths, files: files('sub/pyproject.toml', 'docs/ab.md', 'docs/a/b.md') }), 'ubuntu=true\nmacos=false\n');
});

test('a PR with a renamed file counts its old path', () => {
  const renamed = { filename: 'lib/x.js', previous_filename: 'src/x.js' };
  const dir = tempDir('upgrade-smoke-plan-');
  fs.writeFileSync(path.join(dir, 'gh'), `#!/bin/sh\necho '${JSON.stringify({ commits: [], files: [renamed] })}'\n`, { mode: 0o755 });
  const out = spawnSync('sh', [script], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, EVENT: 'pull_request', REPO: 'o/r', BASE_SHA: 'b', HEAD_SHA: 'h', MACOS_PATHS: 'src/**' }, encoding: 'utf8' });
  assert.strictEqual(out.stdout, 'ubuntu=true\nmacos=true\n');
});

test('a PR with the macOS paths empty runs macOS whatever it changed', () => {
  assert.strictEqual(plan({ event: 'pull_request', files: files('README.md') }), 'ubuntu=true\nmacos=true\n');
});

test('a PR whose file list may be truncated runs macOS', () => {
  const many = Object.fromEntries(Array.from({ length: 3000 }, (_, i) => [`docs/${i}.txt`, '@@']));
  assert.strictEqual(plan({ event: 'pull_request', macosPaths: 'src/**', files: many }), 'ubuntu=true\nmacos=true\n');
});

test('a merge group with no changed file under the macOS paths runs Ubuntu only', () => {
  assert.strictEqual(plan({ event: 'merge_group', macosPaths: 'src/**', files: files('README.md') }), 'ubuntu=true\nmacos=false\n');
});

test('a release merge group runs macOS whatever it changed', () => {
  assert.strictEqual(plan({ event: 'merge_group', macosPaths: 'src/**', commits: ['chore(main): release 1.2.0'], files: files('README.md') }), 'ubuntu=true\nmacos=true\n');
});

test('a merge group whose tree matches its PR head runs no job whatever it changed', () => {
  assert.strictEqual(plan({ event: 'merge_group', macosPaths: 'src/**', trees: { group: 't', pr: 't' }, files: files('src/a.js') }), 'ubuntu=false\nmacos=false\n');
});
