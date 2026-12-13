const test = require('node:test');
const assert = require('node:assert/strict');
const { cancelFailedRuns } = require('./cancel-runs.js');

const RUNS = [
  { id: 1, event: 'pull_request', path: '.github/workflows/ci.yml', head_branch: 'feat/x' },
  { id: 2, event: 'pull_request', path: '.github/workflows/pr-event.yml', head_branch: 'feat/x' },
  { id: 3, event: 'merge_group', path: '.github/workflows/ci.yml', head_branch: 'gh-readonly-queue/main/pr-7' },
  { id: 4, event: 'pull_request', path: '.github/workflows/lint.yml@refs/heads/feat/x', head_branch: 'feat/x' },
  { id: 5, event: 'push', path: '.github/workflows/ci.yml', head_branch: 'feat/x' },
];

async function run({ checkRun = {}, prs = [{ number: 7 }], head = 'sha1', state = 'open', required = ['test'], cancelError } = {}) {
  const cancelled = [];
  const statuses = [];
  const github = {
    paginate: async (fn, args) => (fn === 'rules' ? [{ type: 'required_status_checks', parameters: { required_status_checks: required.map((context) => ({ context })) } }] : fn(args)),
    rest: {
      repos: { getBranchRules: 'rules' },
      pulls: { get: async () => ({ data: { state, head: { sha: head }, base: { ref: 'main' } } }) },
      actions: {
        listWorkflowRunsForRepo: async ({ status, head_sha }) => {
          statuses.push([status, head_sha]);
          return { data: { workflow_runs: status === 'queued' ? [] : RUNS } };
        },
        cancelWorkflowRun: async ({ run_id }) => {
          if (cancelError) throw cancelError;
          cancelled.push(run_id);
        },
      },
    },
  };
  const context = { repo: { owner: 'o', repo: 'r' }, payload: { check_run: { name: 'test', head_sha: 'sha1', pull_requests: prs, ...checkRun } } };
  await cancelFailedRuns({ github, context, core: { info() {} } });
  return { cancelled, statuses };
}

test('cancels only the in-progress and queued pull_request runs of the PR head, outside the PR event relay', async () => {
  const { cancelled, statuses } = await run();
  assert.deepEqual(cancelled, [1, 4]);
  assert.deepEqual(statuses, [['in_progress', 'sha1'], ['queued', 'sha1']]);
});

test('cancels nothing for a check that is not required, a merge queue or fork commit, a moved head or a closed PR', async () => {
  for (const options of [{ checkRun: { name: 'lint' } }, { prs: [] }, { head: 'sha2' }, { state: 'closed' }, { required: [] }]) {
    assert.deepEqual((await run(options)).cancelled, [], JSON.stringify(options));
  }
});

test('ignores a run that already ended and rethrows other errors', async () => {
  assert.deepEqual((await run({ cancelError: Object.assign(new Error('done'), { status: 409 }) })).cancelled, []);
  await assert.rejects(run({ cancelError: Object.assign(new Error('denied'), { status: 403 }) }), /denied/);
});
