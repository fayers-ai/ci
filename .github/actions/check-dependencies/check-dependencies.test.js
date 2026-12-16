const test = require('node:test');
const assert = require('node:assert/strict');
const { check } = require('./check-dependencies.js');

function fixture({ body, labels = [], states = {}, labelledBy = 'github-actions[bot]' }) {
  const calls = [];
  const github = {
    dependencies: [],
    graphql: async () => ({ repository: { pullRequest: { reviewDecision: github.reviewDecision, mergeable: github.mergeable ?? 'MERGEABLE' } } }),
    paginate: async (fn) => (fn === github.rest.repos.getBranchRules ? [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'ci' }] } }] : fn === github.rest.checks.listForRef ? [{ name: 'ci', conclusion: github.ciConclusion ?? 'success' }] : fn === github.rest.issues.listEvents ? labels.map((name) => ({ event: 'labeled', label: { name }, actor: { login: labelledBy } })) : []),
    rest: {
      pulls: { list() {}, get: async ({ pull_number }) => ({ data: [context.payload.pull_request, ...await github.paginate(github.rest.pulls.list, { state: 'open' })].find((pr) => pr?.number === pull_number) }) },
      checks: { listForRef() {} },
      repos: { getBranchRules() {}, getCombinedStatusForRef: async () => ({ data: { statuses: [] } }), createCommitStatus: async ({ context: name, state, description }) => (name === 'unblocked' ? calls.push(['status', state]) : github.dependencies.push([state, description])) },
      issues: {
        listEvents() {},
        get: async ({ owner, repo, issue_number }) => ({ data: { state: states[`${owner}/${repo}#${issue_number}`] ?? 'closed' } }),
        createLabel: async () => calls.push('createLabel'),
        addLabels: async ({ labels }) => calls.push(['addLabels', labels]),
      },
    },
  };
  const removeClient = { graphql: async () => ({ repository: { pullRequest: { id: 'PR', isInMergeQueue: false } } }), rest: { issues: { removeLabel: async ({ name }) => calls.push(['removeLabel', name]) } } };
  const context = { repo: { owner: 'o', repo: 'r' }, payload: { pull_request: { number: 7, head: { sha: 'abc' }, base: { ref: 'main' }, body, labels: labels.map((name) => ({ name })) } } };
  const core = { info() {}, warning() {} };
  return { github, context, core, calls, getOctokit: () => removeClient, token: 'actions-token', removeClient };
}

test('open dependencies in every link style add the dependencies label and never fail', async () => {
  const body = 'Depends on #1\nBlocked by a/b#2\ndepends on https://github.com/c/d/pull/3';
  const states = { 'o/r#1': 'open', 'a/b#2': 'open', 'c/d#3': 'open' };
  const { github, context, core, calls } = fixture({ body, states });
  github.rest.repos.createCommitStatus = async ({ sha, context: name, state, description }) => calls.push([name, sha, state, description]);
  await check({ github, context, core });
  assert.deepEqual(calls, ['createLabel', ['addLabels', ['blocked:dependencies']], ['unblocked', 'abc', 'pending', 'Blocked by labels: blocked:dependencies']]);
});

test('cleared dependencies remove the blocked label unless changes are requested', async () => {
  const { github, context, core, calls, getOctokit, token } = fixture({ body: 'Depends on #1', labels: ['blocked'] });
  github.reviewDecision = 'CHANGES_REQUESTED';
  await check({ github, context, core, getOctokit, token });
  github.reviewDecision = null;
  await check({ github, context, core, getOctokit, token });
  assert.deepEqual(calls, [['status', 'pending'], ['removeLabel', 'blocked'], ['status', 'success']]);
});

for (const [name, state, removed] of [
  ['a merge conflict', { mergeable: 'CONFLICTING' }, false],
  ['an unknown merge state', { mergeable: 'UNKNOWN' }, false],
  ['a failed required check', { ciConclusion: 'failure' }, false],
  ['a mergeable PR with passing checks', {}, true],
]) {
  test(`cleared dependencies ${removed ? 'remove' : 'keep'} the blocked label for ${name}`, async () => {
    const { github, context, core, calls, getOctokit, token } = fixture({ body: 'Depends on #1', labels: ['blocked'] });
    Object.assign(github, state);
    await check({ github, context, core, getOctokit, token, delay: async () => {} });
    assert.deepEqual(calls, removed ? [['removeLabel', 'blocked'], ['status', 'success']] : [['status', 'pending']]);
  });
}

test('a dependency added after the event still blocks', async () => {
  const { github, context, core, calls } = fixture({ body: 'No links' });
  github.rest.pulls.get = async () => ({ data: { ...context.payload.pull_request, body: 'Depends on #1' } });
  github.rest.issues.get = async () => ({ data: { state: 'open' } });
  await check({ github, context, core });
  assert.deepEqual(calls, ['createLabel', ['addLabels', ['blocked:dependencies']], ['status', 'pending']]);
});

test('cleared dependencies remove only a dependencies label automation added, even while changes are requested', async () => {
  for (const [labelledBy, expected] of [['github-actions[bot]', [['removeLabel', 'blocked:dependencies'], ['status', 'success']]], ['someone', [['status', 'pending']]]]) {
    const { github, context, core, calls, getOctokit, token } = fixture({ body: 'Depends on #1', labels: ['blocked:dependencies'], labelledBy });
    github.reviewDecision = 'CHANGES_REQUESTED';
    await check({ github, context, core, getOctokit, token });
    assert.deepEqual(calls, expected, labelledBy);
  }
});

test('cleared dependencies keep a blocked label a person added', async () => {
  const { github, context, core, calls, getOctokit, token } = fixture({ body: 'Depends on #1', labels: ['blocked'], labelledBy: 'someone' });
  await check({ github, context, core, getOctokit, token });
  assert.deepEqual(calls, [['status', 'pending']]);
});

test('removing a blocked label that is already gone does not fail', async () => {
  const { github, context, core, calls, getOctokit, token, removeClient } = fixture({ body: 'Depends on #1', labels: ['blocked'] });
  removeClient.rest.issues.removeLabel = async () => { throw Object.assign(new Error('Label does not exist'), { status: 404 }); };
  await check({ github, context, core, getOctokit, token });
  assert.deepEqual(calls, [['status', 'success']]);
});

test('an API error sets unblocked to failure and still fails', async () => {
  const { github, context, core, calls } = fixture({ body: 'Depends on #1' });
  github.rest.issues.get = async () => { throw new Error('boom'); };
  await assert.rejects(check({ github, context, core }), /boom/);
  assert.deepEqual(calls, [['status', 'failure']]);
  assert.deepEqual(github.dependencies, []);
});

test('a manual run rechecks every open PR', async () => {
  const pull = (number, labels, body = 'Depends on #1') => ({ number, head: { sha: `sha${number}` }, base: { ref: 'main' }, body, labels: labels.map((name) => ({ name })) });
  const { github, context, core, calls, getOctokit, token } = fixture({ body: '', states: { 'o/r#9': 'open' } });
  delete context.payload.pull_request;
  const pulls = [pull(1, ['blocked']), pull(2, []), pull(3, []), pull(4, ['blocked:dependencies'], 'No links'), pull(5, ['blocked:conflicts'], 'Depends on #9')];
  const paginate = github.paginate;
  github.paginate = async (fn, params) => (fn === github.rest.pulls.list && params.state === 'open' ? pulls : fn === github.rest.issues.listEvents ? [{ event: 'labeled', label: { name: 'blocked' }, actor: { login: 'github-actions[bot]' } }] : paginate(fn, params));
  github.rest.repos.createCommitStatus = async ({ sha, context: name, state }) => name === 'unblocked' && calls.push(['status', sha, state]);
  await check({ github, context, core, getOctokit, token });
  assert.deepEqual(calls, [['removeLabel', 'blocked'], ['status', 'sha1', 'success'], ['status', 'sha2', 'success'], ['status', 'sha3', 'success'], ['status', 'sha4', 'pending'], 'createLabel', ['addLabels', ['blocked:dependencies']], ['status', 'sha5', 'pending']]);
});

for (const action of ['closed', 'reopened']) test(`a ${action} PR rechecks the open same-repo PRs that depend on it`, async () => {
  const pull = (number, body) => ({ number, head: { sha: `sha${number}` }, body, labels: [] });
  const { github, context, core, calls } = fixture({ body: 'Merged work' });
  context.payload.action = action;
  context.payload.pull_request.number = 5;
  github.paginate = async () => [pull(6, 'Depends on #5'), pull(7, 'Depends on a/b#5'), pull(8, 'Depends on o/r#4')];
  github.rest.repos.createCommitStatus = async ({ sha, context: name, state }) => name === 'unblocked' && calls.push(['status', sha, state]);
  await check({ github, context, core });
  assert.deepEqual(calls, [['status', 'abc', 'success'], ['status', 'sha6', 'success']]);
});

function searchClient(calls, resultsByQuery) {
  return {
    paginate: async (_, { q }) => {
      calls.push(['search', q]);
      return resultsByQuery[q] ?? [];
    },
    rest: {
      search: { issuesAndPullRequests() {} },
      repos: { createDispatchEvent: async ({ repo, event_type }) => calls.push(['dispatch', repo, event_type]) },
    },
  };
}

function closedFixture() {
  const fixtureArgs = fixture({ body: 'Merged work' });
  fixtureArgs.context.payload.action = 'closed';
  fixtureArgs.context.payload.pull_request.number = 5;
  fixtureArgs.github.paginate = async () => [];
  fixtureArgs.github.rest.repos.createCommitStatus = async () => {};
  return fixtureArgs;
}

const item = (slug, body) => ({ repository_url: `https://api.github.com/repos/${slug}`, body });

for (const action of ['closed', 'reopened']) test(`a ${action} PR dispatches a recheck to other repos whose open PRs depend on it by shorthand or URL`, async () => {
  const { github, context, core, calls } = closedFixture();
  context.payload.action = action;
  const client = searchClient(calls, {
    '"o/r#5" is:pr is:open user:o in:body': [item('o/x', 'Depends on o/r#5'), item('o/y', 'Depends on #5'), item('o/r', 'Depends on o/r#5')],
    '"https://github.com/o/r/pull/5" is:pr is:open user:o in:body': [item('o/z', 'blocked by https://github.com/o/r/pull/5')],
  });
  await check({ github, context, core, getOctokit: () => client, token: 't' });
  assert.deepEqual(calls.filter(([type]) => type === 'dispatch'), [['dispatch', 'x', 'dependencies-recheck'], ['dispatch', 'z', 'dependencies-recheck']]);
});

test('a refused dispatch only warns', async () => {
  const { github, context, core } = closedFixture();
  const warnings = [];
  core.warning = (message) => warnings.push(message);
  const client = searchClient([], { '"o/r#5" is:pr is:open user:o in:body': [item('o/x', 'Depends on o/r#5')] });
  client.rest.repos.createDispatchEvent = async () => { throw new Error('Forbidden'); };
  await check({ github, context, core, getOctokit: () => client, token: 't' });
  assert.match(warnings[0], /o\/x.*Forbidden/);
});

test('closing an issue rechecks the open PRs that depend on it and dispatches to other repos', async () => {
  const pull = (number, body) => ({ number, head: { sha: `sha${number}` }, body, labels: [] });
  const { github, context, core, calls } = fixture({ body: '' });
  delete context.payload.pull_request;
  context.payload.action = 'closed';
  context.payload.issue = { number: 5 };
  github.paginate = async () => [pull(6, 'Depends on #5'), pull(7, 'Depends on a/b#5'), pull(8, 'Depends on o/r#4')];
  github.rest.repos.createCommitStatus = async ({ sha, context: name, state }) => name === 'unblocked' && calls.push(['status', sha, state]);
  const client = searchClient(calls, {
    '"o/r#5" is:pr is:open user:o in:body': [item('o/x', 'Depends on o/r#5')],
    '"https://github.com/o/r/issues/5" is:pr is:open user:o in:body': [item('o/z', 'blocked by https://github.com/o/r/issues/5')],
  });
  await check({ github, context, core, getOctokit: () => client, token: 't' });
  assert.deepEqual(calls.filter(([type]) => type !== 'search'), [['status', 'sha6', 'success'], ['dispatch', 'x', 'dependencies-recheck'], ['dispatch', 'z', 'dependencies-recheck']]);
});

test('closing an issue in a private repo rechecks its own PRs and dispatches only to private repos', async () => {
  const pull = (number, body) => ({ number, head: { sha: `sha${number}` }, body, labels: [] });
  const { github, context, core, calls } = fixture({ body: '' });
  delete context.payload.pull_request;
  context.payload.action = 'closed';
  context.payload.issue = { number: 5 };
  context.payload.repository = { private: true };
  github.paginate = async () => [pull(6, 'Depends on #5')];
  github.rest.repos.createCommitStatus = async ({ sha, context: name, state }) => name === 'unblocked' && calls.push(['status', sha, state]);
  const client = searchClient(calls, {
    '"o/r#5" is:pr is:open user:o in:body': [item('o/x', 'Depends on o/r#5'), item('o/p', 'Depends on o/r#5'), item('o/gone', 'Depends on o/r#5')],
  });
  client.rest.repos.get = async ({ repo }) => {
    if (repo === 'gone') throw Object.assign(new Error('Not Found'), { status: 404 });
    return { data: { private: repo === 'p' } };
  };
  await check({ github, context, core, getOctokit: () => client, token: 't' });
  assert.deepEqual(calls.filter(([type]) => type !== 'search'), [['status', 'sha6', 'success'], ['dispatch', 'p', 'dependencies-recheck']]);
});

test('a private repo still removes the blocked label with the token', async () => {
  const { github, context, core, calls, getOctokit, token } = fixture({ body: 'Depends on #1', labels: ['blocked'] });
  context.payload.repository = { private: true };
  await check({ github, context, core, getOctokit, token, delay: async () => {} });
  assert.deepEqual(calls, [['removeLabel', 'blocked'], ['status', 'success']]);
});

test('a PR review run rechecks only the PR matching its head sha, branch and repo', async () => {
  const pull = (number, head) => ({ number, head, body: 'Depends on #1', labels: [] });
  const mine = { sha: 'abc', ref: 'fix', repo: { full_name: 'fork/r' } };
  const { github, context, core, calls } = fixture({ body: '' });
  context.payload = { workflow_run: { head_sha: 'abc', head_branch: 'fix', head_repository: { full_name: 'fork/r' } } };
  github.paginate = async () => [pull(1, { ...mine, sha: 'other' }), pull(2, mine), pull(3, { ...mine, repo: { full_name: 'other/r' } })];
  github.rest.repos.createCommitStatus = async ({ sha, context: name, state }) => name === 'unblocked' && calls.push(['status', sha, state]);
  await check({ github, context, core });
  assert.deepEqual(calls, [['status', 'abc', 'success']]);

  calls.length = 0;
  github.paginate = async () => [pull(1, { ...mine, sha: 'other' })];
  await check({ github, context, core });
  assert.deepEqual(calls, []);
});

test('a release-please PR sets unblocked from its labels and skips links, label changes and dependents', async () => {
  const { github, context, core, calls, getOctokit, token } = fixture({ body: 'Depends on #1', labels: ['blocked:dependencies'], states: { 'o/r#1': 'open' } });
  Object.assign(context.payload, { action: 'synchronize' });
  context.payload.pull_request.head.ref = 'release-please--branches--main';
  const client = { ...getOctokit(), paginate: async () => calls.push('search') };
  await check({ github, context, core, getOctokit: () => client, token });
  assert.deepEqual(calls, [['status', 'pending']]);
  assert.deepEqual(github.dependencies, []);
});

test('a closed release-please PR still rechecks the PRs that depend on it', async () => {
  const { github, context, core, calls } = fixture({ body: 'Release' });
  Object.assign(context.payload, { action: 'closed' });
  Object.assign(context.payload.pull_request, { number: 5, head: { sha: 'abc', ref: 'release-please--branches--main' } });
  github.paginate = async () => [{ number: 6, head: { sha: 'sha6' }, body: 'Depends on #5', labels: [] }];
  github.rest.repos.createCommitStatus = async ({ sha, context: name, state }) => name === 'unblocked' && calls.push(['status', sha, state]);
  await check({ github, context, core });
  assert.deepEqual(calls, [['status', 'abc', 'success'], ['status', 'sha6', 'success']]);
});

test('a sweep reads each open PR from the list and never fetches it again', async () => {
  const { github, context, core } = fixture({ body: '' });
  delete context.payload.pull_request;
  const pull = (number) => ({ number, head: { sha: `sha${number}` }, base: { ref: 'main' }, body: 'No links', labels: [] });
  github.paginate = async () => [pull(1), pull(2)];
  github.rest.pulls.get = async () => assert.fail('the list already holds the PR');
  github.rest.repos.createCommitStatus = async () => {};
  await check({ github, context, core });
});
