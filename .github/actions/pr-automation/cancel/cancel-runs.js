const QUEUE_PREFIX = 'gh-readonly-queue/';
const RELAY_PATH = '.github/workflows/pr-event.yml';

async function cancelFailedRuns({ github, context, core }) {
  const { repo, payload } = context;
  const { check_run: checkRun } = payload;
  const number = checkRun.pull_requests[0]?.number;
  if (!number) {
    return;
  }
  const { data: pr } = await github.rest.pulls.get({ ...repo, pull_number: number });
  if (pr.state !== 'open' || pr.head.sha !== checkRun.head_sha) {
    return;
  }
  const rules = await github.paginate(github.rest.repos.getBranchRules, { ...repo, branch: pr.base.ref, per_page: 100 });
  const required = rules.filter(({ type }) => type === 'required_status_checks').flatMap(({ parameters }) => parameters.required_status_checks.map(({ context }) => context));
  if (!required.includes(checkRun.name)) {
    return;
  }
  for (const status of ['in_progress', 'queued']) {
    const { data } = await github.rest.actions.listWorkflowRunsForRepo({ ...repo, head_sha: checkRun.head_sha, status, per_page: 100 });
    for (const run of data.workflow_runs.filter(({ event, path, head_branch }) => event === 'pull_request' && !path.startsWith(RELAY_PATH) && !head_branch.startsWith(QUEUE_PREFIX))) {
      try {
        await github.rest.actions.cancelWorkflowRun({ ...repo, run_id: run.id });
        core.info(`Cancelled run ${run.id} of PR #${number}, since required check ${checkRun.name} failed.`);
      } catch (error) {
        if (error.status !== 409) {
          throw error;
        }
      }
    }
  }
}

module.exports = { cancelFailedRuns };
