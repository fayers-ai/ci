const GROUP_PR = /\/pr-(\d+)-[0-9a-f]+$/;
const RETRY_DELAYS = [10, 30, 60];
const MAX_WAIT = 120;

const pause = (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));

function rateLimited(error) {
  return error.status === 429 || (error.status === 403 && /rate limit/i.test(error.message));
}

function waitFor(error, delay) {
  const headers = error.response?.headers ?? {};
  const after = Number(headers['retry-after']);
  const reset = Number(headers['x-ratelimit-reset']) - Date.now() / 1000 + 1;
  const wait = after > 0 ? after : reset > 0 ? reset : delay;
  return Math.min(wait, MAX_WAIT);
}

async function retried(read, sleep) {
  for (const delay of [...RETRY_DELAYS, null]) {
    try {
      return await read();
    } catch (error) {
      if (delay === null || !rateLimited(error)) throw error;
      await sleep(waitFor(error, delay));
    }
  }
}

async function treeOf(github, repo, ref, sleep = pause) {
  return (await retried(() => github.rest.repos.getCommit({ ...repo, ref }), sleep)).data.commit.tree.sha;
}

async function testedTree({ github, repo, eventName, payload, workflowRef, sleep = pause }) {
  if (eventName === 'merge_group') {
    const pr = GROUP_PR.exec(payload.merge_group.head_ref)?.[1];
    if (!pr) return false;
    const { data } = await retried(() => github.rest.pulls.get({ ...repo, pull_number: Number(pr) }), sleep);
    return (await treeOf(github, repo, payload.merge_group.head_sha, sleep)) === (await treeOf(github, repo, data.head.sha, sleep));
  }
  if (eventName === 'push') {
    const workflow = workflowRef.split('@')[0].split('/').pop();
    const { data } = await retried(
      () => github.rest.actions.listWorkflowRuns({ ...repo, workflow_id: workflow, event: 'merge_group', head_sha: payload.after, per_page: 100 }),
      sleep,
    );
    return data.workflow_runs.some((run) => run.conclusion === 'success');
  }
  return false;
}

module.exports = { testedTree, treeOf, retried };
