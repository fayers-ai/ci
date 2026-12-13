const { HOLD_MARKER } = require('./copilot-review.js');
const { findPullRequest, CODEOWNER_REVIEW_CONTEXT } = require('./sync-project-status.js');
const { APPROVAL_COMMENT, ownerLogin } = require('./tiers.js');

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

async function resumeAutoMerge({ github, context, core }) {
  const pr = await findPullRequest(github, context);
  if (pr?.state !== 'open' || pr.draft || pr.auto_merge || !isContributeBranch(pr.head.ref)) {
    return;
  }
  const comments = await github.paginate(github.rest.issues.listComments, { ...context.repo, issue_number: pr.number, per_page: 100 });
  const hold = comments.findLast((comment) => comment.body?.includes(`<!-- ${HOLD_MARKER}:`));
  if (!hold) {
    return;
  }
  const owner = ownerLogin(context.repo);
  const since = Date.parse(hold.created_at);
  const reviews = await github.paginate(github.rest.pulls.listReviews, { ...context.repo, pull_number: pr.number, per_page: 100 });
  const approved =
    comments.some((comment) => comment.user?.login.toLowerCase() === owner && comment.user.type !== 'Bot' && comment.body?.trim().toLowerCase() === APPROVAL_COMMENT && Date.parse(comment.created_at) > since) ||
    reviews.some((review) => review.user?.login.toLowerCase() === owner && review.state === 'APPROVED' && Date.parse(review.submitted_at) > since);
  if (!approved) {
    return;
  }
  const { data: { statuses } } = await github.rest.repos.getCombinedStatusForRef({ ...context.repo, ref: pr.head.sha });
  if (statuses.find(({ context: name }) => name === CODEOWNER_REVIEW_CONTEXT)?.state !== 'success') {
    return;
  }

  try {
    await github.graphql(ENABLE_AUTO_MERGE, { id: pr.node_id, head: pr.head.sha });
  } catch (error) {
    core.warning(`Failed to enable auto-merge: ${error.message}`);
  }
}

module.exports = { isContributeBranch, enable, resumeAutoMerge, ENABLE_AUTO_MERGE };
