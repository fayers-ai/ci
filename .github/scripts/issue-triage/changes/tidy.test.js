const test = require('node:test');
const assert = require('node:assert/strict');
const { tidyPrompt, plannedTidy, applyTidy, scoreTidied, tidyNote } = require('./tidy.js');

const ORG_FIELDS = [
  { name: 'Priority flags', id: 'F1', options: [{ name: 'Breaks feature', id: 'o1' }, { name: 'Every session', id: 'o2' }, { name: 'Technical debt', id: 'o3' }] },
  { name: 'Effort flags', id: 'F2', options: [{ name: 'Several areas', id: 'e1' }, { name: 'Open design', id: 'e2' }] },
  { name: 'Est lines', id: 'F3' },
];
const flag = (name) => ({ name, definition: `${name} means x.` });
const RULES = {
  kinds: ['Breaks feature', 'Technical debt'].map(flag),
  modifiers: ['Every session', 'Rarely used'].map(flag),
  effort: ['Several areas', 'Open design'].map(flag),
};
const TYPES = [{ name: 'Bug', id: 'T1' }, { name: 'Task', id: 'T2' }];
const stateOf = (nodes) => JSON.stringify({ types: TYPES, issues: nodes });
const values = (...v) => ({ nodes: v });
const multi = (name, ...options) => ({ __typename: 'IssueFieldMultiSelectValue', field: { name }, options: options.map((n) => ({ name: n })) });

const issues = [1, 2, 3].map((number) => ({ repo: 'org/a', number, title: `t${number}`, body: '', labels: [] }));

// A gh stand-in that answers the org fields and the repo state, and records every other call.
function fakeGh(nodes) {
  const calls = [];
  const gh = (args) => {
    const query = args.find((a) => a.startsWith('query=')) || '';
    if (query.includes('organization(')) return JSON.stringify(ORG_FIELDS);
    if (query.includes('repository(')) return `${stateOf(nodes)}\n`;
    calls.push(query);
    return '';
  };
  return { gh, calls };
}

test('the prompt lists the flags and definitions it is given', () => {
  assert.match(tidyPrompt(RULES), /Breaks feature: Breaks feature means x\./);
  assert.match(tidyPrompt(RULES), /Open design: Open design means x\./);
});

test('the window of asked issues moves on, so unlabelled issues do not hold the slots', () => {
  const { gh } = fakeGh(issues.map((i) => ({ number: i.number, id: `I${i.number}`, issueType: null, issueFieldValues: values() })));
  const askedIn = (start) => {
    let prompt = '';
    plannedTidy(issues, new Set(), (p) => { prompt = p; return ''; }, (i) => `D${i.number}`, gh, { rules: RULES, max: 2, start });
    return prompt.match(/D\d/g);
  };
  assert.deepEqual(askedIn(0), ['D1', 'D2']);
  assert.deepEqual(askedIn(2), ['D3', 'D1']);
});

const answer = (lines) => () => lines.join('\n');

test('an issue with no type and no flags gets a type and the flags the model picks', () => {
  const { gh } = fakeGh([{ number: 1, id: 'I1', issueType: null, issueFieldValues: values() }]);
  const plans = plannedTidy(issues.slice(0, 1), new Set(), answer(['- org/a#1: type=Bug; flags=Breaks feature, Every session; effort=Several areas; lines=120']), () => 'd', gh, { rules: RULES });
  assert.equal(plans.length, 1);
  assert.deepEqual(plans[0].typeId, 'T1');
  assert.deepEqual(plans[0].fields, [
    { fieldId: 'F1', multiSelectOptionIds: ['o1', 'o2'] },
    { fieldId: 'F2', multiSelectOptionIds: ['e1'] },
    { fieldId: 'F3', numberValue: 120 },
  ]);
});

test('an issue that already has a type and flags is not asked about and not changed', () => {
  const { gh } = fakeGh([{ number: 1, id: 'I1', issueType: { name: 'Bug' }, issueFieldValues: values(multi('Priority flags', 'Breaks feature')) }]);
  let asked = 0;
  const plans = plannedTidy(issues.slice(0, 1), new Set(), () => { asked += 1; return ''; }, () => 'd', gh, { rules: RULES });
  assert.deepEqual(plans, []);
  assert.equal(asked, 0);
});

test('stored flags are never overwritten: only the missing type is set', () => {
  const { gh } = fakeGh([{ number: 1, id: 'I1', issueType: null, issueFieldValues: values(multi('Priority flags', 'Breaks feature')) }]);
  const plans = plannedTidy(issues.slice(0, 1), new Set(), answer(['- org/a#1: type=Task; flags=Technical debt; effort=none; lines=10']), () => 'd', gh, { rules: RULES });
  assert.equal(plans[0].typeId, 'T2');
  assert.deepEqual(plans[0].fields, []);
});

test('closed duplicates are left out', () => {
  const { gh } = fakeGh(issues.map((i) => ({ number: i.number, id: `I${i.number}`, issueType: null, issueFieldValues: values() })));
  let prompt = '';
  plannedTidy(issues, new Set([issues[1]]), (p) => { prompt = p; return ''; }, (i) => `D${i.number}`, gh, { rules: RULES });
  assert.match(prompt, /D1/);
  assert.doesNotMatch(prompt, /D2/);
});

test('an unknown type or flag, a clashing modifier or a missing kind is dropped, never written', () => {
  const { gh } = fakeGh(issues.map((i) => ({ number: i.number, id: `I${i.number}`, issueType: null, issueFieldValues: values() })));
  const plans = plannedTidy(issues, new Set(), answer([
    '- org/a#1: type=Nonsense; flags=Invented; effort=none; lines=5',
    '- org/a#2: type=Bug; flags=Every session; effort=Several areas; lines=5',
    '- org/a#3: type=Bug; flags=Breaks feature; effort=Several areas',
  ]), () => 'd', gh, { rules: RULES });
  assert.equal(plans.find((p) => p.issue.number === 1), undefined);
  const two = plans.find((p) => p.issue.number === 2);
  assert.deepEqual(two.fields, []);
  const three = plans.find((p) => p.issue.number === 3);
  assert.deepEqual(three.fields, [{ fieldId: 'F1', multiSelectOptionIds: ['o1'] }]);
});

test('Open design needs no line count', () => {
  const { gh } = fakeGh([{ number: 1, id: 'I1', issueType: { name: 'Bug' }, issueFieldValues: values() }]);
  const plans = plannedTidy(issues.slice(0, 1), new Set(), answer(['- org/a#1: type=Bug; flags=Breaks feature; effort=Open design']), () => 'd', gh, { rules: RULES });
  assert.deepEqual(plans[0].fields, [{ fieldId: 'F1', multiSelectOptionIds: ['o1'] }, { fieldId: 'F2', multiSelectOptionIds: ['e2'] }]);
});

test('apply writes the type and the fields once per issue, and writes nothing for an empty plan', () => {
  const { gh, calls } = fakeGh([{ number: 1, id: 'I1', issueType: null, issueFieldValues: values() }]);
  const plans = plannedTidy(issues.slice(0, 1), new Set(), answer(['- org/a#1: type=Bug; flags=Breaks feature; effort=none; lines=50']), () => 'd', gh, { rules: RULES });
  applyTidy(plans, gh);
  assert.equal(calls.length, 2);
  assert.match(calls[0], /updateIssue\(input: \{id: "I1", issueTypeId: "T1"\}\)/);
  assert.match(calls[1], /setIssueFieldValue\(input: \{issueId: "I1", issueFields: \[\{fieldId: "F1", multiSelectOptionIds: \["o1"\]\}, \{fieldId: "F3", numberValue: 50\}\]\}\)/);
  assert.doesNotMatch(calls.join('\n'), /Done/);
  calls.length = 0;
  applyTidy([], gh);
  assert.equal(calls.length, 0);
});

test('the note lists each planned change', () => {
  const { gh } = fakeGh([{ number: 1, id: 'I1', issueType: null, issueFieldValues: values() }]);
  const plans = plannedTidy(issues.slice(0, 1), new Set(), answer(['- org/a#1: type=Bug; flags=Breaks feature; effort=none; lines=50']), () => 'd', gh, { rules: RULES });
  assert.match(tidyNote(plans, true), /## Planned type and flags\n- org\/a#1: type Bug, flags Breaks feature, lines 50/);
  assert.equal(tidyNote([], false), '');
});

test('the state query selects field names inside each value type, not on the union', () => {
  let query = '';
  const gh = (args) => {
    const q = args.find((a) => a.startsWith('query=')) || '';
    if (q.includes('organization(')) return JSON.stringify(ORG_FIELDS);
    query = q;
    return stateOf([]);
  };
  plannedTidy(issues, new Set(), () => '', (i) => `D${i.number}`, gh, { rules: RULES, max: 2, start: 0 });
  const nodes = query.slice(query.indexOf('issueFieldValues'));
  assert.doesNotMatch(nodes, /nodes \{ __typename field/);
  for (const type of ['Date', 'MultiSelect', 'Number', 'SingleSelect', 'Text']) {
    assert.match(nodes, new RegExp(`\\.\\.\\. on IssueField${type}Value \\{[^}]*field \\{ \\.\\.\\. on IssueFieldCommon \\{ name \\}`));
  }
});

test('a failed score call logs a warning and the later issues are still scored', (t) => {
  const out = [];
  t.mock.method(console, 'log', (m) => out.push(m));
  const scored = [];
  const plans = [1, 2].map((number) => ({ issue: { repo: 'org/a', number }, fields: ['x'] }));
  scoreTidied(plans, (args) => {
    scored.push(args[args.length - 1]);
    if (args[args.length - 1] === '1') throw new Error('boom');
  });
  assert.deepEqual(scored, ['1', '2']);
  assert.match(out.join('\n'), /::warning::Could not score org\/a#1: boom/);
});
