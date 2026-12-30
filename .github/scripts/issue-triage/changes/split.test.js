const test = require('node:test');
const assert = require('node:assert/strict');
const { splitPrompt, plannedSplit, applySplit, splitNote, PROPOSAL_MARKER, FILED_MARKER } = require('./split.js');

const big = (number, extra = {}) => ({ repo: 'org/a', number, title: `big ${number}`, body: 'x'.repeat(2000), labels: [], comments: [], ...extra });
const answer = '## org/a#1\n- Add parser: Parse the input.\n- Add writer: Write the output.\n';
const fileLabel = { name: 'triage:split' };
const proposal = { body: `[LLM] Proposed split:\n- Add parser: Parse the input.\n- Add writer: Write the output.\n\n${PROPOSAL_MARKER}` };

test('the prompt asks for pieces under the issue id', () => {
  assert.match(splitPrompt(), /## <id>/);
});

test('a large issue gets one proposal and a small or proposed one gets none', () => {
  const issues = [big(1), big(2, { body: 'short' }), big(3, { comments: [proposal] })];
  const asked = [];
  const plan = plannedSplit(issues, new Set(), (p) => {
    asked.push(p);
    return answer;
  });
  assert.equal(plan.proposals.length, 1);
  assert.equal(plan.proposals[0].issue.number, 1);
  assert.equal(plan.proposals[0].pieces.length, 2);
  assert.doesNotMatch(asked[0].split('Open issue titles')[0], /big 2|big 3/);
});

test('no model call is made when no issue is a candidate', () => {
  const plan = plannedSplit([big(2, { body: 'short' })], new Set(), () => assert.fail('asked'));
  assert.deepEqual(plan, { proposals: [], files: [] });
});

test('a labelled issue files its proposed pieces except one that matches an open issue', () => {
  const issue = big(1, { labels: [fileLabel], comments: [proposal] });
  const plan = plannedSplit([issue, { repo: 'org/b', number: 9, title: 'add PARSER', body: '', labels: [] }], new Set(), () => assert.fail('asked'));
  assert.equal(plan.files.length, 1);
  assert.deepEqual(plan.files[0].pieces.map((p) => p.title), ['Add writer']);
});

test('a filed or unlabelled issue files nothing', () => {
  const filed = big(1, { labels: [fileLabel], comments: [proposal, { body: FILED_MARKER }] });
  const plan = plannedSplit([filed, big(2, { comments: [proposal] })], new Set(), () => '');
  assert.deepEqual(plan.files, []);
});

test('apply comments a proposal, and files pieces as sub-issues then marks the issue filed and drops the label', () => {
  const calls = [];
  const gh = (args) => {
    calls.push(args.join(' '));
    return { create: 'https://github.com/org/a/issues/50\n', list: '[]' }[args[1]] || '';
  };
  const issue = big(1);
  applySplit({ proposals: [{ issue, pieces: [{ title: 'T', description: 'D' }] }], files: [{ issue, pieces: [{ title: 'T', description: 'D' }] }] }, gh);
  assert.match(calls[1], /issue list -R org\/a --state open/);
  assert.match(calls[0], /issue comment .*issues\/1 --body/);
  assert.match(calls[0], new RegExp(PROPOSAL_MARKER));
  assert.ok(calls.some((c) => /issue create -R org\/a --title T/.test(c)));
  assert.ok(calls.some((c) => /issue edit https:\/\/github.com\/org\/a\/issues\/1 --add-sub-issue https:\/\/github.com\/org\/a\/issues\/50/.test(c)));
  assert.match(calls.at(-2), new RegExp(FILED_MARKER));
  assert.match(calls.at(-1), /--remove-label triage:split/);
});

test('the note lists the plan', () => {
  const plan = { proposals: [{ issue: big(1), pieces: [{ title: 'T', description: 'D' }] }], files: [] };
  assert.match(splitNote(plan, true), /Planned split proposals[\s\S]*org\/a#1: T/);
  assert.equal(splitNote({ proposals: [], files: [] }, true), '');
});

test('a piece already filed by the App token is not filed again after a crash', () => {
  const calls = [];
  const gh = (args) => {
    calls.push(args.join(' '));
    return { create: 'https://github.com/org/a/issues/51\n', list: JSON.stringify([{ title: 'Add Parser' }]) }[args[1]] || '';
  };
  const pieces = [{ title: 'Add parser', description: 'P' }, { title: 'Add writer', description: 'W' }];
  applySplit({ proposals: [], files: [{ issue: big(1), pieces }] }, gh);
  assert.deepEqual(calls.filter((c) => c.startsWith('issue create')).map((c) => c.match(/--title (.*?) --body/)[1]), ['Add writer']);
});

test('the candidate window rotates by day and the prompt carries the full body and the open titles', () => {
  const issues = [1, 2, 3, 4, 5, 6].map((n) => big(n, { body: `${'x'.repeat(3000)}END${n}` }));
  const asked = [];
  plannedSplit(issues, new Set(), (p) => {
    asked.push(p);
    return '';
  }, { start: 5 });
  assert.match(asked[0], /big 6[\s\S]*big 1[\s\S]*big 4/);
  assert.doesNotMatch(asked[0].split('Open issue titles')[0], /big 5/);
  assert.match(asked[0], /END6/);
  assert.match(asked[0], /Open issue titles:[\s\S]*big 5/);
});
