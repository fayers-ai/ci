const CONTRIBUTE_BRANCH = /^[^/]+\/contribute\//;

const ENABLE_AUTO_MERGE = `mutation($id: ID!, $head: GitObjectID) {
  enablePullRequestAutoMerge(input: {pullRequestId: $id, mergeMethod: SQUASH, expectedHeadOid: $head}) {
    clientMutationId
  }
}`;

function isContributeBranch(ref) {
  return CONTRIBUTE_BRANCH.test(ref);
}

async function enable({ github, context, core }) {
  const pr = context.payload.pull_request;
  if (pr.draft || !isContributeBranch(pr.head.ref)) {
    return;
  }

  try {
    await github.graphql(ENABLE_AUTO_MERGE, { id: pr.node_id });
  } catch (error) {
    core.warning(`Failed to enable auto-merge: ${error.message}`);
  }
}

module.exports = { isContributeBranch, enable, ENABLE_AUTO_MERGE };
