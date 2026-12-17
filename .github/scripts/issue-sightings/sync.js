const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { parseArgs } = require('node:util');
const { accessToken, fetchSightings } = require('./posthog.js');

const REGISTRY = path.join(__dirname, '..', '..', 'repos.json');
const LABEL = 'from-telemetry';
const CREATE_CAP = 5;
const TITLE_MAX = 80;
const MAX_FLAGS = 8;
const MARKER = /^<!-- sighting:([0-9a-f]{16}) -->(?:\r?\n|$)/;
const HASH = /^[0-9a-f]{16}$/;
const COMPONENT = /^[a-z0-9][a-z0-9._:/-]{0,63}$/i;
const FLAG = /^[A-Za-z][A-Za-z -]{0,31}$/;
const KINDS = new Set(['Harm', 'Stops sessions', 'Breaks feature', 'User impacting', 'Costly', 'Slow', 'Slows development', 'Technical debt']);
const FLAGS = new Set([...KINDS, 'Every session', 'No workaround', 'Rarely used', 'Unproven']);

const warn = (message) => `::warning::${message}`;

function neutralise(title) {
  const text = String(title).replace(/[\p{C}\p{Z}@#<>`[\]\\]+/gu, ' ').trim();
  const chars = [...text];
  return chars.length > TITLE_MAX ? `${chars.slice(0, TITLE_MAX - 1).join('').trim()}…` : text;
}

function parseFlags(value) {
  let flags = value;
  if (typeof value === 'string') {
    try {
      flags = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  const valid = Array.isArray(flags) && flags.length <= MAX_FLAGS && flags.every((flag) => typeof flag === 'string' && FLAG.test(flag));
  return valid ? [...new Set(flags)].sort() : undefined;
}

const unknownFlag = (flags) => flags?.find((flag) => !FLAGS.has(flag));
const lacksKind = (flags) => flags?.length > 0 && !flags.some((flag) => KINDS.has(flag));

// Returns the row with parsed fields, or undefined when any field is not valid. Flags need a kind flag unless empty.
function validate(row, repos, log = () => {}) {
  const seen = Array.isArray(row.seen) ? row.seen.map(Date.parse) : [];
  const flags = parseFlags(row.flags);
  const title = neutralise(row.title ?? '');
  const repo = repos.get(row.package);
  const unknown = unknownFlag(flags);
  if (unknown !== undefined) {
    log(warn(`Sighting ${row.hash} has the unknown flag "${unknown}", so it was skipped`));
    return undefined;
  }
  if (lacksKind(flags)) {
    log(warn(`Sighting ${row.hash} has flags but no kind flag, so it was skipped`));
    return undefined;
  }
  const valid = HASH.test(row.hash) && repo && COMPONENT.test(row.component) && flags && title && seen.length > 0 && seen.every(Number.isFinite);
  return valid ? { hash: row.hash, repo, component: row.component, flags, title, seen } : undefined;
}

function oldestByHash(issues, log) {
  const kept = new Map();
  const sorted = [...issues].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.number - b.number);
  for (const issue of sorted) {
    const hash = MARKER.exec(issue.body ?? '')?.[1];
    if (!hash) continue;
    if (kept.has(hash)) log(warn(`Issue #${issue.number} repeats the sighting marker of #${kept.get(hash).number}`));
    else kept.set(hash, issue);
  }
  return kept;
}

async function allIssues(repo, owner, api) {
  const issues = [];
  for (let page = 1; ; page++) {
    const batch = await api(`repos/${owner}/${repo}/issues?state=all&per_page=100&page=${page}`);
    issues.push(...batch.filter((issue) => !issue.pull_request));
    if (batch.length < 100) return issues;
  }
}

const timesSeen = (row, issue) => {
  if (issue.labels.some(({ name }) => name === LABEL)) return row.seen.length;
  return row.seen.filter((time) => time >= Date.parse(issue.created_at)).length;
};

const body = (row) => `<!-- sighting:${row.hash} -->\nReported by telemetry from ${row.seen.length} install(s). Component: \`${row.component}\`.\n`;

// Returns 'create', a score entry, or undefined when the row needs nothing.
function decide(row, matched, closed) {
  const issue = matched.get(row.hash);
  if (!issue) return closed.has(row.hash) ? undefined : 'create';
  const times = timesSeen(row, issue);
  return times > 0 ? { repo: row.repo, number: issue.number, times } : undefined;
}

function plan(rows, issuesByRepo, log) {
  const scores = [];
  const creates = [];
  for (const [repo, issues] of issuesByRepo) {
    const matched = oldestByHash(issues.filter((issue) => issue.state !== 'closed'), log);
    const closed = oldestByHash(issues.filter((issue) => issue.state === 'closed'), () => {});
    for (const row of rows.filter((candidate) => candidate.repo === repo)) {
      const result = decide(row, matched, closed);
      if (result === 'create') creates.push(row);
      else if (result) scores.push(result);
    }
  }
  creates.sort((a, b) => b.seen.length - a.seen.length || a.hash.localeCompare(b.hash));
  return { scores, creates: creates.slice(0, CREATE_CAP) };
}

function commands(owner, { scores, creates }) {
  const scoreArgs = scores.map(({ repo, number, times }) => ({ label: `score ${owner}/${repo}#${number}`, args: ['issue', 'score', '-R', `${owner}/${repo}`, String(number), '--times-seen', String(times)] }));
  const createArgs = creates.map((row) => ({
    label: `file "${row.title}" in ${owner}/${row.repo}`,
    args: ['issue', 'create', '-R', `${owner}/${row.repo}`, `--title=${row.title}`, '--body-file', '-', '--label', LABEL, ...(row.flags.length ? row.flags.flatMap((flag) => ['--flag', flag]) : ['--no-flags']), '--times-seen', String(row.seen.length), '--effort-flag', 'Open design'],
    input: body(row),
  }));
  return [...scoreArgs, ...createArgs];
}

async function gh(route) {
  const out = execFileSync('gh', ['api', route], { encoding: 'utf8' });
  return JSON.parse(out);
}

const cliDefault = (args, input) => execFileSync('fai-prompts', args, { encoding: 'utf8', input });

const defaults = () => ({
  fetchSightings: async (env) => fetchSightings(await accessToken(env)),
  cli: cliDefault,
  registry: JSON.parse(fs.readFileSync(REGISTRY, 'utf8')),
  env: process.env,
  log: console.log,
});

function execute(commands, { cli, log }) {
  const errors = [];
  for (const { label, args, input } of commands) {
    try {
      const out = cli(args, input).trim().split('\n').at(-1);
      log(`${label}${args[1] === 'create' ? `: ${out}` : ''}`);
    } catch (error) {
      errors.push(`${label}: ${error.message}`);
    }
  }
  return errors;
}

async function run(argv, api = gh, deps = {}) {
  const { values } = parseArgs({ args: argv, options: { 'dry-run': { type: 'boolean' } } });
  const { fetchSightings: read, cli, registry, env, log } = { ...defaults(), ...deps };
  const repos = new Map(registry.repos.map(({ package: name, repo }) => [name, repo]));
  const all = await read(env);
  const rows = all.map((row) => validate(row, repos, log)).filter(Boolean);
  if (rows.length < all.length) log(warn(`${all.length - rows.length} sighting rows failed validation and were skipped`));
  const issuesByRepo = new Map();
  for (const repo of new Set(rows.map((row) => row.repo))) issuesByRepo.set(repo, await allIssues(repo, registry.owner, api));
  const todo = commands(registry.owner, plan(rows, issuesByRepo, log));
  if (values['dry-run']) {
    for (const { label } of todo) log(`would ${label}`);
    return;
  }
  const errors = execute(todo, { cli, log });
  if (errors.length) throw new Error(errors.join('\n'));
}

if (require.main === module) {
  run(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}

module.exports = { run };
