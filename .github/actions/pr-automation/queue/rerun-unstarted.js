const QUEUE_PREFIX = 'gh-readonly-queue/';
const NOT_ACQUIRED = /not acquired by Runner/;
const MAX_ATTEMPTS = 3;
const FINISH_READS = 6;
const FINISH_DELAY_MS = 10000;

/** The run once it has completed, or null when it is still going after FINISH_READS reads. */
async function finishedRun({ github, repo, runId, delay }) {
  for (let read = 1; read <= FINISH_READS; read++) {
    const { data } = await github.rest.actions.getWorkflowRun({ ...repo, run_id: runId });
    if (data.status === 'completed') return data;
    if (read < FINISH_READS) await delay(FINISH_DELAY_MS);
  }
  return null;
}

/** Reruns the failed jobs of a merge group run whose job was cancelled before a runner took it, up to MAX_ATTEMPTS attempts. */
async function rerunUnstarted({ github, context, core, delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }) {
  const { repo, payload } = context;
  const { check_run: checkRun } = payload;
  if (checkRun.conclusion !== 'cancelled') return;
  const { data: job } = await github.rest.actions.getJobForWorkflowRun({ ...repo, job_id: checkRun.id });
  if (!job.head_branch?.startsWith(QUEUE_PREFIX) || job.steps.length > 0 || job.run_attempt >= MAX_ATTEMPTS) return;
  const { data: annotations } = await github.rest.checks.listAnnotations({ ...repo, check_run_id: checkRun.id });
  if (!annotations.some(({ message }) => NOT_ACQUIRED.test(message))) return;
  const run = await finishedRun({ github, repo, runId: job.run_id, delay });
  if (!run) return;
  try {
    await github.rest.actions.reRunWorkflowFailedJobs({ ...repo, run_id: job.run_id });
    core.info(`Reran the failed jobs of run ${job.run_id}, as ${checkRun.name} got no runner on attempt ${job.run_attempt}.`);
  } catch (error) {
    if (error.status !== 403 && error.status !== 409) throw error;
    core.warning(`Could not rerun run ${job.run_id}: ${error.message}`);
  }
}

module.exports = { rerunUnstarted };
