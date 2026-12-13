const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { parseArgs } = require('node:util');

const SETTINGS = [
  'allow_auto_merge',
  'allow_squash_merge',
  'allow_merge_commit',
  'allow_rebase_merge',
  'delete_branch_on_merge',
  'allow_update_branch',
  'squash_merge_commit_title',
  'squash_merge_commit_message',
  'web_commit_signoff_required',
  'has_issues',
  'has_wiki',
  'has_projects',
  'has_discussions',
  'default_branch',
];
const RULESET = ['target', 'enforcement', 'conditions', 'rules'];
const LABELS_PER_PAGE = 100;
const FILE = path.join(__dirname, '..', 'repo-settings.json');
const REGISTRY = path.join(__dirname, '..', 'repos.json');

const pick = (object, keys) => Object.fromEntries(keys.map((key) => [key, object[key]]));

// Sorts object keys and array items, since GitHub treats every array in a ruleset as a set.
function normalise(value) {
  if (Array.isArray(value)) {
    return value.map(normalise).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, normalise(value[key])]));
  }
  return value;
}

function diff(want, got, where = []) {
  if (isObject(want) && isObject(got)) {
    return [...new Set([...Object.keys(want), ...Object.keys(got)])].sort().flatMap((key) => diff(want[key], got[key], [...where, key]));
  }
  return JSON.stringify(want) === JSON.stringify(got) ? [] : [{ path: where.join('.'), want, got }];
}

const isObject = (value) => value && typeof value === 'object' && !Array.isArray(value);
const byType = (value) => Array.isArray(value) && value.length > 0 && value.every((item) => isObject(item) && typeof item.type === 'string');

// Overlays a repo's override on the default. Rule lists merge by type, `$remove` drops a rule, other arrays are replaced.
function merge(base, over) {
  if (base === undefined) return over;
  if (over === undefined) return base;
  if (isObject(base) && isObject(over)) {
    return Object.fromEntries([...new Set([...Object.keys(base), ...Object.keys(over)])].map((key) => [key, merge(base[key], over[key])]));
  }
  if (byType(base) && byType(over)) {
    const kept = base.filter(({ type }) => !over.some((item) => item.type === type));
    const merged = base.flatMap((rule) => over.filter(({ type }) => type === rule.type).map((item) => merge(rule, item)));
    return [...kept, ...merged, ...over.filter(({ type }) => !base.some((rule) => rule.type === type))].filter((rule) => !rule.$remove);
  }
  return over;
}

// The smallest override that `merge` turns back into `want`.
function overrides(base, want) {
  if (isObject(base) && isObject(want)) {
    const entries = Object.keys(want).map((key) => [key, key in base ? overrides(base[key], want[key]) : want[key]]);
    const kept = Object.fromEntries(entries.filter(([, value]) => value !== undefined));
    return Object.keys(kept).length ? kept : undefined;
  }
  if (byType(base) && byType(want)) {
    const changed = want.flatMap((rule) => {
      const old = base.find(({ type }) => type === rule.type);
      if (!old) return [rule];
      const over = overrides(old, rule);
      return over ? [{ type: rule.type, ...over }] : [];
    });
    const removed = base.filter(({ type }) => !want.some((rule) => rule.type === type)).map(({ type }) => ({ type, $remove: true }));
    return changed.length + removed.length ? [...removed, ...changed] : undefined;
  }
  return JSON.stringify(base) === JSON.stringify(want) ? undefined : want;
}

// Labels the file does not name are left alone, so a check ignores them.
const onlyNamed = (want = {}, live) => Object.fromEntries(Object.entries(live).filter(([name]) => name in want));

const wanted = (file, name) => normalise({ labels: {}, ...merge(file.default, file.repos[name] ?? {}) });

const repoNames = (registry, file) => [...new Set([...registry.repos.map(({ repo }) => repo), registry.ci, ...Object.keys(file.repos)])];

async function readLabels(route, api) {
  const labels = {};
  for (let page = 1, got = LABELS_PER_PAGE; got === LABELS_PER_PAGE; page++) {
    const list = await api(`${route}/labels?per_page=${LABELS_PER_PAGE}&page=${page}`);
    got = list.length;
    for (const { name, color, description } of list) labels[name] = { color: color.toLowerCase(), description: description ?? '' };
  }
  return labels;
}

async function snapshot(owner, names, api) {
  const repos = {};
  for (const repo of names) {
    const route = `repos/${owner}/${repo}`;
    const rulesets = {};
    for (const { id, name } of await api(`${route}/rulesets?includes_parents=false&per_page=100`)) {
      if (name in rulesets) throw new Error(`${repo} has more than one ruleset named ${name}`);
      rulesets[name] = pick(await api(`${route}/rulesets/${id}`), RULESET);
    }
    const labels = await readLabels(route, api);
    const settings = await api(route);
    const missing = SETTINGS.filter((key) => !(key in settings));
    if (missing.length) throw new Error(`${repo} settings lack ${missing.join(', ')}`);
    repos[repo] = { settings: pick(settings, SETTINGS), rulesets, labels };
  }
  return normalise(repos);
}

// Creates each missing label and updates each differing one. Never deletes.
async function applyLabels(route, want, live, api) {
  for (const [name, label] of Object.entries(want)) {
    if (!live[name]) await api(`${route}/labels`, { method: 'POST', body: { name, ...label } });
    else if (diff(label, live[name]).length) await api(`${route}/labels/${encodeURIComponent(name)}`, { method: 'PATCH', body: label });
  }
}

// Creates each missing ruleset and updates each differing one, sending back its bypass actors.
async function applyRulesets(route, want, live, api) {
  const ids = Object.fromEntries((await api(`${route}/rulesets?includes_parents=false&per_page=100`)).map(({ id, name }) => [name, id]));
  for (const [name, ruleset] of Object.entries(want)) {
    if (!diff(ruleset, live[name]).length) continue;
    if (!(name in ids)) {
      await api(`${route}/rulesets`, { method: 'POST', body: { name, ...ruleset } });
      continue;
    }
    const { bypass_actors } = await api(`${route}/rulesets/${ids[name]}`);
    await api(`${route}/rulesets/${ids[name]}`, { method: 'PUT', body: { name, ...ruleset, ...(bypass_actors && { bypass_actors }) } });
  }
}

// Changes each drifted setting, ruleset and label. Rulesets and labels that the file does not name are left alone, and a ruleset update sends back its bypass actors.
async function apply(owner, names, file, live, api) {
  for (const repo of names) {
    const route = `repos/${owner}/${repo}`;
    const want = wanted(file, repo);
    const settings = Object.fromEntries(SETTINGS.filter((key) => JSON.stringify(want.settings[key]) !== JSON.stringify(live[repo].settings[key])).map((key) => [key, want.settings[key]]));
    if (Object.keys(settings).length) await api(route, { method: 'PATCH', body: settings });
    await applyLabels(route, want.labels ?? {}, live[repo].labels, api);
    await applyRulesets(route, want.rulesets, live[repo].rulesets, api);
  }
}

async function gh(route, { method, body } = {}) {
  const args = method ? ['-X', method, '--input', '-'] : [];
  const out = execFileSync('gh', ['api', route, ...args], { encoding: 'utf8', input: body && JSON.stringify(body) });
  return out ? JSON.parse(out) : undefined;
}

const show = (value) => (value === undefined ? 'missing' : JSON.stringify(value));

async function run(argv, api = gh, file = FILE, registry = JSON.parse(fs.readFileSync(REGISTRY, 'utf8'))) {
  const { values } = parseArgs({ args: argv, options: { check: { type: 'boolean' }, write: { type: 'boolean' }, apply: { type: 'boolean' } } });
  if ([values.check, values.write, values.apply].filter(Boolean).length !== 1) throw new Error('usage: repo-settings.js --check | --write | --apply');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  const names = repoNames(registry, saved);
  const live = await snapshot(registry.owner, names, api);
  if (values.write) {
    const repos = Object.fromEntries(names.map((name) => [name, overrides(normalise(saved.default), live[name]) ?? {}]));
    fs.writeFileSync(file, `${JSON.stringify({ default: saved.default, repos }, null, 2)}\n`);
  }
  if (values.apply) await apply(registry.owner, names, saved, live, api);
  if (values.check) {
    const problems = names.flatMap((name) => diff(wanted(saved, name), { ...live[name], labels: onlyNamed(wanted(saved, name).labels, live[name].labels) }, [name]));
    if (problems.length) {
      throw new Error(problems.map(({ path: where, want, got }) => `${where}: want ${show(want)}, got ${show(got)}`).join('\n'));
    }
  }
}

if (require.main === module) {
  run(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}

module.exports = { SETTINGS, diff, merge, normalise, overrides, run, snapshot };
