const { isBlockedLabel } = require('../blocked/blocked.js');
const { ENABLE_AUTO_MERGE } = require('./auto-merge.js');

const RELEASE_LABEL = 'autorelease: pending';
const REQUEUED_LABEL = 'queue:requeued';
const RETRIED_LABELS = new Set([REQUEUED_LABEL, 'autorelease: requeued']);
const RELEASE_ALERT = 'Release PR left the merge queue';
const QUEUE_ALERT = 'PR left the merge queue';
const MISSING_ALERT = 'Auto-merge PR is missing a required status';
const MISSING_AFTER_MS = 60 * 60 * 1000;
const RETRY_REASONS = new Set(['failed_checks', 'checks_timed_out']);

/** Opens the open issue titled `title`, or comments on it, once per marker. */
async function raise({ github, repo, title, marker, body }) {
  const tag = `<!-- ${marker} -->`;
  const text = `${body}\n\n${tag}`;
  const issues = await github.paginate(github.rest.issues.listForRepo, { ...repo, state: 'open', per_page: 100 });
  const issue = issues.find((item) => !item.pull_request && item.title === title);
  if (!issue) return github.rest.issues.create({ ...repo, title, body: text });
  if (issue.body?.includes(tag)) return;
  const comments = await github.paginate(github.rest.issues.listComments, { ...repo, issue_number: issue.number, per_page: 100 });
  if (comments.some(({ body: comment }) => comment?.includes(tag))) return;
  await github.rest.issues.createComment({ ...repo, issue_number: issue.number, body: text });
}

/** Turns auto-merge back on once per head for a PR that left the merge queue on failed checks, and raises an alert after that. */
async function requeue({ github, context, core }) {
  if (!RETRY_REASONS.has(String(context.payload.reason).toLowerCase())) return;
  const { number, head } = context.payload.pull_request;
  const read = async () => (await github.rest.pulls.get({ ...context.repo, pull_number: number })).data;
  const pr = await read();
  const labels = pr.labels.map(({ name }) => name);
  if (pr.state !== 'open' || pr.draft || pr.mergeable === false || pr.head.sha !== head.sha || labels.some(isBlockedLabel)) return;
  const release = labels.includes(RELEASE_LABEL);
  let reason = 'it left the merge queue again after one retry';
  if (!labels.some((name) => RETRIED_LABELS.has(name))) {
    await github.rest.issues.addLabels({ ...context.repo, issue_number: number, labels: [REQUEUED_LABEL] });
    try {
      await github.graphql(ENABLE_AUTO_MERGE, { id: pr.node_id, head: head.sha });
      core.info(`Turned auto-merge back on for PR #${number}`);
      reason = undefined;
    } catch (error) {
      reason = `auto-merge could not be turned back on: ${error.message}`;
    }
    if ((await read()).head.sha !== head.sha) {
      await github.rest.issues.removeLabel({ ...context.repo, issue_number: number, name: REQUEUED_LABEL });
      return;
    }
    if (!reason) return;
  }
  await raise({
    github,
    repo: context.repo,
    title: release ? RELEASE_ALERT : QUEUE_ALERT,
    marker: `requeue pr-${number} ${head.sha}`,
    body: `${release ? 'Release PR' : 'PR'} #${number} is out of the merge queue: ${reason}. Check its merge queue run, fix the cause, then turn auto-merge on again.`,
  });
}

/** Clears the retry mark of a PR whose head moved, so its new head gets one retry too. */
async function clearRequeue({ github, context }) {
  const pr = context.payload.pull_request;
  for (const { name } of pr.labels.filter(({ name }) => RETRIED_LABELS.has(name))) {
    await github.rest.issues.removeLabel({ ...context.repo, issue_number: pr.number, name });
  }
}

/** Raises an alert for each required status an open auto-merge PR has lacked for over an hour. */
async function alertMissingStatuses({ github, context, core, now = Date.now() }) {
  const prs = await github.paginate(github.rest.pulls.list, { ...context.repo, state: 'open', per_page: 100 });
  const required = new Map();
  for (const pr of prs.filter(({ draft, auto_merge: autoMerge }) => !draft && autoMerge)) {
    if (!required.has(pr.base.ref)) {
      const rules = await github.paginate(github.rest.repos.getBranchRules, { ...context.repo, branch: pr.base.ref, per_page: 100 });
      required.set(pr.base.ref, [...new Set(rules.filter(({ type }) => type === 'required_status_checks').flatMap(({ parameters }) => parameters.required_status_checks.map(({ context: name }) => name)))]);
    }
    const ref = pr.head.sha;
    const statuses = await github.paginate(github.rest.repos.listCommitStatusesForRef, { ...context.repo, ref, per_page: 100 });
    const runs = await github.paginate(github.rest.checks.listForRef, { ...context.repo, ref, per_page: 100 });
    const seen = new Set([...statuses.map(({ context: name }) => name), ...runs.map(({ name }) => name)]);
    const times = [...statuses.map(({ created_at: at }) => at), ...runs.map(({ started_at: at }) => at)].filter(Boolean).map(Date.parse);
    const start = times.length ? Math.min(...times) : Date.parse((await github.rest.repos.getCommit({ ...context.repo, ref })).data.commit.committer.date);
    if (now - start < MISSING_AFTER_MS) continue;
    for (const name of required.get(pr.base.ref).filter((name) => !seen.has(name))) {
      core.info(`PR #${pr.number} has had no ${name} status for over an hour`);
      await raise({
        github,
        repo: context.repo,
        title: MISSING_ALERT,
        marker: `missing-status pr-${pr.number} ${ref} ${name}`,
        body: `PR #${pr.number} has auto-merge on, but its head ${ref} has had no \`${name}\` status for over an hour, so it cannot merge.`,
      });
    }
  }
}

module.exports = { raise, requeue, clearRequeue, alertMissingStatuses, RELEASE_ALERT, QUEUE_ALERT, MISSING_ALERT };
