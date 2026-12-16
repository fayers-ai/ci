const CLOSE_COMMENT = '[LLM] All sub-issues are closed.';
const CHECK_COMMENT = '[LLM] All sub-issues are closed. This issue needs a check before it closes.';
const REOPEN_COMMENT = '[LLM] A sub-issue is open.';
const SWEEP_DAYS = 7;

/** Closes the parent of the closed issue as completed when every sub-issue is closed as completed and its body has no unchecked task item. Otherwise it comments once that the parent needs a check. */
async function closeCompletedParent({ client, context, core }) {
  const parent = await getParent(client, context, context.payload.issue.number);
  if (parent?.state !== 'open') return;
  const target = { ...context.repo, issue_number: parent.number };
  const children = await client.paginate('GET /repos/{owner}/{repo}/issues/{issue_number}/sub_issues', { ...target, per_page: 100 });
  if (!children.length || children.some(({ state }) => state !== 'closed')) {
    core.info(`Kept #${parent.number} open: its sub-issues are not all closed.`);
    return;
  }
  if (children.some(({ state_reason }) => state_reason !== 'completed') || /^\s*[-*] \[ \]/m.test(parent.body ?? '')) {
    const comments = await client.paginate('GET /repos/{owner}/{repo}/issues/{issue_number}/comments', { ...target, per_page: 100 });
    if (!comments.some(({ body }) => body === CHECK_COMMENT)) await client.rest.issues.createComment({ ...target, body: CHECK_COMMENT });
    core.info(`Kept #${parent.number} open: it needs a check.`);
    return;
  }
  await client.rest.issues.createComment({ ...target, body: CLOSE_COMMENT });
  await client.rest.issues.update({ ...target, state: 'closed', state_reason: 'completed' });
  core.info(`Closed #${parent.number}.`);
}

async function getParent(client, context, number) {
  try {
    return (await client.request('GET /repos/{owner}/{repo}/issues/{issue_number}/parent', { ...context.repo, issue_number: number })).data;
  } catch (error) {
    if (error.status === 404) return null;
    throw error;
  }
}

async function reopen(client, context, core, number) {
  const target = { ...context.repo, issue_number: number };
  await client.rest.issues.createComment({ ...target, body: REOPEN_COMMENT });
  await client.rest.issues.update({ ...target, state: 'open' });
  core.info(`Reopened #${number}.`);
}

/** Reopens the parent of the reopened issue when the parent was closed as completed. */
async function reopenParent({ client, context, core }) {
  const parent = await getParent(client, context, context.payload.issue.number);
  if (parent?.state === 'closed' && parent.state_reason === 'completed') await reopen(client, context, core, parent.number);
}

/** GitHub sends no event when a sub-issue is added, so a scheduled run reopens recently closed completed issues that have an open sub-issue. */
async function reopenParentsWithOpenSubIssues({ client, context, core, now = Date.now() }) {
  const since = new Date(now - SWEEP_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const closed = await client.paginate('GET /repos/{owner}/{repo}/issues', { ...context.repo, state: 'closed', since, per_page: 100 });
  for (const issue of closed) {
    if (issue.pull_request || issue.state_reason !== 'completed' || !issue.sub_issues_summary?.total) continue;
    const children = await client.paginate('GET /repos/{owner}/{repo}/issues/{issue_number}/sub_issues', { ...context.repo, issue_number: issue.number, per_page: 100 });
    if (children.some(({ state }) => state === 'open')) await reopen(client, context, core, issue.number);
  }
}

module.exports = { closeCompletedParent, reopenParent, reopenParentsWithOpenSubIssues, CLOSE_COMMENT, CHECK_COMMENT, REOPEN_COMMENT };
