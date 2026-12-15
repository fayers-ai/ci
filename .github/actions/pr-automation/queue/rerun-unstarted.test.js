const test = require('node:test');
const assert = require('node:assert/strict');
const { rerunUnstarted } = require('./rerun-unstarted.js');

const NOT_ACQUIRED = 'The job was not acquired by Runner of type hosted even after multiple attempts';

async function run({ checkRun = {}, job = {}, annotations = [{ message: NOT_ACQUIRED }], runStates = [{ status: 'completed' }], rerunError } = {}) {
  const reruns = [];
  const delays = [];
  const states = [...runStates];
  const github = {
    rest: {
      actions: {
        getJobForWorkflowRun: async () => ({ data: { run_id: 9, run_attempt: 1, head_branch: 'gh-readonly-queue/main/pr-7-abc', steps: [], ...job } }),
        getWorkflowRun: async () => ({ data: states.length > 1 ? states.shift() : states[0] }),
        reRunWorkflowFailedJobs: async ({ run_id }) => {
          if (rerunError) throw rerunError;
          reruns.push(run_id);
        },
      },
      checks: { listAnnotations: async () => ({ data: annotations }) },
    },
  };
  const context = { repo: { owner: 'o', repo: 'r' }, payload: { check_run: { id: 5, name: 'macos', conclusion: 'cancelled', ...checkRun } } };
  await rerunUnstarted({ github, context, core: { info() {}, warning() {} }, delay: async (ms) => delays.push(ms) });
  return { reruns, delays };
}

test('reruns the failed jobs of a merge group run whose job never got a runner', async () => {
  assert.deepEqual((await run()).reruns, [9]);
});

test('waits for the run to finish before the rerun', async () => {
  const { reruns, delays } = await run({ runStates: [{ status: 'in_progress' }, { status: 'completed' }] });
  assert.deepEqual(reruns, [9]);
  assert.equal(delays.length, 1);
});

test('reruns nothing for a job that is not a cancelled merge group job with no steps and the runner annotation', async () => {
  const cases = [
    { checkRun: { conclusion: 'success' } },
    { job: { head_branch: 'feat/x' } },
    { job: { steps: [{ name: 'Set up job' }] } },
    { annotations: [{ message: 'The operation was canceled.' }] },
    { job: { run_attempt: 3 } },
    { runStates: [{ status: 'in_progress' }] },
  ];
  for (const options of cases) assert.deepEqual((await run(options)).reruns, [], JSON.stringify(options));
});

test('ignores a run that cannot be rerun and rethrows other errors', async () => {
  await run({ rerunError: Object.assign(new Error('gone'), { status: 403 }) });
  await assert.rejects(run({ rerunError: Object.assign(new Error('boom'), { status: 500 }) }), /boom/);
});
