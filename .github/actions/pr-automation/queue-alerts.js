const { isBlockedLabel } = require('../blocked/blocked.js');
const { ENABLE_AUTO_MERGE } = require('./auto-merge.js');
const { CONFLICTS_LABEL, STATE_LABELS } = require('./label-conflicts.js');

const RELEASE_LABEL = 'autorelease: pending';
const RELEASE_ALERT = 'Release PR left the merge queue';
const QUEUE_ALERT = 'PR left the merge queue';
const MISSING_ALERT = 'Auto-merge PR is missing a required status';
const MISSING_AFTER_MS = 60 * 60 * 1000;
const RETRY_REASONS = new Set(['failed_checks', 'checks_timed_out']);
const MANUAL_REASON = 'manual';
const MERGEABLE_READS = 3;
const MERGEABLE_DELAY_MS = 5000;
const FAILED_RETRIES = 1;
const CANCELLED_RETRIES = 3;
const RUNS_LOOKBACK_MS = 24 * 60 * 60 * 1000;
const PASSED = new Set(['success', 'neutral', 'skipped']);
const CANCELLED = new Set(['cancelled', 'timed_out']);
const QUEUE_EVENTS = new Set(['added_to_merge_queue', 'removed_from_merge_queue']);

/** The check runs of the PR's latest merge group from the last day, found through its `merge_group` workflow runs. */
async function queueChecks({ github, context, pr, now }) {
  const prefix = `gh-readonly-queue/${pr.base.ref}/pr-${pr.number}-`;
  const created = `>=${new Date(now - RUNS_LOOKBACK_MS).toISOString()}`;
  const runs = await github.paginate(github.rest.actions.listWorkflowRunsForRepo, { ...context.repo, event: 'merge_group', created, per_page: 100 });
  const latest = runs.filter(({ head_branch: branch }) => branch?.startsWith(prefix)).sort((a, b) => b.id - a.id)[0];
  return latest ? github.paginate(github.rest.checks.listForRef, { ...context.repo, ref: latest.head_sha, filter: 'latest', per_page: 100 }) : [];
}

/** Whether the PR's latest merge group stopped with no failed check: some were cancelled or timed out, or, after a queue timeout, some had not finished. A failed read counts as failed. */
async function queueRunCancelled({ github, context, core, pr, timedOut, now = Date.now() }) {
  const checks = await queueChecks({ github, context, pr, now }).catch((error) => {
    core.warning(`Could not read the merge queue checks of PR #${pr.number}: ${error.message}`);
    return [];
  });
  const done = checks.filter(({ status }) => status === 'completed').map(({ conclusion }) => conclusion);
  if (done.some((conclusion) => !PASSED.has(conclusion) && !CANCELLED.has(conclusion))) return false;
  return done.some((conclusion) => CANCELLED.has(conclusion)) || (timedOut && done.length < checks.length);
}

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

/** Turns auto-merge back on and marks the head once, then returns the error that stopped it, or null when the head moved meanwhile. */
async function retry({ github, context, core, pr, issue, mark, note }) {
  try {
    await github.graphql(ENABLE_AUTO_MERGE, { id: pr.node_id, head: pr.head.sha });
  } catch (error) {
    if ((await github.rest.pulls.get({ ...context.repo, pull_number: pr.number })).data.head.sha !== pr.head.sha) return null;
    return `auto-merge could not be turned back on: ${error.message}`;
  }
  await github.rest.issues.createComment({ ...issue, body: `Retried the merge queue for ${pr.head.sha}, ${note}.\n\n${mark}` });
  core.info(`Turned auto-merge back on for PR #${pr.number}`);
  return null;
}

/** Reads the PR live, again up to MERGEABLE_READS times while GitHub has not worked out its mergeable state. */
async function readPr({ github, context, number, delay }) {
  for (let read = 0; ; read++) {
    const { data: pr } = await github.rest.pulls.get({ ...context.repo, pull_number: number });
    if (pr.mergeable !== null || read === MERGEABLE_READS) return pr;
    await delay(MERGEABLE_DELAY_MS);
  }
}

/** Turns auto-merge back on for a PR that left the merge queue on failed checks, once per head after a failed run or up to CANCELLED_RETRIES times after a cancelled or timed out one, and raises an alert after that. A manual removal goes to `requeueAfterBotRemoval`. Runs for one PR are serialized, so the retry comment needs no lock. */
async function requeue({ github, context, core, delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }) {
  const dequeueReason = String(context.payload.reason).toLowerCase();
  if (dequeueReason === MANUAL_REASON) return requeueAfterBotRemoval({ github, context, core });
  if (!RETRY_REASONS.has(dequeueReason)) return;
  const { run_id: runId = context.runId, pull_request: { number, head } } = context.payload;
  const issue = { ...context.repo, issue_number: number };
  const pr = await readPr({ github, context, number, delay });
  if (pr.state !== 'open' || pr.draft || pr.mergeable === false || pr.head.sha !== head.sha || pr.labels.some(({ name }) => isBlockedLabel(name))) return;
  const release = pr.labels.some(({ name }) => name === RELEASE_LABEL);
  const prefix = `<!-- queue-requeue ${head.sha}`;
  const mark = `${prefix} ${runId} -->`;
  const comments = await github.paginate(github.rest.issues.listComments, { ...issue, per_page: 100 });
  const marks = comments.filter(({ user, body }) => user?.type === 'Bot' && body?.includes(prefix)).map(({ body }) => body);
  if (marks.some((body) => body.includes(mark))) return;
  const timedOut = dequeueReason === 'checks_timed_out';
  const cancelled = await queueRunCancelled({ github, context, core, pr, timedOut });
  const allowed = cancelled ? CANCELLED_RETRIES : FAILED_RETRIES;
  const note = `try ${marks.length + 1} of ${allowed}, as its run ${cancelled ? 'was cancelled or timed out' : 'failed'}`;
  const tries = `${marks.length} ${marks.length === 1 ? 'retry' : 'retries'}`;
  const reason = marks.length >= allowed ? `it left the merge queue again after ${tries}` : await retry({ github, context, core, pr, issue, mark, note });
  if (!reason) return;
  await raise({
    github,
    repo: context.repo,
    title: release ? RELEASE_ALERT : QUEUE_ALERT,
    marker: `requeue pr-${number} ${head.sha}`,
    body: `${release ? 'Release PR' : 'PR'} #${number} is out of the merge queue: ${reason}. Check its merge queue run, fix the cause, then turn auto-merge on again.`,
  });
}

/** Whether a bot made the PR's last merge queue event, a removal, and nobody turned auto-merge off since the PR last entered the queue. */
async function botRemovedLast({ github, issue }) {
  const events = await github.paginate(github.rest.issues.listEventsForTimeline, { ...issue, per_page: 100 });
  const last = events.filter(({ event }) => QUEUE_EVENTS.has(event)).at(-1);
  const sinceAdded = events.slice(events.findLastIndex(({ event }) => event === 'added_to_merge_queue') + 1);
  return last?.event === 'removed_from_merge_queue' && last.actor?.type === 'Bot' && !sinceAdded.some(({ event }) => event === 'auto_merge_disabled');
}

/** Turns auto-merge back on for an open, ready, unblocked PR on the dequeued head with auto-merge off that a bot last removed from the merge queue. */
async function requeueAfterBotRemoval({ github, context, core }) {
  const { number, head } = context.payload.pull_request;
  const { data: pr } = await github.rest.pulls.get({ ...context.repo, pull_number: number });
  if (pr.state !== 'open' || pr.draft || pr.auto_merge || pr.head.sha !== head.sha || pr.labels.some(({ name }) => isBlockedLabel(name))) return;
  if (!(await botRemovedLast({ github, issue: { ...context.repo, issue_number: number } }))) return;
  try {
    await github.graphql(ENABLE_AUTO_MERGE, { id: pr.node_id, head: pr.head.sha });
    core.info(`Turned auto-merge back on for PR #${number}.`);
  } catch (error) {
    core.warning(`PR #${number}: auto-merge could not be turned back on: ${error.message}`);
  }
}

/** Turns auto-merge back on once per head when automation clears the conflicts label of an open, ready PR that a bot last removed from the merge queue. */
async function requeueAfterConflict({ github, context, core }) {
  const { label, pull_request: { number } } = context.payload;
  if (label?.name !== CONFLICTS_LABEL.name) return;
  const issue = { ...context.repo, issue_number: number };
  const { data: pr } = await github.rest.pulls.get({ ...context.repo, pull_number: number });
  if (pr.state !== 'open' || pr.draft || pr.auto_merge || pr.labels.some(({ name }) => isBlockedLabel(name) || STATE_LABELS.includes(name))) return;
  if (!(await botRemovedLast({ github, issue }))) return;
  const prefix = `<!-- queue-requeue ${pr.head.sha}`;
  const comments = await github.paginate(github.rest.issues.listComments, { ...issue, per_page: 100 });
  if (comments.some(({ user, body }) => user?.type === 'Bot' && body?.includes(prefix))) return;
  const reason = await retry({ github, context, core, pr, issue, mark: `${prefix} ${context.runId} -->`, note: 'as a rebase cleared its merge conflict' });
  if (reason) core.warning(`PR #${number}: ${reason}`);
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

module.exports = { raise, requeue, requeueAfterConflict, alertMissingStatuses, RELEASE_ALERT, QUEUE_ALERT, MISSING_ALERT };
