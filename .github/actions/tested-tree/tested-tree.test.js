const test = require('node:test');
const assert = require('node:assert/strict');
const { testedTree, treeOf } = require('./tested-tree.js');

const trees = { group: 'tree1', head: 'tree1', other: 'tree2' };

function fakeGithub(groupRuns, calls) {
  return { rest: {
    repos: { getCommit: async ({ ref }) => ({ data: { commit: { tree: { sha: trees[ref] } } } }) },
    pulls: { get: async ({ pull_number }) => ({ data: { head: { sha: pull_number === 7 ? 'head' : 'other' } } }) },
    actions: {
      listWorkflowRuns: async (args) => {
        calls.push(args);
        return { data: { total_count: groupRuns.length, workflow_runs: groupRuns } };
      },
    },
  } };
}

async function run({ eventName, payload, groupRuns = [] }) {
  const calls = [];
  const github = fakeGithub(groupRuns, calls);
  const same = await testedTree({ github, repo: { owner: 'o', repo: 'r' }, eventName, payload, workflowRef: 'o/r/.github/workflows/ci.yml@refs/heads/main' });
  return { same, calls };
}

test('a merge group whose tree matches its PR head was tested', async () => {
  assert.equal((await run({ eventName: 'merge_group', payload: { merge_group: { head_ref: 'refs/heads/gh-readonly-queue/main/pr-7-abc123', head_sha: 'group' } } })).same, true);
});

test('a merge group whose tree differs from its PR head was not tested', async () => {
  assert.equal((await run({ eventName: 'merge_group', payload: { merge_group: { head_ref: 'refs/heads/gh-readonly-queue/main/pr-8-abc123', head_sha: 'group' } } })).same, false);
});

test('a push of a commit that passed this workflow in the merge queue was tested', async () => {
  const { same, calls } = await run({ eventName: 'push', payload: { after: 'pushed' }, groupRuns: [{ id: 1, conclusion: 'failure' }, { id: 2, conclusion: 'success' }] });
  assert.equal(same, true);
  assert.deepEqual(calls, [{ owner: 'o', repo: 'r', workflow_id: 'ci.yml', event: 'merge_group', head_sha: 'pushed', per_page: 100 }]);
});

test('a push of a commit whose merge queue runs all failed was not tested', async () => {
  assert.equal((await run({ eventName: 'push', payload: { after: 'pushed' }, groupRuns: [{ id: 1, conclusion: 'failure' }] })).same, false);
});

test('a push of a commit with no passing merge queue run was not tested', async () => {
  assert.equal((await run({ eventName: 'push', payload: { after: 'pushed' } })).same, false);
});

test('the tree output is the tree of the commit under test', async () => {
  assert.equal(await treeOf(fakeGithub([], []), { owner: 'o', repo: 'r' }, 'other'), 'tree2');
});

function limitedGithub(failures, headers = {}) {
  const github = fakeGithub([], []);
  const getCommit = github.rest.repos.getCommit;
  github.rest.repos.getCommit = async (args) => {
    const error = failures.shift();
    if (error) throw Object.assign(new Error(error.message), { status: error.status, response: { headers } });
    return getCommit(args);
  };
  return github;
}

const LIMIT = { status: 403, message: 'API rate limit exceeded for installation' };

test('a rate-limited read waits until the rate limit resets', async () => {
  const waits = [];
  const github = limitedGithub([LIMIT], { 'x-ratelimit-reset': String(Math.ceil(Date.now() / 1000) + 20) });
  assert.equal(await treeOf(github, { owner: 'o', repo: 'r' }, 'other', async (s) => waits.push(s)), 'tree2');
  assert.equal(waits.length, 1);
  assert.ok(waits[0] > 15 && waits[0] <= 22, String(waits[0]));
});

test('a rate-limited read with no reset header is retried after 10, 30 and 60 seconds, then fails', async () => {
  const waits = [];
  const github = limitedGithub([LIMIT, LIMIT, LIMIT, LIMIT]);
  await assert.rejects(treeOf(github, { owner: 'o', repo: 'r' }, 'other', async (s) => waits.push(s)), /rate limit/);
  assert.deepEqual(waits, [10, 30, 60]);
});

test('a read that fails for another reason is not retried', async () => {
  const waits = [];
  const github = limitedGithub([{ status: 403, message: 'Resource not accessible by integration' }]);
  await assert.rejects(treeOf(github, { owner: 'o', repo: 'r' }, 'other', async (s) => waits.push(s)), /not accessible/);
  assert.deepEqual(waits, []);
});
