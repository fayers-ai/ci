const test = require('node:test');
const assert = require('node:assert/strict');
const { testedTree, treeOf } = require('./tested-tree.js');

const trees = { group: 'tree1', head: 'tree1', other: 'tree2' };

function fakeGithub(groupRuns, calls, attempts = {}) {
  return { rest: {
    repos: { getCommit: async ({ ref }) => ({ data: { commit: { tree: { sha: trees[ref] } } } }) },
    pulls: { get: async ({ pull_number }) => ({ data: { head: { sha: pull_number === 7 ? 'head' : 'other' } } }) },
    actions: {
      getWorkflowRunAttempt: async ({ run_id, attempt_number }) => ({ data: { conclusion: attempts[`${run_id}/${attempt_number}`] } }),
      listWorkflowRuns: async (args) => {
        calls.push(args);
        return { data: { total_count: groupRuns.length, workflow_runs: groupRuns } };
      },
    },
  } };
}

async function run({ eventName, payload, groupRuns = [], attempts }) {
  const calls = [];
  const github = fakeGithub(groupRuns, calls, attempts);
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

test('a push counts a passed earlier attempt while a later attempt runs', async () => {
  const groupRuns = [{ id: 1, conclusion: null, run_attempt: 3 }];
  assert.equal((await run({ eventName: 'push', payload: { after: 'pushed' }, groupRuns, attempts: { '1/1': 'failure', '1/2': 'success' } })).same, true);
});

test('a push whose attempts all failed was not tested', async () => {
  const groupRuns = [{ id: 1, conclusion: null, run_attempt: 3 }];
  assert.equal((await run({ eventName: 'push', payload: { after: 'pushed' }, groupRuns, attempts: { '1/1': 'failure', '1/2': 'failure' } })).same, false);
});

test('the tree output is the tree of the commit under test', async () => {
  assert.equal(await treeOf(fakeGithub([], []), { owner: 'o', repo: 'r' }, 'other'), 'tree2');
});
