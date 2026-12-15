const GROUP_PR = /\/pr-(\d+)-[0-9a-f]+$/;

async function treeOf(github, repo, ref) {
  return (await github.rest.repos.getCommit({ ...repo, ref })).data.commit.tree.sha;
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
    return data.workflow_runs.some((run) => run.conclusion === 'success');
  }
  return false;
}

module.exports = { testedTree, treeOf };
