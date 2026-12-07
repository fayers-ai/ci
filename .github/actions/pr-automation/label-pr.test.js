const test = require('node:test');
const assert = require('node:assert/strict');
const { hasBreakingChange, labelBlocked, labelArea, matchesLabel } = require('./label-pr.js');

test('bang before colon marks breaking regardless of body', () => {
  assert.equal(hasBreakingChange('feat!: drop old api', ''), true);
});

test('scoped bang before colon marks breaking', () => {
  assert.equal(hasBreakingChange('feat(scope)!: drop old api', ''), true);
});

test('BREAKING CHANGE footer marks breaking', () => {
  assert.equal(
    hasBreakingChange('feat: add widget', 'Some body.\n\nBREAKING CHANGE: removes old api'),
    true
  );
});

test('no bang and no footer is not breaking', () => {
  assert.equal(hasBreakingChange('feat: add widget', 'Just a normal change.'), false);
});

test('missing body does not throw', () => {
  assert.equal(hasBreakingChange('feat: add widget', undefined), false);
});

function blockedFixture({ reviewDecision = null, reviews = [], labels = [], events = [], state = 'OPEN', createLabelError = null, existingLabel = {}, updateLabelError = null }) {
  const calls = [];
  let created;
  const issues = {
    createLabel: async (args) => {
      calls.push(['createLabel', args.name]);
      created = args;
      if (createLabelError) throw createLabelError;
    },
    getLabel: async ({ name }) => ({ data: { name, color: created.color.toUpperCase(), description: created.description, ...existingLabel } }),
    updateLabel: async (args) => {
      calls.push(['updateLabel', args.name]);
      if (updateLabelError) throw updateLabelError;
    },
    addLabels: async (args) => calls.push(['addLabels', args.labels]),
    removeLabel: async () => assert.fail('removal must use the token client'),
    listEvents: 'events',
  };
  const removeClient = { rest: { issues: { removeLabel: async (args) => calls.push(['removeLabel', args.name]) } } };
  const github = {
    paginate: async () => events.map(([name, login]) => ({ event: 'labeled', label: { name }, actor: { login } })),
    graphql: async () => ({
      repository: {
        pullRequest: {
          id: 'PR_1',
          number: 7,
          state,
          isDraft: true,
          reviewDecision,
          latestOpinionatedReviews: { nodes: reviews.map(([state, authorCanPushToRepository]) => ({ state, authorCanPushToRepository })) },
          headRefOid: 'abc',
          labels: { nodes: labels.map((name) => ({ name })) },
        },
      },
    }),
    rest: {
      issues,
      pulls: { get: async ({ pull_number }) => ({ data: { head: { sha: `head${pull_number}` }, labels: labels.map((name) => ({ name })) } }) },
      repos: { getCombinedStatusForRef: async () => ({ data: { statuses: [] } }), createCommitStatus: async ({ sha, context: name, state }) => statuses.push([name, sha, state]) },
    },
  };
  const statuses = [];
  const context = { repo: { owner: 'o', repo: 'r' }, payload: { pull_request: { number: 7 } } };
  const core = { info() {}, warning: (message) => calls.push(['warning', message]) };
  return { github, removeClient, context, core, calls, statuses };
}

const changesLabelled = [['createLabel', 'blocked:changes-requested'], ['addLabels', ['blocked:changes-requested']]];

test('blocked PR gets the changes-requested label, creating it first', async () => {
  const { github, context, core, calls } = blockedFixture({ reviewDecision: 'CHANGES_REQUESTED' });
  await labelBlocked({ github, context, core });
  assert.deepEqual(calls, changesLabelled);
});

test('only a reviewer with push access requesting changes labels a PR without a review decision', async () => {
  for (const [canPush, expected] of [[true, changesLabelled], [false, []]]) {
    const { github, context, core, calls } = blockedFixture({ reviews: [['APPROVED', true], ['CHANGES_REQUESTED', canPush]] });
    await labelBlocked({ github, context, core });
    assert.deepEqual(calls, expected, String(canPush));
  }
});

test('an open PR gets its unblocked status from its live labels', async () => {
  const { github, context, core, statuses } = blockedFixture({ labels: ['blocked'] });
  await labelBlocked({ github, context, core });
  assert.deepEqual(statuses, [['unblocked', 'head7', 'pending']]);
});

test('already-labelled blocked PR is left alone', async () => {
  const { github, context, core, calls } = blockedFixture({ reviewDecision: 'CHANGES_REQUESTED', labels: ['blocked:changes-requested'] });
  await labelBlocked({ github, context, core });
  assert.deepEqual(calls, []);
});

test('unblocked PR without the label is left alone', async () => {
  const { github, context, core, calls } = blockedFixture({});
  await labelBlocked({ github, context, core });
  assert.deepEqual(calls, []);
});

test('a cleared PR loses only a changes-requested label automation added', async () => {
  const bot = 'github-actions[bot]';
  for (const [labels, events, expected] of [
    [['blocked:changes-requested'], [['blocked:changes-requested', bot]], [['removeLabel', 'blocked:changes-requested']]],
    [['blocked:changes-requested'], [['blocked:changes-requested', bot], ['blocked:changes-requested', 'someone']], []],
    [['blocked'], [['blocked', bot]], []],
  ]) {
    const f = blockedFixture({ labels, events });
    await labelBlocked(f);
    assert.deepEqual(f.calls, expected, JSON.stringify(events));
  }
});

test('closed PR is left alone', async () => {
  const { github, context, core, calls } = blockedFixture({ state: 'CLOSED', reviewDecision: 'CHANGES_REQUESTED' });
  await labelBlocked({ github, context, core });
  assert.deepEqual(calls, []);
});

test('existing blocked label does not stop labelling', async () => {
  const { github, context, core, calls } = blockedFixture({
    reviewDecision: 'CHANGES_REQUESTED',
    createLabelError: Object.assign(new Error('already exists'), { status: 422 }),
  });
  await labelBlocked({ github, context, core });
  assert.deepEqual(calls.slice(-2), [['createLabel', 'blocked:changes-requested'], ['addLabels', ['blocked:changes-requested']]]);
  assert.equal(calls.some(([kind]) => kind === 'warning'), false);
});

test('an existing label with another color or description is updated', async () => {
  for (const existingLabel of [{ color: '000000' }, { description: 'Old text' }]) {
    const { github, context, core, calls } = blockedFixture({
      reviewDecision: 'CHANGES_REQUESTED',
      createLabelError: Object.assign(new Error('already exists'), { status: 422 }),
      existingLabel,
    });
    await labelBlocked({ github, context, core });
    assert.deepEqual(calls.slice(-2), [['updateLabel', 'blocked:changes-requested'], ['addLabels', ['blocked:changes-requested']]]);
  }
});

test('a failed label update warns and still adds the label', async () => {
  const { github, context, core, calls } = blockedFixture({
    reviewDecision: 'CHANGES_REQUESTED',
    createLabelError: Object.assign(new Error('already exists'), { status: 422 }),
    existingLabel: { description: 'Old text' },
    updateLabelError: new Error('forbidden'),
  });
  await labelBlocked({ github, context, core });
  assert.equal(calls.some(([kind, message]) => kind === 'warning' && message.includes('Failed to update label')), true);
  assert.deepEqual(calls.at(-1), ['addLabels', ['blocked:changes-requested']]);
});

const AREAS = {
  ci: [{ 'changed-files': [{ 'any-glob-to-any-file': '.github/**' }] }],
  tests: [{ 'changed-files': [{ 'any-glob-to-any-file': ['tests/**'] }] }],
  rules: [{ all: [{ 'changed-files': [{ 'any-glob-to-any-file': ['src/**'] }, { 'all-globs-to-all-files': '!src/prompts/**' }] }] }],
};

async function runArea({ files, labels, botLabelled = [] }) {
  const calls = [];
  const github = {
    paginate: async (method, params) => (await method(params)).data,
    rest: {
      pulls: { listFiles: async () => ({ data: files.map((filename) => ({ filename })) }) },
      issues: {
        addLabels: async ({ labels }) => calls.push(['add', ...labels]),
        removeLabel: async ({ name }) => calls.push(['remove', name]),
        listEvents: async () => ({ data: botLabelled.map((name) => ({ event: 'labeled', label: { name }, actor: { login: 'github-actions[bot]' } })) }),
        setLabels: async () => calls.push(['set']),
      },
    },
  };
  await labelArea({ github, core: { info() {}, warning() {} }, target: { owner: 'o', repo: 'r', issue_number: 1 }, labels, config: AREAS });
  return calls;
}

test('adds matching area labels without replacing the label set, so a label added meanwhile is kept', async () => {
  assert.deepEqual(await runArea({ files: ['.github/a.yml', 'tests/t.py'], labels: ['review:agent'] }), [['add', 'ci', 'tests']]);
});

test('removes a stale area label only when the bot added it', async () => {
  assert.deepEqual(await runArea({ files: ['README.md'], labels: ['ci', 'tests'], botLabelled: ['ci'] }), [['remove', 'ci']]);
});

test('matches area globs with dot segments, all-of configs and negations', () => {
  assert.equal(matchesLabel(AREAS.ci, ['.github/workflows/x.yml']), true);
  assert.equal(matchesLabel(AREAS.rules, ['src/a/.b.py']), true);
  assert.equal(matchesLabel(AREAS.rules, ['src/a.py', 'src/prompts/x.md']), false);
  assert.equal(matchesLabel(AREAS.tests, ['testsx/a']), false);
  assert.equal(matchesLabel([{ 'changed-files': [{ 'any-glob-to-any-file': 'a/**/b' }] }], ['a/b']), true);
  assert.equal(matchesLabel([{ 'changed-files': [{ 'any-glob-to-any-file': 'a/**/b' }] }], ['a/xb']), false);
});

test('ORs bare changed-files entries and items into one any block, as actions/labeler does', () => {
  const a = { 'any-glob-to-any-file': 'a/**' };
  const b = { 'any-glob-to-any-file': 'b/**' };
  assert.equal(matchesLabel([{ 'changed-files': [a, b] }], ['b/x']), true);
  assert.equal(matchesLabel([{ 'changed-files': [a] }, { 'changed-files': [b] }], ['b/x']), true);
  assert.equal(matchesLabel([{ any: [{ 'changed-files': [a] }] }, { 'changed-files': [b] }], ['b/x']), true);
  assert.equal(matchesLabel([{ 'changed-files': [a, b] }], ['c/x']), false);
});

test('checks both the any and the all block of one item, and all needs a changed file', () => {
  const notC = { all: [{ 'changed-files': [{ 'all-globs-to-all-files': '!c/**' }] }] };
  assert.equal(matchesLabel([{ any: [{ 'changed-files': [{ 'any-glob-to-any-file': 'a/**' }] }], ...notC }], ['b/x']), false);
  assert.equal(matchesLabel([{ any: [{ 'changed-files': [{ 'any-glob-to-any-file': 'a/**' }] }], ...notC }], ['a/x']), true);
  assert.equal(matchesLabel([notC], []), false);
});
