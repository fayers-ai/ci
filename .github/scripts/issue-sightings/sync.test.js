const test = require('node:test');
const assert = require('node:assert');
const { run } = require('./sync.js');

const REGISTRY = { owner: 'acme', repos: [{ repo: 'tool', package: 'tool-pkg' }] };
const hash = (n) => n.toString(16).padStart(16, '0');
const row = (n, { seen = ['2026-12-10T00:00:00Z'], component = `update${n}`, kind = 'Breaks feature', ...rest } = {}) => ({
  hash: hash(n), installs: seen.length, first_seen: seen[0], seen, repo: 'acme/tool', component, kind, ...rest,
});
const issue = (number, n, createdAt, { labels = [], pull_request, state = 'open' } = {}) => ({
  number, state, created_at: createdAt, body: `<!-- sighting:${hash(n)} -->\nText`, labels: labels.map((name) => ({ name })), ...(pull_request && { pull_request }),
});

// Runs the sync against fake PostHog rows, GitHub issues and fai-prompts. Returns the CLI calls and log lines.
async function sync(rows, issues = [], argv = [], { fail } = {}) {
  const calls = [];
  const lines = [];
  const api = async (route) => (route.includes('/issues?') && route.endsWith('page=1') ? issues : []);
  const cli = (args, input) => {
    calls.push({ args, input });
    if (fail?.(args)) throw new Error('cli failed');
    return args[1] === 'create' ? `created\nhttps://github.com/acme/tool/issues/${100 + calls.length}\n` : '';
  };
  const deps = { fetchSightings: async () => rows, cli, registry: REGISTRY, env: {}, log: (line) => lines.push(line) };
  const error = await run(argv, api, deps).then(() => undefined, (e) => e);
  return { calls, lines, error };
}

test('a sighting rescored on the oldest open issue that carries its marker, counting installs seen since the issue was filed', async () => {
  const rows = [row(1, { seen: ['2026-11-01T00:00:00Z', '2026-12-05T00:00:00Z', '2026-12-06T00:00:00Z'] })];
  const issues = [issue(9, 1, '2026-12-04T00:00:00Z'), issue(7, 1, '2026-12-01T00:00:00Z'), issue(8, 1, '2026-12-03T00:00:00Z', { pull_request: {} })];
  const { calls, lines } = await sync(rows, issues);
  assert.deepEqual(calls.map(({ args }) => args), [['issue', 'score', '-R', 'acme/tool', '7', '--times-seen', '2']]);
  assert.ok(lines.some((line) => line.startsWith('::warning::') && line.includes('#9')));
});

test('a from-telemetry issue counts every install of the window', async () => {
  const rows = [row(1, { seen: ['2026-11-01T00:00:00Z', '2026-12-05T00:00:00Z'] })];
  const { calls } = await sync(rows, [issue(7, 1, '2026-12-01T00:00:00Z', { labels: ['from-telemetry'] })]);
  assert.deepEqual(calls[0].args.slice(-2), ['--times-seen', '2']);
});

test('an unmatched sighting files an issue with a kind title, the marker and the kind flag', async () => {
  const { calls } = await sync([row(1, { kind: 'Slow', component: 'update' })]);
  assert.deepEqual(calls[0].args, ['issue', 'create', '-R', 'acme/tool', '--title=Slow: update', '--body-file', '-', '--label', 'from-telemetry', '--flag', 'Slow', '--times-seen', '1', '--effort-flag', 'Open design']);
  assert.match(calls[0].input, /^<!-- sighting:0000000000000001 -->\n/);
  assert.match(calls[0].input, /Component: `update`/);
});

test('a run files at most 5 issues, the most seen first', async () => {
  const rows = Array.from({ length: 7 }, (_, i) => row(i + 1, { seen: Array(i + 1).fill('2026-12-10T00:00:00Z') }));
  const { calls } = await sync(rows);
  assert.deepEqual(calls.map(({ args }) => args[args.indexOf('--times-seen') + 1]), ['7', '6', '5', '4', '3']);
});

test('rows with an invalid field are skipped with one warning', async () => {
  const rows = [row(1, { hash: 'ABC' }), row(2, { repo: 'other/tool' }), row(3, { repo: 'acme/unknown' }), row(4, { component: 'a b' }), row(5, { seen: [] }), row(6)];
  const { calls, lines } = await sync(rows);
  assert.deepEqual(calls.map(({ args }) => args.find((arg) => arg.startsWith('--title='))), ['--title=Breaks feature: update6']);
  assert.ok(lines.some((line) => line.startsWith('::warning::') && line.includes('5 ')));
});

test('a sighting whose marker is on a closed issue is skipped, and an open duplicate is still scored', async () => {
  const closed = issue(5, 1, '2026-12-01T00:00:00Z', { state: 'closed' });
  const { calls: skipped } = await sync([row(1)], [closed]);
  assert.deepEqual(skipped, []);
  const { calls } = await sync([row(1)], [closed, issue(6, 1, '2026-12-02T00:00:00Z')]);
  assert.deepEqual(calls.map(({ args }) => args[1]), ['score']);
});

test('a row with an unknown kind is skipped with a warning', async () => {
  const { calls, lines } = await sync([row(1, { kind: 'Made up' })]);
  assert.deepEqual(calls, []);
  assert.ok(lines.some((line) => line.startsWith('::warning::') && line.includes('unknown kind')));
});

test('a newline in an unknown kind cannot forge a log line', async () => {
  const { lines } = await sync([row(1, { kind: 'Bad\n::error::forged' })]);
  const warning = lines.find((line) => line.includes('unknown kind'));
  assert.ok(warning && !warning.includes('\n'));
  assert.ok(!lines.some((line) => line.startsWith('::error::')));
});

test('a newline or percent escape in a hash cannot forge a log line', async () => {
  const { lines } = await sync([row(1, { hash: 'ab\n::error::x%0A', kind: 'Bad' })]);
  const warning = lines.find((line) => line.includes('unknown kind'));
  assert.ok(warning && !warning.includes('\n') && !warning.includes('%0A'));
});

test('the repo matches the registry in any letter case', async () => {
  const { calls } = await sync([row(1, { repo: 'Acme/Tool' })]);
  assert.equal(calls[0].args[3], 'acme/tool');
});

test('--dry-run reads and logs but runs no fai-prompts command', async () => {
  const { calls, lines } = await sync([row(1), row(2)], [issue(7, 1, '2026-12-01T00:00:00Z')], ['--dry-run']);
  assert.deepEqual(calls, []);
  assert.ok(lines.some((line) => line.includes('would')));
});

test('a failed command does not stop the others, and the run fails after them', async () => {
  const { calls, error } = await sync([row(1), row(2)], [], [], { fail: (args) => args.includes('--title=Breaks feature: update1') });
  assert.equal(calls.length, 2);
  assert.match(error.message, /update1/);
});
