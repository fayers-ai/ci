const test = require('node:test');
const assert = require('node:assert/strict');
const { hasBreakingChange, labelBlocked, labelThreadsOpen, labelArea, matchesLabel } = require('./label-pr.js');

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

function blockedFixture({ threads = [], reviewDecision = null, reviews = [], labels = [], events = [], state = 'OPEN', createLabelError = null, existingLabel = {}, updateLabelError = null, ownerApproved = false, approvedTier = 'review:human' }) {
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
          reviewThreads: { nodes: threads.map(([isResolved, isOutdated]) => ({ isResolved, isOutdated })) },
          labels: { nodes: labels.map((name) => ({ name })) },
        },
      },
    }),
    rest: {
      issues,
      pulls: { get: async ({ pull_number }) => ({ data: { head: { sha: `head${pull_number}` }, labels: labels.map((name) => ({ name })) } }) },
      repos: { getCombinedStatusForRef: async () => ({ data: { statuses: ownerApproved ? [{ context: 'codeowner-review', state: 'success', description: `Review tier ${approvedTier} met` }] : [] } }), createCommitStatus: async ({ sha, context: name, state }) => statuses.push([name, sha, state]) },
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

test('an unresolved, current review thread labels the PR blocked, and resolved or outdated ones do not', async () => {
  const threadsLabelled = [['createLabel', 'blocked:threads'], ['addLabels', ['blocked:threads']]];
  for (const [threads, expected] of [[[[true, false], [false, false]], threadsLabelled], [[[true, false], [false, true]], []]]) {
    const f = blockedFixture({ threads });
    await labelBlocked({ github: f.github, context: f.context, core: f.core });
    assert.deepEqual(f.calls, expected, JSON.stringify(threads));
  }
});

test('an unresolved thread no longer labels a PR the owner approved at the review:human tier', async () => {
  const f = blockedFixture({ threads: [[false, false]], ownerApproved: true });
  await labelBlocked(f);
  assert.deepEqual(f.calls, []);
});

test('an unresolved thread no longer labels a PR a maintainer approved at the review:maintainers tier', async () => {
  const f = blockedFixture({ threads: [[false, false]], ownerApproved: true, approvedTier: 'review:maintainers' });
  await labelBlocked(f);
  assert.deepEqual(f.calls, []);
});

test('an unresolved thread still labels a PR that met only the review:agent tier', async () => {
  const f = blockedFixture({ threads: [[false, false]], ownerApproved: true, approvedTier: 'review:agent' });
  await labelBlocked({ github: f.github, context: f.context, core: f.core });
  assert.deepEqual(f.calls.at(-1), ['addLabels', ['blocked:threads']]);
});

test('the threads label that automation added is removed once no thread is unresolved', async () => {
  const f = blockedFixture({ labels: ['blocked:threads'], events: [['blocked:threads', 'github-actions[bot]']], threads: [[true, false]] });
  await labelBlocked(f);
  assert.deepEqual(f.calls, [['removeLabel', 'blocked:threads']]);
});

test('an open PR gets its unblocked status from its live labels', async () => {
  const { github, context, core, statuses } = blockedFixture({ labels: ['blocked'] });
  await labelBlocked({ github, context, core });
  assert.deepEqual(statuses, [['unblocked', 'head7', 'pending']]);
});

test('labelBlocked leaves the unblocked status to the caller with syncStatus off', async () => {
  const { github, context, core, statuses } = blockedFixture({ labels: ['blocked'] });
  await labelBlocked({ github, context, core, syncStatus: false });
  assert.deepEqual(statuses, []);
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

test('scheduled sweep repairs the threads label and warns when one PR fails', async () => {
  const calls = [];
  const warnings = [];
  const node = (number, threads, labels) => ({
    number,
    labels: { nodes: labels.map((name) => ({ name })) },
    reviewThreads: { nodes: threads.map(([isResolved, isOutdated]) => ({ isResolved, isOutdated })) },
  });
  const nodes = [node(1, [[false, false]], []), node(2, [[true, false]], ['blocked:threads']), node(3, [[false, false]], [])];
  const github = {
    graphql: async (query) => ({ repository: query.includes('pullRequests(') ? { pullRequests: { nodes, pageInfo: { hasNextPage: false } } } : { pullRequest: null } }),
    paginate: async () => [{ event: 'labeled', label: { name: 'blocked:threads' }, actor: { login: 'github-actions[bot]' } }],
    rest: {
      issues: {
        createLabel: async () => {},
        getLabel: async ({ name }) => ({ data: { name, color: 'd73a4a', description: 'A review thread is unresolved' } }),
        updateLabel: async () => {},
        addLabels: async ({ issue_number, labels }) => {
          calls.push(['add', issue_number, labels]);
        },
        listEvents: 'events',
      },
      pulls: { get: async ({ pull_number }) => {
        if (pull_number === 3) throw new Error('boom');
        return { data: { labels: [], head: { sha: 'abc' } } };
      } },
      repos: { getCombinedStatusForRef: async () => ({ data: { statuses: [] } }), createCommitStatus: async () => {} },
    },
  };
  const removeClient = {
    graphql: async (query, args) => {
      if (query.startsWith('mutation')) calls.push(['dequeue', args.id]);
      return { repository: { pullRequest: { id: `PR_${args.number}`, isInMergeQueue: args.number === 1, labels: { nodes: [] } } } };
    },
    rest: { issues: { removeLabel: async ({ issue_number, name }) => calls.push(['remove', issue_number, name]) } },
  };
  await labelThreadsOpen({ github, removeClient, context: { repo: { owner: 'o', repo: 'r' } }, core: { warning: (m) => warnings.push(m), info() {} } });
  assert.deepEqual(calls, [['add', 1, ['blocked:threads']], ['dequeue', 'PR_1'], ['remove', 2, 'blocked:threads'], ['add', 3, ['blocked:threads']]]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /#3/);
});

test('labelledByBot counts a label the fayers-ai-bot App added as automation, as one GitHub Actions added', async () => {
  const { labelledByBot } = require('./label-pr.js');
  const github = (login) => ({ rest: { issues: { listEvents: 'listEvents' } }, paginate: async () => [{ event: 'labeled', label: { name: 'ci' }, actor: { login } }] });
  const target = { owner: 'o', repo: 'r', issue_number: 1 };
  for (const [login, expected] of [['github-actions[bot]', true], ['fayers-ai-bot[bot]', true], ['alexfayers', false], ['fayers-ai-ci[bot]', false]]) assert.equal(await labelledByBot(github(login), target, 'ci'), expected, login);
});
