const QUEUE_PREFIX = 'gh-readonly-queue/';
const RELAY_PATH = '.github/workflows/pr-event.yml';

const GROUP_BRANCH = /^gh-readonly-queue\/(.+)\/pr-\d+-[0-9a-f]+$/;
const AUTOMATION_PATH = '.github/workflows/project-automation.yml';

async function requiredChecks({ github, context }, branch) {
  const rules = await github.paginate(github.rest.repos.getBranchRules, { ...context.repo, branch, per_page: 100 });
  return rules.filter(({ type }) => type === 'required_status_checks').flatMap(({ parameters }) => parameters.required_status_checks.map(({ context }) => context));
}

async function findTarget({ github, context }, checkRun) {
  const { repo } = context;
  const number = checkRun.pull_requests[0]?.number;
  if (number) {
    const { data: pr } = await github.rest.pulls.get({ ...repo, pull_number: number });
    if (pr.state !== 'open' || pr.head.sha !== checkRun.head_sha) {
      return null;
    }
    const keep = ({ path, head_branch }) => !path.startsWith(RELAY_PATH) && !head_branch.startsWith(QUEUE_PREFIX);
    return { base: pr.base.ref, event: 'pull_request', keep, label: `PR #${number}` };
  }
  const branch = checkRun.check_suite?.head_branch ?? '';
  const base = GROUP_BRANCH.exec(branch)?.[1];
  if (!base) {
    return null;
  }
  const keep = ({ path }) => !path.startsWith(RELAY_PATH) && !path.startsWith(AUTOMATION_PATH);
  return { base, event: 'merge_group', keep, label: `merge group ${branch}` };
}

async function listRuns({ github, context }, { event, keep, sha }) {
  const runs = [];
  for (const status of ['in_progress', 'queued']) {
    const { data } = await github.rest.actions.listWorkflowRunsForRepo({ ...context.repo, head_sha: sha, status, per_page: 100 });
    runs.push(...data.workflow_runs.filter((candidate) => candidate.event === event && keep(candidate)));
  }
  return runs;
}

async function cancelRuns({ github, context, core }, target) {
  for (const run of await listRuns({ github, context }, target)) {
    try {
      await github.rest.actions.cancelWorkflowRun({ ...context.repo, run_id: run.id });
      core.info(`Cancelled run ${run.id} of ${target.label}, since required check ${target.name} failed.`);
    } catch (error) {
      if (error.status !== 409) {
        throw error;
      }
    }
  }
}

async function cancelFailedRuns({ github, context, core }) {
  const { payload } = context;
  const { check_run: checkRun } = payload;
  const target = await findTarget({ github, context }, checkRun);
  if (!target || !(await requiredChecks({ github, context }, target.base)).includes(checkRun.name)) {
    return;
  }
  await cancelRuns({ github, context, core }, { ...target, sha: checkRun.head_sha, name: checkRun.name });
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const FAILED = ['failure', 'timed_out'];

// GitHub Actions check runs start no workflow, so the merge group's own automation run polls for a failed required check.
async function failFastMergeGroup({ github, context, core, delay = wait, maxReads = 220 }) {
  const { head_sha: sha, base_ref: ref } = context.payload.merge_group;
  const base = ref.replace(/^refs\/heads\//, '');
  const required = await requiredChecks({ github, context }, base);
  const keep = ({ path }) => !path.startsWith(RELAY_PATH) && !path.startsWith(AUTOMATION_PATH);
  const target = { event: 'merge_group', keep, sha, label: `merge group of ${sha}` };
  for (let read = 1; read <= maxReads; read++) {
    const { data } = await github.rest.checks.listForRef({ ...context.repo, ref: sha, per_page: 100 });
    const failed = data.check_runs.find((checkRun) => FAILED.includes(checkRun.conclusion) && required.includes(checkRun.name));
    if (failed) {
      await cancelRuns({ github, context, core }, { ...target, name: failed.name });
      return;
    }
    if (!(await listRuns({ github, context }, target)).length) {
      return;
    }
    if (read < maxReads) {
      await delay(15000);
    }
  }
}

module.exports = { cancelFailedRuns, failFastMergeGroup };
