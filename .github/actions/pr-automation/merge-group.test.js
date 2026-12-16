const test = require('node:test');
const assert = require('node:assert/strict');
const { passMergeGroup, dequeueBlocked } = require('./merge-group.js');
const { syncLabel, CHANGES_REQUESTED_LABEL } = require('./label-pr.js');

const REQUIRED = ['test', 'ci / pr-template-check', 'check-dependencies / check-dependencies', 'codeowner-review', 'up-to-date', 'unblocked'];

async function run(headRef, { reads, labels = [], headStatuses = [], headRuns = [], getPr, removeClient, delay = async () => {} } = {}) {
  const statuses = [];
  const github = {
    paginate: async (endpoint, options) => {
      reads?.push(endpoint);
      if (endpoint === 'statuses') return options.ref === 'head' ? headStatuses : [];
      if (endpoint === 'rules') return [{ type: 'required_status_checks', parameters: { required_status_checks: REQUIRED.map((context) => ({ context })) } }];
      return options.ref === 'head' ? headRuns : [];
    },
    rest: {
      pulls: { get: getPr ?? (async () => ({ data: { base: { ref: 'release/1.x' }, head: { sha: 'head' }, labels: labels.map((name) => ({ name })) } })) },
      checks: { listForRef: 'runs' },
      repos: {
        getBranchRules: 'rules',
        listCommitStatusesForRef: 'statuses',
        createCommitStatus: async ({ sha, context, state }) => statuses.push([sha, context, state]),
      },
    },
  };
  const context = { repo: { owner: 'o', repo: 'r' }, payload: { merge_group: { head_ref: headRef, head_sha: 'group' } } };
  await passMergeGroup({ github, removeClient: removeClient ?? queueClient(false, [], { labels }), context, core: { info: () => {} }, delay });
  return Object.fromEntries(statuses.map(([sha, name, state]) => [`${sha} ${name}`, state]));
}

const QUEUE_REF = 'refs/heads/gh-readonly-queue/release/1.x/pr-7-abc123';

test('a merge group copies the PR head state of each required PR-only check', async () => {
  const passing = {
    headStatuses: [{ context: 'codeowner-review', state: 'success' }],
    headRuns: [{ id: 1, name: 'ci / pr-template-check', status: 'completed', conclusion: 'success' }, { id: 2, name: 'check-dependencies / check-dependencies', status: 'completed', conclusion: 'success' }],
  };
  const copied = { 'group ci / pr-template-check': 'success', 'group check-dependencies / check-dependencies': 'success', 'group codeowner-review': 'success', 'group up-to-date': 'success' };
  assert.deepEqual(await run(QUEUE_REF, passing), { ...copied, 'group unblocked': 'success' });
  assert.deepEqual(await run(QUEUE_REF, { ...passing, labels: ['blocked:checks'] }), { ...copied, 'group unblocked': 'failure' });
  assert.deepEqual(await run(QUEUE_REF, {
    headStatuses: [{ context: 'codeowner-review', state: 'pending' }],
    headRuns: [{ id: 1, name: 'ci / pr-template-check', status: 'completed', conclusion: 'success' }, { id: 3, name: 'ci / pr-template-check', status: 'completed', conclusion: 'failure' }],
  }), { 'group ci / pr-template-check': 'failure', 'group check-dependencies / check-dependencies': 'failure', 'group codeowner-review': 'pending', 'group up-to-date': 'success', 'group unblocked': 'success' });
});

test('a merge group whose PR has a blocked label removes it from the merge queue with the automation client', async () => {
  for (const [labels, expected] of [[['blocked:checks'], [['read', 7], ['dequeuePullRequest', 'PR_1']]], [['area'], [['read', 7]]]]) {
    const calls = [];
    await run(QUEUE_REF, { labels, removeClient: queueClient(true, calls, { labels }) });
    assert.deepEqual(calls, expected);
  }
});

test('a merge group whose PR cannot be read gets no passing status', async () => {
  for (const ref of ['refs/heads/feature', 'refs/heads/gh-readonly-queue/main/pr-7-abc123/x', 'refs/heads/x/gh-readonly-queue/main/pr-7-abc123']) {
    assert.deepEqual(await run(ref), { 'group unblocked': 'failure' });
  }
  await assert.rejects(run(QUEUE_REF, { getPr: async () => { throw new Error('boom'); } }), /boom/);
});

function queueClient(isInMergeQueue, calls, { labels = [], autoMergeRequest = null, mergeQueueEntry = null } = {}) {
  return { graphql: async (query, variables) => {
    const call = ['dequeuePullRequest', 'disablePullRequestAutoMerge'].find((name) => query.includes(name));
    calls.push(call ? [call, ...Object.values(variables)] : ['read', variables.number]);
    return { repository: { pullRequest: { id: 'PR_1', isInMergeQueue, autoMergeRequest, mergeQueueEntry, labels: { nodes: labels.map((name) => ({ name })) } } } };
  } };
}

test('any PR event removes a PR with a live blocked label from the merge queue, and only a labeled event adding one turns off pending auto-merge', async () => {
  const autoMerge = { enabledAt: '2026-12-07T00:00:00Z' };
  const userLabel = { action: 'labeled', label: { name: 'blocked:wait' } };
  for (const [labels, isInMergeQueue, autoMergeRequest, call, event = { action: 'synchronize' }] of [
    [['blocked:checks'], true, autoMerge, 'dequeuePullRequest'],
    [['area', 'blocked:wait'], false, autoMerge, 'disablePullRequestAutoMerge', userLabel],
    [['area', 'blocked:wait'], false, autoMerge, undefined, { action: 'labeled', label: { name: 'area' } }],
    [['blocked:checks'], false, autoMerge, undefined],
    [['blocked:checks'], false, null, undefined],
    [['area'], true, autoMerge, undefined],
  ]) {
    const calls = [];
    const context = { repo: { owner: 'o', repo: 'r' }, payload: { ...event, pull_request: { number: 1 } } };
    await dequeueBlocked({ github: queueClient(isInMergeQueue, calls, { labels, autoMergeRequest }), context, core: { info: () => {} } });
    assert.deepEqual(calls.slice(1), call ? [[call, 'PR_1']] : [], JSON.stringify(labels));
  }
});

test('adding or removing a review tier label takes a queued PR out of the merge queue, so it queues again under the current tier', async () => {
  const removed = [['dequeuePullRequest', 'PR_1']];
  for (const [action, name, isInMergeQueue, expected, labels = ['review:agent']] of [
    ['labeled', 'review:maintainers', true, removed],
    ['labeled', 'review:maintainers', true, removed, ['review:maintainers', 'blocked:wait']],
    ['unlabeled', 'review:agent', true, removed],
    ['labeled', 'review:human', false, []],
    ['labeled', 'review:unknown', true, []],
  ]) {
    const calls = [];
    const context = { repo: { owner: 'o', repo: 'r' }, payload: { action, label: { name }, pull_request: { number: 1 } } };
    await dequeueBlocked({ github: queueClient(isInMergeQueue, calls, { labels }), context, core: { info: () => {} } });
    assert.deepEqual(calls.slice(1), expected, `${action} ${name}`);
  }
});

test('an event on a plain issue reads no PR, and a comment on a PR still does', async () => {
  for (const [issue, expected] of [[{ number: 1 }, []], [{ number: 1, pull_request: {} }, [['read', 1]]]]) {
    const calls = [];
    const context = { repo: { owner: 'o', repo: 'r' }, payload: { action: 'opened', issue } };
    await dequeueBlocked({ github: queueClient(true, calls), context, core: { info: () => {} } });
    assert.deepEqual(calls, expected);
  }
});

test('a review tier label event from before the PR entered the merge queue leaves it queued, and a later one still removes it', async () => {
  const mergeQueueEntry = { enqueuedAt: '2026-12-07T18:57:54Z' };
  for (const [eventAt, expected] of [
    ['2026-12-07T18:53:53Z', []],
    ['2026-12-07T18:58:00Z', [['dequeuePullRequest', 'PR_1']]],
  ]) {
    const calls = [];
    const context = { repo: { owner: 'o', repo: 'r' }, payload: { action: 'labeled', label: { name: 'review:agent' }, event_at: eventAt, pull_request: { number: 1 } } };
    await dequeueBlocked({ github: queueClient(true, calls, { labels: ['review:agent'], mergeQueueEntry }), context, core: { info: () => {} } });
    assert.deepEqual(calls.slice(1), expected, eventAt);
  }
});

test('a blocked label that automation adds removes the queued PR with the automation client, and leaves pending auto-merge on', async () => {
  const pending = [];
  await syncLabel({ github: { rest: { issues: { createLabel: async () => {}, addLabels: async () => {} } } }, removeClient: queueClient(false, pending, { autoMergeRequest: { enabledAt: 'x' } }), core: { info: () => {}, warning: () => {} }, target: { owner: 'o', repo: 'r', issue_number: 1 }, names: [], label: CHANGES_REQUESTED_LABEL, active: true });
  assert.deepEqual(pending, [['read', 1]]);
  const calls = [];
  const github = { rest: { issues: { createLabel: async () => {}, addLabels: async () => calls.push(['label']) } } };
  await syncLabel({ github, removeClient: queueClient(true, calls), core: { info: () => {}, warning: () => {} }, target: { owner: 'o', repo: 'r', issue_number: 1 }, names: [], label: CHANGES_REQUESTED_LABEL, active: true });
  assert.deepEqual(calls, [['label'], ['read', 1], ['dequeuePullRequest', 'PR_1']]);
});

test('a merge group re-reads a pending PR head state until it settles', async () => {
  const waits = [];
  const headStatuses = [{ id: 1, context: 'codeowner-review', state: 'pending' }];
  const delay = async (ms) => {
    waits.push(ms);
    if (waits.length === 2) headStatuses.push({ id: 2, context: 'codeowner-review', state: 'success' });
  };
  const states = await run(QUEUE_REF, { headStatuses, delay });
  assert.equal(states['group codeowner-review'], 'success');
  assert.equal(waits.length, 2);
});

test('a merge group copies a PR head state that stays pending after the re-reads', async () => {
  const waits = [];
  const states = await run(QUEUE_REF, { headStatuses: [{ id: 1, context: 'codeowner-review', state: 'pending' }], delay: async (ms) => waits.push(ms) });
  assert.equal(states['group codeowner-review'], 'pending');
  assert.equal(waits.length, 14);
  assert.ok(waits.reduce((a, b) => a + b) >= 10 * 60 * 1000);
});

test('a merge group copies a PR head state that passes after several minutes', async () => {
  const waits = [];
  const headStatuses = [{ id: 1, context: 'codeowner-review', state: 'pending' }];
  const delay = async (ms) => {
    waits.push(ms);
    if (waits.reduce((a, b) => a + b) >= 5 * 60 * 1000) headStatuses.push({ id: 2, context: 'codeowner-review', state: 'success' });
  };
  const states = await run(QUEUE_REF, { headStatuses, delay });
  assert.equal(states['group codeowner-review'], 'success');
});

test('a merge group waits and retries a rate-limited PR read, and not another 403', async () => {
  const waits = [];
  const limited = Object.assign(new Error('API rate limit exceeded'), { status: 403, response: { headers: { 'retry-after': '7' } } });
  let calls = 0;
  const getPr = async () => {
    if (calls++ === 0) throw limited;
    return { data: { base: { ref: 'release/1.x' }, head: { sha: 'head' }, labels: [] } };
  };
  await run(QUEUE_REF, { getPr, delay: async (ms) => waits.push(ms) });
  assert.deepEqual(waits, [7000]);
  const forbidden = Object.assign(new Error('Resource not accessible'), { status: 403 });
  await assert.rejects(run(QUEUE_REF, { getPr: async () => { throw forbidden; } }), /not accessible/);
});

test('a merge group waits until the hourly limit resets, up to the cap, and fails past it', async () => {
  const limitedUntil = (seconds) => Object.assign(new Error('API rate limit exceeded'), { status: 403, response: { headers: { 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + seconds) } } });
  const failOnce = (error) => {
    let calls = 0;
    return async () => {
      if (calls++ === 0) throw error;
      return { data: { base: { ref: 'release/1.x' }, head: { sha: 'head' }, labels: [] } };
    };
  };
  const waits = [];
  await run(QUEUE_REF, { getPr: failOnce(limitedUntil(1200)), delay: async (ms) => waits.push(ms) });
  assert.equal(waits.length, 1);
  assert.ok(waits[0] >= 1200000 && waits[0] <= 1202000);
  await assert.rejects(run(QUEUE_REF, { getPr: failOnce(limitedUntil(3000)), delay: async () => {} }), /rate limit/);
});

test('a merge group reads the PR head statuses, check runs and branch rules once per poll for all checks', async () => {
  const reads = [];
  const headStatuses = [{ id: 1, context: 'codeowner-review', state: 'success' }];
  await run(QUEUE_REF, { reads, headStatuses, headRuns: [{ id: 1, name: 'ci / pr-template-check', status: 'completed', conclusion: 'success' }] });
  assert.deepEqual(reads, ['rules', 'statuses', 'runs']);
  const pending = [];
  await run(QUEUE_REF, { reads: pending, headStatuses: [{ id: 1, context: 'codeowner-review', state: 'pending' }] });
  assert.equal(pending.filter((endpoint) => endpoint === 'statuses').length, 15);
  assert.equal(pending.filter((endpoint) => endpoint === 'rules').length, 1);
});
