const CHECK_COMMENT = "[LLM] All sub-issues are closed. Check whether this issue's goal is done, then close it.";
const REOPEN_COMMENT = '[LLM] A sub-issue is open.';
const SWEEP_DAYS = 7;

/** Comments once on the parent of the closed issue when every sub-issue is closed. It never closes the parent. */
async function closeCompletedParent({ client, context, core }) {
  const parent = await getParent(client, context, context.payload.issue.number);
  if (parent?.state !== 'open') return;
  const target = { ...repoOf(parent, context), issue_number: parent.number };
  const children = await client.paginate('GET /repos/{owner}/{repo}/issues/{issue_number}/sub_issues', { ...target, per_page: 100 });
  if (!children.length || children.some(({ state }) => state !== 'closed')) {
    core.info(`Kept ${target.owner}/${target.repo}#${parent.number} open: its sub-issues are not all closed.`);
    return;
  }
  const comments = await client.paginate('GET /repos/{owner}/{repo}/issues/{issue_number}/comments', { ...target, per_page: 100 });
  if (!comments.some(({ body }) => body === CHECK_COMMENT)) await client.rest.issues.createComment({ ...target, body: CHECK_COMMENT });
  core.info(`Asked for a check of ${target.owner}/${target.repo}#${parent.number}.`);
}

/** The repo of an issue the API returned, which for a parent may be another repo of the owner. */
function repoOf(issue, context) {
  const [owner, repo] = issue.repository_url?.split('/repos/')[1]?.split('/') ?? [];
  return owner && repo ? { owner, repo } : context.repo;
}

async function getParent(client, context, number) {
  try {
    return (await client.request('GET /repos/{owner}/{repo}/issues/{issue_number}/parent', { ...context.repo, issue_number: number })).data;
  } catch (error) {
    if (error.status === 404) return null;
    throw error;
  }
}

async function reopen(client, repo, core, number) {
  const target = { ...repo, issue_number: number };
  await client.rest.issues.createComment({ ...target, body: REOPEN_COMMENT });
  await client.rest.issues.update({ ...target, state: 'open' });
  core.info(`Reopened ${repo.owner}/${repo.repo}#${number}.`);
}

/** Reopens the parent of the reopened issue when the parent was closed as completed. */
async function reopenParent({ client, context, core }) {
  const parent = await getParent(client, context, context.payload.issue.number);
  if (parent?.state === 'closed' && parent.state_reason === 'completed') await reopen(client, repoOf(parent, context), core, parent.number);
}

/** GitHub sends no event when a sub-issue is added, so a scheduled run reopens recently closed completed issues that have an open sub-issue. */
async function reopenParentsWithOpenSubIssues({ client, context, core, now = Date.now() }) {
  const since = new Date(now - SWEEP_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const closed = await client.paginate('GET /repos/{owner}/{repo}/issues', { ...context.repo, state: 'closed', since, per_page: 100 });
  for (const issue of closed) {
    if (issue.pull_request || issue.state_reason !== 'completed' || !issue.sub_issues_summary?.total) continue;
    const children = await client.paginate('GET /repos/{owner}/{repo}/issues/{issue_number}/sub_issues', { ...context.repo, issue_number: issue.number, per_page: 100 });
    if (children.some(({ state }) => state === 'open')) await reopen(client, context.repo, core, issue.number);
  }
}

module.exports = { closeCompletedParent, reopenParent, reopenParentsWithOpenSubIssues, CHECK_COMMENT, REOPEN_COMMENT };
