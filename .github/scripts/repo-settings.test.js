const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { SETTINGS, diff, merge, normalise, overrides, run, snapshot } = require('./repo-settings.js');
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

const LABELS = [{ name: 'bug', color: 'D73A4A', description: "Something isn't working" }, { name: 'plain', color: 'ededed', description: null }];

const fakeApi = (rules = RULESET.rules, { list = [{ id: 7, name: 'main' }], settings = SETTINGS_RESPONSE, labels = LABELS } = {}) => async (route) => {
  if (route.includes('/labels?')) return new URL(route, 'http://x').searchParams.get('page') === '1' ? labels : [];
  if (route.endsWith('/rulesets?includes_parents=false&per_page=100')) return list;
  if (route.endsWith('/rulesets/7')) return { ...RULESET, rules };
  return settings;
};

const NAMES = ['ci', 'tool'];
const DEFAULT = {
  settings: pickSettings(SETTINGS_RESPONSE),
  rulesets: { main: { target: 'branch', enforcement: 'active', conditions: RULESET.conditions, rules: RULESET.rules } },
  labels: { bug: { color: 'd73a4a', description: "Something isn't working" }, plain: { color: 'ededed', description: '' } },
};

function pickSettings(response) {
  return Object.fromEntries(SETTINGS.map((key) => [key, response[key]]));
}

const seed = (repos = {}) => {
  const file = path.join(tempDir('repo-settings-'), 'repo-settings.json');
  fs.writeFileSync(file, JSON.stringify({ default: DEFAULT, repos }));
  return file;
};

const REGISTRY = { owner: 'acme', ci: 'ci', repos: [{ repo: 'tool' }] };

// Records every write and answers reads from a live state.
const recordingApi = (live) => {
  const writes = [];
  const api = async (route, options) => {
    if (options) return writes.push({ route, ...options });
    return live(route);
  };
  return { api, writes };
};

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
  const state = await snapshot('acme', NAMES, (route) => routes.push(route) && api(route));
  assert.deepStrictEqual(Object.keys(state), ['ci', 'tool']);
  assert.ok(routes.every((route) => route.startsWith('repos/acme/')));
  const { settings, rulesets } = state.tool;
  assert.strictEqual(settings.allow_auto_merge, true);
  assert.strictEqual(settings.default_branch, 'main');
  assert.ok(!('node_id' in settings) && !('id' in settings));
  assert.deepStrictEqual(Object.keys(rulesets.main), ['conditions', 'enforcement', 'rules', 'target']);
  assert.deepStrictEqual(rulesets.main.rules, [{ type: 'deletion' }, { type: 'non_fast_forward' }]);
});

test('merge overlays objects deeply, rules by type and replaces other arrays', () => {
  const base = { a: { x: 1, y: 2 }, rules: [{ type: 'p', n: 1, k: 1 }, { type: 'q' }], list: [1, 2] };
  const over = { a: { y: 3 }, rules: [{ type: 'p', n: 2 }, { type: 'q', $remove: true }, { type: 'r' }], list: [3] };
  assert.deepStrictEqual(normalise(merge(base, over)), normalise({ a: { x: 1, y: 3 }, rules: [{ type: 'p', n: 2, k: 1 }, { type: 'r' }], list: [3] }));
  assert.deepStrictEqual(merge(undefined, { type: 'p' }), { type: 'p' });
});

test('overrides holds only what differs and merges back to the wanted state', () => {
  const base = { s: { a: 1, b: 2 }, rules: [{ type: 'p', n: 1 }, { type: 'q' }] };
  const want = { s: { a: 1, b: 3 }, rules: [{ type: 'p', n: 1 }, { type: 'r' }] };
  const over = overrides(base, want);
  assert.deepStrictEqual(over, { s: { b: 3 }, rules: [{ type: 'q', $remove: true }, { type: 'r' }] });
  assert.deepStrictEqual(normalise(merge(base, over)), normalise(want));
});

test('run --write saves each repo as an override of the default and --check passes on it, ignoring order, then fails on drift', async () => {
  const file = seed();
  await run(['--write'], fakeApi(), file, REGISTRY);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).repos, { ci: {}, tool: {} });
  await run(['--check'], fakeApi([...RULESET.rules].reverse()), file, REGISTRY);
  await assert.rejects(run(['--check'], fakeApi([{ type: 'deletion' }]), file, REGISTRY), /rulesets\.main\.rules: want .*non_fast_forward.*, got \[\{"type":"deletion"\}\]/);
});

test('run checks a repo that only the settings file lists', async () => {
  const file = seed({ extra: {} });
  const routes = [];
  const api = fakeApi();
  await run(['--check'], (route) => routes.push(route) && api(route), file, REGISTRY);
  assert.ok(routes.some((route) => route === 'repos/acme/extra'));
});

test('run --apply changes only the drifted settings, updates a drifted ruleset with its bypass actors and creates a missing one', async () => {
  const file = seed({ tool: { rulesets: { extra: { target: 'branch', enforcement: 'active', conditions: RULESET.conditions, rules: [{ type: 'deletion' }] } } } });
  const live = fakeApi([{ type: 'deletion' }], { settings: { ...SETTINGS_RESPONSE, has_wiki: true } });
  const { api, writes } = recordingApi(live);
  await run(['--apply'], api, file, REGISTRY);
  const own = writes.filter(({ route }) => route.includes('/tool'));
  assert.deepStrictEqual(own.map(({ method, route }) => `${method} ${route}`), ['PATCH repos/acme/tool', 'POST repos/acme/tool/rulesets', 'PUT repos/acme/tool/rulesets/7']);
  assert.deepStrictEqual(own[0].body, { has_wiki: false });
  assert.deepStrictEqual(own[2].body.bypass_actors, [{ actor_id: 5 }]);
  assert.deepStrictEqual(own[2].body.rules, [{ type: 'deletion' }, { type: 'non_fast_forward' }]);
  assert.strictEqual(own[1].body.name, 'extra');
});

test('run --apply writes nothing when the live state matches', async () => {
  const { api, writes } = recordingApi(fakeApi());
  await run(['--apply'], api, seed(), REGISTRY);
  assert.deepStrictEqual(writes, []);
});

test('snapshot fails on a repeated ruleset name', async () => {
  const api = fakeApi(RULESET.rules, { list: [{ id: 7, name: 'main' }, { id: 7, name: 'main' }] });
  await assert.rejects(snapshot('acme', ['tool'], api), /tool has more than one ruleset named main/);
});

test('snapshot fails when the API omits a key setting', async () => {
  const { has_wiki: _, ...settings } = SETTINGS_RESPONSE;
  await assert.rejects(snapshot('acme', ['tool'], fakeApi(RULESET.rules, { settings })), /tool settings lack has_wiki/);
});

test('run needs exactly one of --check, --write and --apply', async () => {
  for (const argv of [[], ['--check', '--write'], ['--apply', '--check']]) {
    await assert.rejects(run(argv, fakeApi(), seed(), REGISTRY), /usage: repo-settings\.js --check \| --write \| --apply/);
  }
});

test('snapshot lowercases label colours, reads every page and turns a null description into an empty one', async () => {
  const many = Array.from({ length: 101 }, (_, i) => ({ name: `l${i}`, color: 'ABCDEF', description: null }));
  const live = await snapshot('acme', ['tool'], fakeApi(RULESET.rules, { labels: many }));
  assert.strictEqual(Object.keys(live.tool.labels).length, 101);
  assert.deepStrictEqual(live.tool.labels.l100, { color: 'abcdef', description: '' });
});

test('run --check reports a missing label and a label whose colour or description differs', async () => {
  const file = seed({ tool: { labels: { gone: { color: '000000', description: 'x' } } } });
  const labels = [{ name: 'bug', color: 'ffffff', description: 'other' }, LABELS[1]];
  await assert.rejects(
    run(['--check'], fakeApi(RULESET.rules, { labels }), file, REGISTRY),
    (error) => /tool\.labels\.bug\.color: want "d73a4a", got "ffffff"/.test(error.message) && /tool\.labels\.bug\.description: want .*got "other"/.test(error.message) && /tool\.labels\.gone: want .*got missing/.test(error.message),
  );
});

test('run --check ignores a live label the file does not name', async () => {
  await run(['--check'], fakeApi(RULESET.rules, { labels: [...LABELS, { name: 'extra', color: '111111', description: '' }] }), seed(), REGISTRY);
});

test('run --apply creates a missing label, updates a differing one and deletes none', async () => {
  const file = seed({ tool: { labels: { gone: { color: '000000', description: 'x' } } } });
  const labels = [{ name: 'bug', color: 'ffffff', description: 'other' }, LABELS[1], { name: 'extra', color: '111111', description: '' }];
  const { api, writes } = recordingApi(fakeApi(RULESET.rules, { labels }));
  await run(['--apply'], api, file, REGISTRY);
  const own = writes.filter(({ route }) => route.includes('/tool/labels'));
  assert.deepStrictEqual(own.map(({ method, route }) => `${method} ${route}`), ['PATCH repos/acme/tool/labels/bug', 'POST repos/acme/tool/labels']);
  assert.deepStrictEqual(own[0].body, { color: 'd73a4a', description: "Something isn't working" });
  assert.deepStrictEqual(own[1].body, { name: 'gone', color: '000000', description: 'x' });
});

test('run --write records labels that the default lacks as the repo override', async () => {
  const file = seed();
  const extra = { name: 'extra', color: '111111', description: 'e' };
  await run(['--write'], fakeApi(RULESET.rules, { labels: [...LABELS, extra] }), file, REGISTRY);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepStrictEqual(saved.repos.tool.labels, { extra: { color: '111111', description: 'e' } });
});

test('the review tier labels in repo-settings.json match the labels automation writes', () => {
  const { TIERS } = require('../actions/pr-automation/tiers.js');
  const { labels } = require('../repo-settings.json').default;
  for (const { label } of Object.values(TIERS)) assert.deepStrictEqual(labels[label.name], { color: label.color, description: label.description }, label.name);
});
