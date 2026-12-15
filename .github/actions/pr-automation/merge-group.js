const { setUnblocked, isBlockedLabel, UNBLOCKED_CONTEXT } = require('../blocked/blocked.js');
const { TIERS } = require('./tiers.js');

const PR_ONLY_CHECKS = ['pr-template-check', 'check-dependencies', 'codeowner-review'];
const MAX_RATE_LIMIT_WAIT_MS = 1800000;
const PENDING_READS = 12;
const PENDING_WAIT_MS = 5000;
const UP_TO_DATE_CONTEXT = 'up-to-date';
const QUEUE_REF = /^refs\/heads\/gh-readonly-queue\/.+\/pr-(\d+)-[0-9a-f]+$/;
const GET_QUEUE_STATE = 'query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { pullRequest(number: $number) { id isInMergeQueue mergeQueueEntry { enqueuedAt } autoMergeRequest { enabledAt } labels(first: 100) { nodes { name } } } } }';

const isPrOnly = (context) => PR_ONLY_CHECKS.some((name) => context === name || context.endsWith(` / ${name}`));

function checkRunState({ status, conclusion }) {
  if (status !== 'completed') return 'pending';
  return ['success', 'neutral', 'skipped'].includes(conclusion) ? 'success' : 'failure';
}

async function prHeadStates(github, repo, sha, names, retry) {
  const statuses = await retry(() => github.paginate(github.rest.repos.listCommitStatusesForRef, { ...repo, ref: sha, per_page: 100 }));
  statuses.sort((a, b) => b.id - a.id);
  const states = new Map();
  for (const name of names) {
    const status = statuses.find((status) => status.context === name);
    if (status) states.set(name, status.state === 'error' ? 'failure' : status.state);
  }
  if (states.size === names.length) return states;
  const runs = await retry(() => github.paginate(github.rest.checks.listForRef, { ...repo, ref: sha, per_page: 100 }));
  runs.sort((a, b) => b.id - a.id);
  for (const name of names) {
    if (states.has(name)) continue;
    const latest = runs.find((run) => run.name === name);
    states.set(name, latest ? checkRunState(latest) : 'failure');
  }
  return states;
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function settledHeadStates(github, repo, sha, names, delay, retry) {
  const settled = new Map();
  let open = names;
  for (let attempt = 0; open.length; attempt++) {
    for (const [name, state] of await prHeadStates(github, repo, sha, open, retry)) settled.set(name, state);
    open = open.filter((name) => settled.get(name) === 'pending');
    if (attempt === PENDING_READS) break;
    if (open.length) await delay(PENDING_WAIT_MS);
  }
  return names.map((name) => [name, settled.get(name)]);
}

const isRateLimited = (error) => error.status === 429 || (error.status === 403 && /rate limit/i.test(error.message));

function rateLimitWaitMs(error) {
  const headers = error.response?.headers ?? {};
  const after = Number(headers['retry-after']);
  const reset = Number(headers['x-ratelimit-reset']) - Date.now() / 1000 + 1;
  return (after > 0 ? after : reset > 0 ? reset : 60) * 1000;
}

/** Retries a read that hits a rate limit after the wait it names, and fails once the waits would pass the cap, which is under the merge queue's check timeout. */
function rateLimitRetry(delay) {
  let waited = 0;
  return async (read) => {
    for (;;) {
      try {
        return await read();
      } catch (error) {
        const ms = isRateLimited(error) ? rateLimitWaitMs(error) : Infinity;
        if (waited + ms > MAX_RATE_LIMIT_WAIT_MS) throw error;
        waited += ms;
        await delay(ms);
      }
    }
  };
}

async function passMergeGroup({ github, removeClient = github, context, core, delay = wait }) {
  const retry = rateLimitRetry(delay);
  const { head_ref: headRef, head_sha: sha } = context.payload.merge_group;
  const number = Number(QUEUE_REF.exec(headRef)?.[1]);
  if (!number) {
    await github.rest.repos.createCommitStatus({ ...context.repo, sha, context: UNBLOCKED_CONTEXT, state: 'failure', description: `No PR number in ${headRef}` });
    return;
  }
  const { data: pr } = await retry(() => github.rest.pulls.get({ ...context.repo, pull_number: number }));
  const rules = await retry(() => github.paginate(github.rest.repos.getBranchRules, { ...context.repo, branch: pr.base.ref, per_page: 100 }));
  const required = rules.filter(({ type }) => type === 'required_status_checks').flatMap(({ parameters }) => parameters.required_status_checks.map(({ context }) => context));
  const states = [];
  states.push(...await settledHeadStates(github, context.repo, pr.head.sha, [...new Set(required.filter(isPrOnly))], delay, retry));
  if (required.includes(UP_TO_DATE_CONTEXT)) states.push([UP_TO_DATE_CONTEXT, 'success']);
  for (const [name, state] of states) {
    await github.rest.repos.createCommitStatus({ ...context.repo, sha, context: name, state, description: `Copied from PR #${number}` });
  }
  await setUnblocked({ github, repo: context.repo, sha, names: pr.labels.map(({ name }) => name), blockedState: 'failure' });
  await dequeue(removeClient, core, { ...context.repo, issue_number: number });
  core.info(`Copied the PR-only checks of PR #${number} to merge group ${sha}`);
}

/** Removes the PR from the merge queue, and with disableAutoMerge turns off auto-merge while it waits to enter it. Without a label, it acts only when the PR has a blocked label. `requeue` in `queue-alerts.js` turns auto-merge back on once the removal lands. A label event from before the PR entered the queue leaves it queued. */
async function dequeue(github, core, { owner, repo, issue_number: number }, label, disableAutoMerge = false, eventAt = undefined) {
  const { repository: { pullRequest: pr } } = await github.graphql(GET_QUEUE_STATE, { owner, repo, number });
  const blocker = label ?? pr?.labels.nodes.map(({ name }) => name).find(isBlockedLabel);
  if (!pr || !blocker) return;
  if (label && eventAt && pr.mergeQueueEntry && Date.parse(eventAt) < Date.parse(pr.mergeQueueEntry.enqueuedAt)) {
    core.info(`Kept PR #${number} in the merge queue: its ${label} label event came before it entered the queue`);
    return;
  }
  if (pr.isInMergeQueue) {
    await github.graphql('mutation($id: ID!) { dequeuePullRequest(input: { id: $id }) { clientMutationId } }', { id: pr.id });
    core.info(`Removed PR #${number} from the merge queue for its ${blocker} label`);
  } else if (disableAutoMerge && pr.autoMergeRequest) {
    await github.graphql('mutation($id: ID!) { disablePullRequestAutoMerge(input: { pullRequestId: $id }) { clientMutationId } }', { id: pr.id });
    core.info(`Turned off auto-merge for PR #${number}: it has the ${blocker} label`);
  }
}

async function dequeueBlocked({ github, context, core }) {
  const { pull_request: pr, issue, action, label, event_at: eventAt } = context.payload;
  if (!pr && !issue?.pull_request) return;
  const tierChange = ['labeled', 'unlabeled'].includes(action) && Object.hasOwn(TIERS, label?.name ?? '');
  await dequeue(github, core, { ...context.repo, issue_number: (pr ?? issue).number }, tierChange ? label.name : undefined, action === 'labeled' && isBlockedLabel(label?.name ?? ''), eventAt);
}

module.exports = { passMergeGroup, dequeueBlocked, dequeue };
