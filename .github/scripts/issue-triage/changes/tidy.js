// Tidies open issues for the daily triage (triage.js): sets the issue type where an issue has none, and the score inputs where it has none.
// The score inputs are the org issue fields "Priority flags", "Effort flags" and "Est lines", the same ones `fai-prompts issue create` sets.
// Nothing here closes an issue or sets a project status. Issues that are being worked on are tidied like the rest.
const PRIORITY_FIELD = 'Priority flags';
const EFFORT_FIELD = 'Effort flags';
const LINES_FIELD = 'Est lines';
const MAX_ISSUES = 25;
const DAY_MS = 86400000;
const REF = '((?:[\\w.-]+\\/[\\w.-]+)?#\\d+)';

// The flag names and definitions come from issues/score.py of the prompts package, passed in as `rules`: {kinds, modifiers, effort}, each a list of {name, definition}.
const names = (flags) => flags.map((f) => f.name);
const described = (flags) => flags.map((f) => `${f.name}: ${f.definition}`).join(' ');

function tidyPrompt(rules) {
  return 'You label GitHub issues. Reply with one line per issue and nothing else: ' +
    '"- <id>: type=<type>; flags=<priority flags>; effort=<effort flags or none>; lines=<number>", where <id> is the issue id exactly as given. ' +
    'Types: Bug (the product fails its designed behaviour), Feature (new or changed behaviour), Task (a change no user sees), Epic (a parent that tracks large work). ' +
    `Priority flags, comma separated, with one or more kinds. Kinds: ${described(rules.kinds)} ` +
    `Add modifiers where they hold. Modifiers: ${described(rules.modifiers)} Never give both Every session and Rarely used. ` +
    `Effort flags, comma separated. ${described(rules.effort)} lines is the expected changed lines over all PRs, not needed with Open design.`;
}

const NAME = 'field { ... on IssueFieldCommon { name } }';
const VALUE = `__typename ... on IssueFieldDateValue { ${NAME} } ... on IssueFieldTextValue { ${NAME} } ... on IssueFieldSingleSelectValue { ${NAME} } ... on IssueFieldMultiSelectValue { ${NAME} options { name } } ... on IssueFieldNumberValue { ${NAME} value }`;
const STATE_QUERY = `query($o: String!, $r: String!, $endCursor: String) { repository(owner: $o, name: $r) { issueTypes(first: 20) { nodes { id name } } issues(states: OPEN, first: 100, after: $endCursor) { pageInfo { hasNextPage endCursor } nodes { number id issueType { name } issueFieldValues(first: 20) { nodes { ${VALUE} } } } } } }`;
const FIELDS_QUERY = 'query($o: String!) { organization(login: $o) { issueFields(first: 50) { nodes { ... on IssueFieldMultiSelect { id name options { id name } } ... on IssueFieldNumber { id name } } } } }';

function orgFields(owner, run) {
  const nodes = JSON.parse(run(['api', 'graphql', '-f', `query=${FIELDS_QUERY}`, '-f', `o=${owner}`, '--jq', '.data.organization.issueFields.nodes']));
  return new Map(nodes.filter((n) => n.name).map((n) => [n.name, n]));
}

// The open issues of a repo with their type and whether they hold score inputs, and the repo's issue types.
function repoState(repo, run) {
  const [owner, name] = repo.split('/');
  const out = run(['api', 'graphql', '--paginate', '-f', `query=${STATE_QUERY}`, '-f', `o=${owner}`, '-f', `r=${name}`, '--jq', '.data.repository | {types: .issueTypes.nodes, issues: .issues.nodes}']);
  const pages = out.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  const issues = new Map();
  for (const page of pages) {
    for (const n of page.issues) {
      const held = (n.issueFieldValues.nodes || []).filter((v) => v.field && [PRIORITY_FIELD, EFFORT_FIELD, LINES_FIELD].includes(v.field.name) && ((v.options || []).length || v.value != null));
      issues.set(n.number, { id: n.id, type: n.issueType?.name, scored: held.length > 0 });
    }
  }
  return { types: new Map(pages[0].types.map((t) => [t.name, t.id])), issues };
}

const list = (text) => (text || '').split(',').map((s) => s.trim()).filter((s) => s && s !== 'none');

function validFlags(given, rules) {
  const kindNames = names(rules.kinds);
  const flags = given.filter((n) => kindNames.includes(n) || names(rules.modifiers).includes(n));
  const kinds = flags.filter((n) => kindNames.includes(n));
  if (!kinds.length) return [];
  return flags.filter((n) => n !== 'Technical debt' || kinds.length === 1).filter((n) => n !== 'Rarely used' || !flags.includes('Every session'));
}

function answers(output) {
  const found = new Map();
  for (const line of output.split('\n')) {
    const item = line.match(new RegExp(`^\\s*[-*] ${REF}:\\s*(.*)$`));
    if (item) found.set(item[1], Object.fromEntries(item[2].split(';').map((p) => p.split('=').map((s) => s.trim())).filter((p) => p.length === 2)));
  }
  return found;
}

function fieldsOf(answer, org, rules) {
  const flags = validFlags(list(answer.flags), rules).filter((n) => (org.get(PRIORITY_FIELD).options || []).some((o) => o.name === n));
  const effort = list(answer.effort).filter((n) => names(rules.effort).includes(n));
  const lines = /^\d+$/.test(answer.lines || '') ? Number(answer.lines) : null;
  const fields = [];
  const ids = (field, names) => names.map((n) => field.options.find((o) => o.name === n)).filter(Boolean).map((o) => o.id);
  if (flags.length) fields.push({ fieldId: org.get(PRIORITY_FIELD).id, multiSelectOptionIds: ids(org.get(PRIORITY_FIELD), flags) });
  if (flags.length && (lines !== null || effort.includes('Open design'))) {
    if (effort.length) fields.push({ fieldId: org.get(EFFORT_FIELD).id, multiSelectOptionIds: ids(org.get(EFFORT_FIELD), effort) });
    if (lines !== null) fields.push({ fieldId: org.get(LINES_FIELD).id, numberValue: lines });
  }
  return { fields, flags, effort, lines };
}

// What to set on the issues that lack a type or score inputs. The issues in `epics` get the Epic type and are asked first. Asks the model once, about at most `max` issues, and leaves the rest to the next run.
// The window starts at a different issue each day, so issues the model cannot label do not hold the slots for ever.
function plannedTidy(issues, skip, ask, describe, run, { rules, epics = new Set(), max = MAX_ISSUES, start = Math.floor(Date.now() / DAY_MS) * max } = {}) {
  const states = new Map();
  const org = new Map();
  const wanted = [];
  for (const issue of issues.filter((i) => !skip.has(i))) {
    if (!states.has(issue.repo)) states.set(issue.repo, repoState(issue.repo, run));
    const { types, issues: byNumber } = states.get(issue.repo);
    const state = byNumber.get(issue.number);
    if (state && (!state.type || !state.scored)) wanted.push({ issue, state, types });
  }
  const isEpic = (w) => epics.has(`${w.issue.repo}#${w.issue.number}`);
  const rest = wanted.filter((w) => !isEpic(w));
  const from = rest.length > max ? start % rest.length : 0;
  const asked = [...wanted.filter(isEpic), ...rest.slice(from), ...rest.slice(0, from)].slice(0, max);
  if (!asked.length) return [];
  const found = answers(ask(`Label these issues.\n\n${asked.map((w) => describe(w.issue)).join('\n\n')}`));
  const plans = [];
  for (const { issue, state, types } of asked) {
    const answer = found.get(`${issue.repo}#${issue.number}`);
    const epic = epics.has(`${issue.repo}#${issue.number}`);
    if (!answer && !epic) continue;
    const owner = issue.repo.split('/')[0];
    if (!org.has(owner)) org.set(owner, orgFields(owner, run));
    const typeName = epic ? 'Epic' : answer.type;
    const typeId = !state.type && types.get(typeName);
    const picked = state.scored || !answer ? { fields: [], flags: [], effort: [], lines: null } : fieldsOf(answer, org.get(owner), rules);
    if (typeId || picked.fields.length) plans.push({ issue, id: state.id, typeId: typeId || null, typeName: typeId ? typeName : null, ...picked });
  }
  return plans;
}

const input = (field) => `{${Object.entries(field).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join(', ')}}`;

function applyTidy(plans, run) {
  for (const p of plans) {
    if (p.typeId) run(['api', 'graphql', '-f', `query=mutation { updateIssue(input: {id: ${JSON.stringify(p.id)}, issueTypeId: ${JSON.stringify(p.typeId)}}) { clientMutationId } }`]);
    if (p.fields.length) run(['api', 'graphql', '-f', `query=mutation { setIssueFieldValue(input: {issueId: ${JSON.stringify(p.id)}, issueFields: [${p.fields.map(input).join(', ')}]}) { clientMutationId } }`]);
  }
}

// Scores each issue that got score inputs, so its Priority and Effort are set.
function scoreTidied(plans, run) {
  for (const p of plans.filter((p) => p.fields.length)) {
    try {
      run(['issue', 'score', '--write', '-R', p.issue.repo, String(p.issue.number)]);
    } catch (error) {
      console.log(`::warning::Could not score ${p.issue.repo}#${p.issue.number}: ${error.message}`);
    }
  }
}

function tidyNote(plans, dry) {
  if (!plans.length) return '';
  const lines = plans.map((p) => `- ${p.issue.repo}#${p.issue.number}: ${[p.typeName && `type ${p.typeName}`, p.flags.length && `flags ${p.flags.join(', ')}`, p.effort.length && `effort ${p.effort.join(', ')}`, p.lines !== null && `lines ${p.lines}`].filter(Boolean).join(', ')}`);
  return `\n\n## ${dry ? 'Planned' : 'Set'} type and flags\n${lines.join('\n')}`;
}

module.exports = { tidyPrompt, plannedTidy, applyTidy, scoreTidied, tidyNote };
