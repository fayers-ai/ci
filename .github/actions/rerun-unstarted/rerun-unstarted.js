const NOT_ACQUIRED = /not acquired by Runner/;
const MAX_ATTEMPTS = 2;
const EVENTS = ['merge_group', 'pull_request'];

/** True for a job GitHub cancelled because no runner took it, which differs from a job a cancel request stopped. */
async function neverGotRunner({ github, repo, job }) {
  if (job.conclusion !== 'cancelled' || job.runner_name || job.steps?.length > 0) return false;
  const { data: annotations } = await github.rest.checks.listAnnotations({ ...repo, check_run_id: job.id });
  return annotations.some(({ message }) => NOT_ACQUIRED.test(message));
}

/** Reruns each job of a completed merge group or pull request run that was cancelled before a runner took it, once per run. */
async function rerunUnstarted({ github, context, core }) {
  const { repo, payload } = context;
  const run = payload.workflow_run;
  if (!EVENTS.includes(run.event) || !['failure', 'cancelled'].includes(run.conclusion) || run.run_attempt >= MAX_ATTEMPTS) return;
  const jobs = await github.paginate(github.rest.actions.listJobsForWorkflowRunAttempt, { ...repo, run_id: run.id, attempt_number: run.run_attempt, per_page: 100 });
  for (const job of jobs) {
    if (!(await neverGotRunner({ github, repo, job }))) continue;
    try {
      await github.rest.actions.reRunJobForWorkflowRun({ ...repo, job_id: job.id });
      core.info(`Reran ${job.name} of run ${run.id}, as it got no runner on attempt ${run.run_attempt}.`);
    } catch (error) {
      if (error.status !== 403 && error.status !== 409) throw error;
      core.warning(`Could not rerun ${job.name} of run ${run.id}: ${error.message}`);
    }
  }
}

module.exports = { rerunUnstarted };
