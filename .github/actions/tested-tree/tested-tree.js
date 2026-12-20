const GROUP_PR = /\/pr-(\d+)-[0-9a-f]+$/;

async function treeOf(github, repo, ref) {
  return (await github.rest.repos.getCommit({ ...repo, ref })).data.commit.tree.sha;
}

async function passedEarlier(github, repo, run) {
  for (let attempt = (run.run_attempt ?? 1) - 1; attempt >= 1; attempt--) {
    const earlier = await github.rest.actions.getWorkflowRunAttempt({ ...repo, run_id: run.id, attempt_number: attempt });
    if (earlier.data.conclusion === 'success') return true;
  }
  return false;
}

async function testedTree({ github, repo, eventName, payload, workflowRef }) {
  if (eventName === 'merge_group') {
    const pr = GROUP_PR.exec(payload.merge_group.head_ref)?.[1];
    if (!pr) return false;
    const { data } = await github.rest.pulls.get({ ...repo, pull_number: Number(pr) });
    return (await treeOf(github, repo, payload.merge_group.head_sha)) === (await treeOf(github, repo, data.head.sha));
  }
  if (eventName === 'push') {
    const workflow = workflowRef.split('@')[0].split('/').pop();
    const { data } = await github.rest.actions.listWorkflowRuns({ ...repo, workflow_id: workflow, event: 'merge_group', head_sha: payload.after, per_page: 100 });
    for (const run of data.workflow_runs) {
      if (run.conclusion === 'success') return true;
      if (await passedEarlier(github, repo, run)) return true;
    }
    return false;
  }
  return false;
}

module.exports = { testedTree, treeOf };
