const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { tempDir } = require('../temp-dir.js');

const script = path.join(__dirname, 'plan.sh');

function plan({ event, commits = ['fix: a change'], files = {}, trees = { group: 't1', pr: 't2' }, prReadable = true, limited = 0, macosPaths = '', mergedRuns = [], runsReadable = true, jobsReadable = true }) {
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
*/actions/workflows/ci.yml/runs*) ${runsReadable ? `printf '%s\\n' ${mergedRuns.map((r) => `'${r.id} ${r.attempts.length}'`).join(' ') || "''"}` : 'exit 1'} ;;
${mergedRuns.flatMap((r) => r.attempts.map((jobs, i) => `*/actions/runs/${r.id}/attempts/${i + 1}) ${jobsReadable ? `echo ${jobs.conclusion || 'success'}` : 'exit 1'} ;;
*/actions/runs/${r.id}/attempts/${i + 1}/jobs*) ${jobsReadable ? `printf '%s\\n' ${jobs.map((n) => `'${n}'`).join(' ') || "''"}` : 'exit 1'} ;;`)).join('\n')}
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
    WORKFLOW_FILE: 'ci.yml',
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

test('a merge group whose tree differs from its PR head runs Ubuntu only', () => {
  assert.strictEqual(plan({ event: 'merge_group' }), 'ubuntu=true\nmacos=false\n');
});

test('a merge group whose PR head cannot be read runs Ubuntu only', () => {
  assert.strictEqual(plan({ event: 'merge_group', trees: { group: 't', pr: 't' }, prReadable: false }), 'ubuntu=true\nmacos=false\n');
});

test('a PR runs macOS and Ubuntu', () => {
  assert.strictEqual(plan({ event: 'pull_request' }), 'ubuntu=true\nmacos=true\n');
});

test('a push with no passed merge group run runs macOS and Ubuntu', () => {
  assert.strictEqual(plan({ event: 'push', macosPaths: 'src/**' }), 'ubuntu=true\nmacos=true\n');
});

const ubuntuJob = 'success smoke / upgrade-smoke (ubuntu-latest)';
const macosAggregate = 'success smoke / upgrade-smoke (macos-latest)';
const macosShard = (n, conclusion = 'success') => `${conclusion} smoke / upgrade-smoke (macos-latest shard ${n})`;
const macosJobs = [macosAggregate, macosShard(1)];

const failed = (...jobs) => Object.assign(jobs, { conclusion: 'failure' });
const run = (...attempts) => [{ id: 99, attempts }];

test('a push with a merge group run whose Ubuntu and macOS jobs passed runs no job', () => {
  assert.strictEqual(plan({ event: 'push', mergedRuns: run([ubuntuJob, ...macosJobs]) }), 'ubuntu=false\nmacos=false\n');
});

test('a push with a merge group run whose macOS job did not pass runs macOS', () => {
  assert.strictEqual(plan({ event: 'push', mergedRuns: run([ubuntuJob]) }), 'ubuntu=false\nmacos=true\n');
});

test('a push with a merge group run whose Ubuntu job did not pass runs Ubuntu', () => {
  assert.strictEqual(plan({ event: 'push', mergedRuns: run(macosJobs) }), 'ubuntu=true\nmacos=false\n');
});

test('a push whose merge group run was rerun and failed in its latest attempt skips the jobs a successful earlier attempt passed', () => {
  assert.strictEqual(plan({ event: 'push', mergedRuns: run([ubuntuJob, ...macosJobs], failed()) }), 'ubuntu=false\nmacos=false\n');
});

test('a push whose merge group attempts failed runs both jobs even when each passed one', () => {
  assert.strictEqual(plan({ event: 'push', mergedRuns: run(failed(ubuntuJob), failed(...macosJobs)) }), 'ubuntu=true\nmacos=true\n');
});

test('a push whose merge group macOS aggregate passed with no macOS shard run runs macOS', () => {
  assert.strictEqual(plan({ event: 'push', mergedRuns: run([ubuntuJob, macosAggregate, macosShard(1, 'cancelled')]) }), 'ubuntu=false\nmacos=true\n');
});

test('a push whose merge group macOS aggregate passed with another macOS shard failed runs macOS', () => {
  assert.strictEqual(plan({ event: 'push', mergedRuns: run([...macosJobs, macosShard(2, 'failure')]) }), 'ubuntu=true\nmacos=true\n');
});

test('a push whose merge group passed every macOS shard skips macOS', () => {
  assert.strictEqual(plan({ event: 'push', mergedRuns: run([...macosJobs, macosShard(2), macosShard('${{ matrix.shard }}', 'skipped')]) }), 'ubuntu=true\nmacos=false\n');
});

test('a push whose merge group jobs cannot be read runs macOS and Ubuntu', () => {
  assert.strictEqual(plan({ event: 'push', mergedRuns: run([ubuntuJob]), jobsReadable: false }), 'ubuntu=true\nmacos=true\n');
});

test('a push whose merge group runs cannot be read runs macOS and Ubuntu', () => {
  assert.strictEqual(plan({ event: 'push', runsReadable: false }), 'ubuntu=true\nmacos=true\n');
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

test('a merge group runs Ubuntu only even when a changed file is under the macOS paths', () => {
  assert.strictEqual(plan({ event: 'merge_group', macosPaths: 'src/**', files: files('src/a.js') }), 'ubuntu=true\nmacos=false\n');
});

test('a release merge group runs macOS whatever it changed', () => {
  assert.strictEqual(plan({ event: 'merge_group', macosPaths: 'src/**', commits: ['chore(main): release 1.2.0'], files: files('README.md') }), 'ubuntu=true\nmacos=true\n');
});

test('a merge group whose tree matches its PR head runs no job whatever it changed', () => {
  assert.strictEqual(plan({ event: 'merge_group', macosPaths: 'src/**', trees: { group: 't', pr: 't' }, files: files('src/a.js') }), 'ubuntu=false\nmacos=false\n');
});
