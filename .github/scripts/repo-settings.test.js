const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { SETTINGS, diff, normalise, run, snapshot } = require('./repo-settings.js');
const { tempDir } = require('./temp-dir.js');

const RULESET = {
  id: 7,
  node_id: 'RRS_x',
  name: 'main',
  target: 'branch',
  source_type: 'Repository',
  source: 'acme/tool',
  enforcement: 'active',
  conditions: { ref_name: { exclude: [], include: ['~DEFAULT_BRANCH'] } },
  rules: [{ type: 'non_fast_forward' }, { type: 'deletion' }],
  bypass_actors: [{ actor_id: 5 }],
  created_at: 'then',
  updated_at: 'now',
  _links: {},
};

const SETTINGS_RESPONSE = { ...Object.fromEntries(SETTINGS.map((key) => [key, false])), allow_auto_merge: true, default_branch: 'main', node_id: 'R_x', id: 1 };

const fakeApi = (rules = RULESET.rules, { list = [{ id: 7, name: 'main' }], settings = SETTINGS_RESPONSE } = {}) => async (route) => {
  if (route.endsWith('/rulesets?includes_parents=false&per_page=100')) return list;
  if (route.endsWith('/rulesets/7')) return { ...RULESET, rules };
  return settings;
};

const REGISTRY = { owner: 'acme', ci: 'ci', repos: [{ repo: 'tool' }] };

test('normalise sorts object keys and array items at every depth', () => {
  assert.deepStrictEqual(
    JSON.stringify(normalise({ b: [{ type: 'z' }, { type: 'a', x: [2, 1] }], a: 1 })),
    JSON.stringify({ a: 1, b: [{ type: 'a', x: [1, 2] }, { type: 'z' }] }),
  );
});

test('diff names the path of each changed, missing or extra value', () => {
  assert.deepStrictEqual(diff({ s: { a: 1, b: 2 }, r: { main: [1] } }, { s: { a: 1, c: 3 }, r: { main: [2] } }), [
    { path: 'r.main', want: [1], got: [2] },
    { path: 's.b', want: 2, got: undefined },
    { path: 's.c', want: undefined, got: 3 },
  ]);
  assert.deepStrictEqual(diff({ a: [1, 2] }, { a: [1, 2] }), []);
});

test('snapshot keeps the key settings and each ruleset by name, without ids, timestamps, source or bypass actors', async () => {
  const routes = [];
  const api = fakeApi();
  const state = await snapshot(REGISTRY, (route) => routes.push(route) && api(route));
  assert.deepStrictEqual(Object.keys(state), ['ci', 'tool']);
  assert.ok(routes.every((route) => route.startsWith('repos/acme/')));
  const { settings, rulesets } = state.tool;
  assert.strictEqual(settings.allow_auto_merge, true);
  assert.strictEqual(settings.default_branch, 'main');
  assert.ok(!('node_id' in settings) && !('id' in settings));
  assert.deepStrictEqual(Object.keys(rulesets.main), ['conditions', 'enforcement', 'rules', 'target']);
  assert.deepStrictEqual(rulesets.main.rules, [{ type: 'deletion' }, { type: 'non_fast_forward' }]);
});

test('run --write saves the live state and --check passes on it, ignoring order, then fails on drift', async () => {
  const file = path.join(tempDir('repo-settings-'), 'repo-settings.json');
  await run(['--write'], fakeApi(), file);
  await run(['--check'], fakeApi([...RULESET.rules].reverse()), file);
  await assert.rejects(run(['--check'], fakeApi([{ type: 'deletion' }]), file), /rulesets\.main\.rules: want .*non_fast_forward.*, got \[\{"type":"deletion"\}\]/);
});

test('snapshot fails on a repeated ruleset name', async () => {
  const api = fakeApi(RULESET.rules, { list: [{ id: 7, name: 'main' }, { id: 7, name: 'main' }] });
  await assert.rejects(snapshot(REGISTRY, api), /tool has more than one ruleset named main/);
});

test('snapshot fails when the API omits a key setting', async () => {
  const { has_wiki: _, ...settings } = SETTINGS_RESPONSE;
  await assert.rejects(snapshot(REGISTRY, fakeApi(RULESET.rules, { settings })), /tool settings lack has_wiki/);
});

test('run needs exactly one of --check and --write', async () => {
  for (const argv of [[], ['--check', '--write']]) {
    await assert.rejects(run(argv, fakeApi()), /usage: repo-settings\.js --check \| --write/);
  }
});
