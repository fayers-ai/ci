const test = require('node:test');
const assert = require('node:assert/strict');
const { rerunUnstarted } = require('./rerun-unstarted.js');

const NOT_ACQUIRED = 'The job was not acquired by Runner of type hosted even after multiple attempts';
const UNSTARTED = { id: 5, name: 'macos', conclusion: 'cancelled', runner_name: '', steps: [] };

async function run({ workflowRun = {}, jobs = [UNSTARTED], annotations = { 5: [{ message: NOT_ACQUIRED }] }, rerunError } = {}) {
  const reruns = [];
  const listed = [];
  const github = {
    paginate: async (_method, options) => {
      listed.push(options);
      return jobs;
    },
    rest: {
      actions: {
        listJobsForWorkflowRunAttempt: () => {},
        reRunJobForWorkflowRun: async ({ job_id }) => {
          if (rerunError) throw rerunError;
          reruns.push(job_id);
        },
      },
      checks: { listAnnotations: async ({ check_run_id }) => ({ data: annotations[check_run_id] ?? [] }) },
    },
  };
  const warnings = [];
  const context = { repo: { owner: 'o', repo: 'r' }, payload: { workflow_run: { id: 9, run_attempt: 1, event: 'merge_group', conclusion: 'failure', ...workflowRun } } };
  await rerunUnstarted({ github, context, core: { info() {}, warning: (message) => warnings.push(message) } });
  return { reruns, listed, warnings };
}

test('reruns a job of a failed merge group run that never got a runner', async () => {
  const { reruns, listed } = await run();
  assert.deepEqual(reruns, [5]);
  assert.equal(listed[0].run_id, 9);
  assert.equal(listed[0].attempt_number, 1);
});

test('reruns a job of a failed pull request run that never got a runner', async () => {
  assert.deepEqual((await run({ workflowRun: { event: 'pull_request' } })).reruns, [5]);
});

test('reruns the unstarted job of a cancelled run too', async () => {
  assert.deepEqual((await run({ workflowRun: { conclusion: 'cancelled' } })).reruns, [5]);
});

test('reruns nothing for a run that is not a first attempt of a failed merge group or pull request run', async () => {
  const cases = [
    { workflowRun: { event: 'push' } },
    { workflowRun: { conclusion: 'success' } },
    { workflowRun: { run_attempt: 2 } },
  ];
  for (const options of cases) {
    const { reruns, listed } = await run(options);
    assert.deepEqual(reruns, [], JSON.stringify(options));
    assert.deepEqual(listed, [], JSON.stringify(options));
  }
});

test('reruns only a cancelled job with no runner, no steps and the runner annotation', async () => {
  const cases = [
    [{ ...UNSTARTED, conclusion: 'failure' }],
    [{ ...UNSTARTED, runner_name: 'GitHub Actions 3' }],
    [{ ...UNSTARTED, steps: [{ name: 'Set up job' }] }],
    [{ ...UNSTARTED, id: 6 }],
  ];
  for (const jobs of cases) assert.deepEqual((await run({ jobs })).reruns, [], JSON.stringify(jobs));
  assert.deepEqual((await run({ annotations: { 5: [{ message: 'The operation was canceled.' }] } })).reruns, []);
});

test('ignores a run that cannot be rerun and rethrows other errors', async () => {
  const { warnings } = await run({ rerunError: Object.assign(new Error('gone'), { status: 403 }) });
  assert.equal(warnings.length, 1);
  await assert.rejects(run({ rerunError: Object.assign(new Error('boom'), { status: 500 }) }), /boom/);
});
