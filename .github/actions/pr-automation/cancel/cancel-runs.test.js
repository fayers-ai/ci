const test = require('node:test');
const assert = require('node:assert/strict');
const { cancelFailedRuns, failFastMergeGroup } = require('./cancel-runs.js');

const RUNS = [
  { id: 1, event: 'pull_request', path: '.github/workflows/ci.yml', head_branch: 'feat/x' },
  { id: 2, event: 'pull_request', path: '.github/workflows/pr-event.yml', head_branch: 'feat/x' },
  { id: 3, event: 'merge_group', path: '.github/workflows/ci.yml', head_branch: 'gh-readonly-queue/main/pr-7' },
  { id: 4, event: 'pull_request', path: '.github/workflows/lint.yml@refs/heads/feat/x', head_branch: 'feat/x' },
  { id: 5, event: 'push', path: '.github/workflows/ci.yml', head_branch: 'feat/x' },
];

async function run({ checkRun = {}, prs = [{ number: 7 }], head = 'sha1', state = 'open', required = ['test'], cancelError, runs = RUNS } = {}) {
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
          return { data: { workflow_runs: status === 'queued' ? [] : runs } };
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

test('cancels nothing for a check that is not required, a moved head or a closed PR', async () => {
  for (const options of [{ checkRun: { name: 'lint' } }, { head: 'sha2' }, { state: 'closed' }, { required: [] }]) {
    assert.deepEqual((await run(options)).cancelled, [], JSON.stringify(options));
  }
});

const GROUP = { prs: [], checkRun: { check_suite: { head_branch: 'gh-readonly-queue/main/pr-7-abc123' } } };

test('cancels the in-progress and queued runs of a merge group commit, but not the project automation run or the relay', async () => {
  const { cancelled, statuses } = await run({ ...GROUP, runs: [...RUNS, { id: 6, event: 'merge_group', path: '.github/workflows/project-automation.yml', head_branch: 'gh-readonly-queue/main/pr-7-abc123' }] });
  assert.deepEqual(cancelled, [3]);
  assert.deepEqual(statuses, [['in_progress', 'sha1'], ['queued', 'sha1']]);
});

test('cancels nothing for a merge group when the check is not required or the check has no PR and no merge group branch', async () => {
  for (const options of [{ ...GROUP, required: [] }, { prs: [] }, { prs: [], checkRun: { check_suite: { head_branch: 'feat/x' } } }]) {
    assert.deepEqual((await run(options)).cancelled, [], JSON.stringify(options));
  }
});

test('ignores a run that already ended and rethrows other errors', async () => {
  assert.deepEqual((await run({ cancelError: Object.assign(new Error('done'), { status: 409 }) })).cancelled, []);
  await assert.rejects(run({ cancelError: Object.assign(new Error('denied'), { status: 403 }) }), /denied/);
});

function groupGithub({ checks, runs, required = ['test'], cancelled = [] }) {
  const reads = { checks: 0 };
  const github = {
    paginate: async (fn, args) => (fn === 'rules' ? [{ type: 'required_status_checks', parameters: { required_status_checks: required.map((context) => ({ context })) } }] : fn(args)),
    rest: {
      repos: { getBranchRules: 'rules' },
      checks: {
        listForRef: async () => {
          const data = checks[Math.min(reads.checks++, checks.length - 1)];
          return { data: { check_runs: data } };
        },
      },
      actions: {
        listWorkflowRunsForRepo: async ({ status }) => ({ data: { workflow_runs: runs.filter((candidate) => candidate.status === status) } }),
        cancelWorkflowRun: async ({ run_id }) => {
          cancelled.push(run_id);
        },
      },
    },
  };
  return { github, reads, cancelled };
}

const MERGE_GROUP = { repo: { owner: 'o', repo: 'r' }, payload: { merge_group: { head_sha: 'sha1', base_ref: 'refs/heads/main' } } };
const GROUP_RUNS = [
  { id: 1, status: 'in_progress', event: 'merge_group', path: '.github/workflows/ci.yml@refs/heads/main' },
  { id: 2, status: 'queued', event: 'merge_group', path: '.github/workflows/ci.yml@refs/heads/main' },
  { id: 3, status: 'in_progress', event: 'merge_group', path: '.github/workflows/project-automation.yml@refs/heads/main' },
  { id: 4, status: 'in_progress', event: 'merge_group', path: '.github/workflows/pr-event.yml@refs/heads/main' },
  { id: 5, status: 'in_progress', event: 'push', path: '.github/workflows/ci.yml@refs/heads/main' },
];

test('fail-fast waits for a required check to fail, then cancels the other merge group runs', async () => {
  const { github, reads, cancelled } = groupGithub({
    checks: [[{ name: 'test', status: 'in_progress', conclusion: null }], [{ name: 'test', status: 'completed', conclusion: 'failure' }]],
    runs: GROUP_RUNS,
  });
  await failFastMergeGroup({ github, context: MERGE_GROUP, core: { info() {} }, delay: async () => {} });
  assert.equal(reads.checks, 2);
  assert.deepEqual(cancelled, [1, 2]);
});

test('fail-fast cancels nothing when only a check that is not required fails, and stops once no run is left', async () => {
  const { github, cancelled } = groupGithub({
    checks: [[{ name: 'lint', status: 'completed', conclusion: 'failure' }]],
    runs: GROUP_RUNS.map((candidate) => ({ ...candidate, status: candidate.id === 3 ? 'in_progress' : 'completed' })),
  });
  await failFastMergeGroup({ github, context: MERGE_GROUP, core: { info() {} }, delay: async () => {} });
  assert.deepEqual(cancelled, []);
});

test('fail-fast gives up after the wait limit', async () => {
  const { github, reads, cancelled } = groupGithub({ checks: [[{ name: 'test', status: 'in_progress', conclusion: null }]], runs: GROUP_RUNS });
  await failFastMergeGroup({ github, context: MERGE_GROUP, core: { info() {} }, delay: async () => {}, maxReads: 3 });
  assert.equal(reads.checks, 3);
  assert.deepEqual(cancelled, []);
});
