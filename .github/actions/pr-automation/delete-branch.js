const { RELEASE_BRANCH_PREFIX } = require('../../scripts/constants.js');

const KEPT_BRANCHES = ['python-coverage-comment-action-data', 'benchmark-badge'];
const KEPT_PREFIXES = [RELEASE_BRANCH_PREFIX, 'pr-assets/', 'gh-readonly-queue/'];

function keepsBranch(ref, defaultBranch) {
  return ref === defaultBranch || KEPT_BRANCHES.includes(ref) || KEPT_PREFIXES.some((prefix) => ref.startsWith(prefix));
}

/** Deletes the head branch of a PR closed unmerged, when it is in the base repo and no other open PR uses it as base or head. */
async function deleteClosedBranch({ client, context, core }) {
  const { merged, head, base } = context.payload.pull_request;
  const { ref } = head;
  if (merged || head.repo?.full_name !== base.repo.full_name || keepsBranch(ref, base.repo.default_branch)) return;
  for (const filter of [{ base: ref }, { head: `${context.repo.owner}:${ref}` }]) {
    const { data: users } = await client.rest.pulls.list({ ...context.repo, ...filter, state: 'open', per_page: 1 });
    if (users.length) {
      core.info(`Kept branch ${ref}: open PR #${users[0].number} uses it.`);
      return;
    }
  }
  try {
    await client.rest.git.deleteRef({ ...context.repo, ref: `heads/${ref}` });
    core.info(`Deleted branch ${ref}.`);
  } catch (error) {
    if (error.status !== 422 && error.status !== 404) throw error;
    core.info(`Could not delete branch ${ref}: ${error.message}`);
  }
}

module.exports = { deleteClosedBranch };
