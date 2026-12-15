const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { tempDir } = require('./temp-dir.js');

const script = path.join(__dirname, 'upgrade-smoke-versions.sh');

function run({ installed, before, now, registry: text, args, limited = 0, limitError = 'HTTP 403: API rate limit exceeded for installation', noRelease = [], reset = '' }) {
  const dir = tempDir('upgrade-smoke-versions-');
  const registry = path.join(dir, 'repos.json');
  fs.writeFileSync(registry, text ?? JSON.stringify({ repos: Object.keys(installed).map((name) => ({ package: name, repo: `${name}-repo` })) }));
  const python = path.join(dir, 'python');
  fs.writeFileSync(python, `#!/bin/sh\njq -er --arg tool "$3" '.[$tool] | select(. != null)' <<'EOF'\n${JSON.stringify(installed)}\nEOF\n[ $? = 0 ] || { [ "$3" = broken ] && exit 1; exit 3; }\n`);
  const calls = path.join(dir, 'calls');
  const waits = path.join(dir, 'waits');
  fs.writeFileSync(path.join(dir, 'sleep'), `#!/bin/sh\necho "$1" >> '${waits}'\n`);
  fs.writeFileSync(path.join(dir, 'gh'), `#!/bin/sh\n[ "$1" = api ] && { echo '${reset}'; exit; }\necho >> '${calls}'\ncase "$4" in ${noRelease.map((name) => `owner/${name}`).join('|') || 'none'}) echo 'release not found' >&2; exit 1;; esac\nif [ "$(wc -l < '${calls}')" -le ${limited} ]; then echo '${limitError}' >&2; exit 1; fi\njq -er --arg repo "$4" '.[$repo] | select(. != null)' <<'EOF'\n${JSON.stringify(now)}\nEOF\n`);
  fs.chmodSync(python, 0o755);
  fs.chmodSync(path.join(dir, 'gh'), 0o755);
  fs.chmodSync(path.join(dir, 'sleep'), 0o755);
  const env = { ...process.env, GITHUB_ACTIONS: '', PATH: `${dir}:${process.env.PATH}`, OWNER: 'owner', LATEST: JSON.stringify(before), RATE_LIMIT_MAX_WAIT: '200' };
  const result = spawnSync('sh', [script, ...(args ?? [registry, python])].map((arg) => (arg === 'REGISTRY' ? registry : arg)), { env, encoding: 'utf8' });
  const lines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').slice(0, -1) : []);
  return { ...result, calls: lines(calls).length, waits: lines(waits).map(Number) };
}

test('passes when each tool is at the latest release found before the install', () => {
  const { status, stdout } = run({ installed: { tool: '1.0.0' }, before: { tool: 'v1.0.0' }, now: { 'owner/tool-repo': 'v1.0.0' } });
  assert.strictEqual(status, 0);
  assert.match(stdout, /tool: installed 1\.0\.0, latest release v1\.0\.0/);
});

test('passes when a tool got a release published during the install', () => {
  const { status, stdout } = run({ installed: { tool: '1.1.0' }, before: { tool: 'v1.0.0' }, now: { 'owner/tool-repo': 'v1.1.0' } });
  assert.strictEqual(status, 0);
  assert.match(stdout, /tool: installed 1\.1\.0, latest release v1\.1\.0/);
});

test('fails when a tool is not at its latest release', () => {
  const { status, stderr } = run({ installed: { tool: '0.9.0' }, before: { tool: 'v1.0.0' }, now: { 'owner/tool-repo': 'v1.0.0' } });
  assert.notStrictEqual(status, 0);
  assert.match(stderr, /upgrade-smoke: tool is installed at 0\.9\.0, not its latest release v1\.0\.0/);
});

test('fails when the registry cannot be read', () => {
  const { status, stderr } = run({ installed: {}, before: {}, now: {}, registry: 'not json' });
  assert.notStrictEqual(status, 0);
  assert.match(stderr, /parse error/);
});

test('fails with the repo name when the latest release lookup fails', () => {
  const { status, stderr } = run({ installed: { tool: '1.1.0' }, before: { tool: 'v1.0.0' }, now: {} });
  assert.notStrictEqual(status, 0);
  assert.match(stderr, /upgrade-smoke: could not read the latest release of owner\/tool-repo for tool, installed at 1\.1\.0/);
});

test('--find waits until the rate limit resets, else 60 seconds, and fails once the waits would pass the cap', () => {
  const now = { 'owner/tool-repo': 'v1.0.0' };
  const reset = String(Math.floor(Date.now() / 1000) + 20);
  const found = run({ installed: { tool: '1.0.0' }, now, args: ['--find', 'REGISTRY'], limited: 2, reset });
  assert.strictEqual(found.status, 0);
  assert.strictEqual(found.stdout, 'tool=v1.0.0\n');
  assert.ok(found.waits.length === 2 && found.waits.every((wait) => wait > 15 && wait <= 22), String(found.waits));
  const limited = run({ installed: { tool: '1.0.0' }, now, args: ['--find', 'REGISTRY'], limited: 9, limitError: 'HTTP 429: Too Many Requests' });
  assert.notStrictEqual(limited.status, 0);
  assert.deepStrictEqual(limited.waits, [60, 60, 60]);
});

test('--find fails at once on an empty tag', () => {
  const { status, stderr, calls } = run({ installed: { tool: '1.0.0' }, now: {}, args: ['--find', 'REGISTRY'] });
  assert.notStrictEqual(status, 0);
  assert.match(stderr, /upgrade-smoke: could not read the latest release of owner\/tool-repo for tool/);
  assert.strictEqual(calls, 1);
});

test('--find skips a tool with no release yet, with a notice and no tag', () => {
  const { status, stdout, stderr } = run({ installed: { tool: '1.0.0', fresh: '0.1.0' }, now: { 'owner/tool-repo': 'v1.0.0' }, noRelease: ['fresh-repo'], args: ['--find', 'REGISTRY'] });
  assert.strictEqual(status, 0);
  assert.strictEqual(stdout, 'tool=v1.0.0\n');
  assert.match(stderr, /upgrade-smoke: skipping fresh, owner\/fresh-repo has no release yet/);
});

test('skips the version check of a tool with no release yet', () => {
  const { status, stdout, stderr } = run({ installed: { tool: '1.0.0', fresh: '0.1.0' }, before: { tool: 'v1.0.0' }, now: { 'owner/tool-repo': 'v1.0.0' }, noRelease: ['fresh-repo'] });
  assert.strictEqual(status, 0);
  assert.match(stdout, /tool: installed 1\.0\.0, latest release v1\.0\.0/);
  assert.doesNotMatch(stdout, /fresh/);
  assert.match(stderr, /skipping fresh/);
});

test('skips a tool the installed release does not have', () => {
  const { status, stdout, stderr } = run({ installed: { tool: '1.0.0' }, before: { tool: 'v1.0.0', lib: 'v2.0.0' }, now: { 'owner/tool-repo': 'v1.0.0' }, registry: JSON.stringify({ repos: [{ package: 'tool', repo: 'tool-repo' }, { package: 'lib', repo: 'lib-repo' }] }) });
  assert.strictEqual(status, 0);
  assert.match(stdout, /tool: installed 1\.0\.0/);
  assert.match(stderr, /skipping lib, the installed release does not have it/);
});

test('fails when the installed version cannot be read', () => {
  const { status, stderr } = run({ installed: { tool: '1.0.0' }, before: { tool: 'v1.0.0', broken: 'v1.0.0' }, now: {}, registry: JSON.stringify({ repos: [{ package: 'broken', repo: 'broken-repo' }] }) });
  assert.notStrictEqual(status, 0);
  assert.match(stderr, /could not read the installed version of broken/);
});
