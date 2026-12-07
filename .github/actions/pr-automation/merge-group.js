const { setUnblocked, isBlockedLabel, UNBLOCKED_CONTEXT } = require('../blocked/blocked.js');
const { TIERS } = require('./tiers.js');
const { ENABLE_AUTO_MERGE } = require('./auto-merge.js');

const PR_ONLY_CHECKS = ['pr-template-check', 'check-dependencies', 'codeowner-review'];
const UP_TO_DATE_CONTEXT = 'up-to-date';
const QUEUE_REF = /^refs\/heads\/gh-readonly-queue\/.+\/pr-(\d+)-[0-9a-f]+$/;
const GET_QUEUE_STATE = 'query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { pullRequest(number: $number) { id headRefOid isInMergeQueue mergeQueueEntry { enqueuedAt } autoMergeRequest { enabledAt } labels(first: 100) { nodes { name } } } } }';

const isPrOnly = (context) => PR_ONLY_CHECKS.some((name) => context === name || context.endsWith(` / ${name}`));

function checkRunState({ status, conclusion }) {
  if (status !== 'completed') return 'pending';
  return ['success', 'neutral', 'skipped'].includes(conclusion) ? 'success' : 'failure';
}

async function prHeadState(github, repo, sha, context) {
  const statuses = await github.paginate(github.rest.repos.listCommitStatusesForRef, { ...repo, ref: sha, per_page: 100 });
  const status = statuses.sort((a, b) => b.id - a.id).find((status) => status.context === context);
  if (status) return status.state === 'error' ? 'failure' : status.state;
  const runs = await github.paginate(github.rest.checks.listForRef, { ...repo, ref: sha, check_name: context, per_page: 100 });
  const latest = runs.sort((a, b) => b.id - a.id)[0];
  return latest ? checkRunState(latest) : 'failure';
}

async function passMergeGroup({ github, context, core }) {
  const { head_ref: headRef, head_sha: sha } = context.payload.merge_group;
  const number = Number(QUEUE_REF.exec(headRef)?.[1]);
  if (!number) {
    await github.rest.repos.createCommitStatus({ ...context.repo, sha, context: UNBLOCKED_CONTEXT, state: 'failure', description: `No PR number in ${headRef}` });
    return;
  }
  const { data: pr } = await github.rest.pulls.get({ ...context.repo, pull_number: number });
  const rules = await github.paginate(github.rest.repos.getBranchRules, { ...context.repo, branch: pr.base.ref, per_page: 100 });
  const required = rules.filter(({ type }) => type === 'required_status_checks').flatMap(({ parameters }) => parameters.required_status_checks.map(({ context }) => context));
  const states = [];
  for (const name of new Set(required.filter(isPrOnly))) states.push([name, await prHeadState(github, context.repo, pr.head.sha, name)]);
  if (required.includes(UP_TO_DATE_CONTEXT)) states.push([UP_TO_DATE_CONTEXT, 'success']);
  for (const [name, state] of states) {
    await github.rest.repos.createCommitStatus({ ...context.repo, sha, context: name, state, description: `Copied from PR #${number}` });
  }
  await setUnblocked({ github, repo: context.repo, sha, names: pr.labels.map(({ name }) => name), blockedState: 'failure' });
  core.info(`Copied the PR-only checks of PR #${number} to merge group ${sha}`);
}

/** Removes the PR from the merge queue, and with disableAutoMerge turns off auto-merge while it waits to enter it. Without a label, it acts only when the PR has a blocked label. With requeue it turns auto-merge back on after removing an unblocked PR, so the PR queues again under fresh checks. A label event from before the PR entered the queue leaves it queued. */
async function dequeue(github, core, { owner, repo, issue_number: number }, label, disableAutoMerge = false, requeue = false, eventAt = undefined) {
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
    if (requeue && pr.autoMergeRequest && !pr.labels.nodes.some(({ name }) => isBlockedLabel(name))) {
      await github.graphql(ENABLE_AUTO_MERGE, { id: pr.id, head: pr.headRefOid }).catch((error) => core.warning(`Could not turn auto-merge back on for PR #${number}: ${error.message}`));
    }
  } else if (disableAutoMerge && pr.autoMergeRequest) {
    await github.graphql('mutation($id: ID!) { disablePullRequestAutoMerge(input: { pullRequestId: $id }) { clientMutationId } }', { id: pr.id });
    core.info(`Turned off auto-merge for PR #${number}: it has the ${blocker} label`);
  }
}

async function dequeueBlocked({ github, context, core }) {
  const { pull_request: pr, issue, action, label, event_at: eventAt } = context.payload;
  const tierChange = ['labeled', 'unlabeled'].includes(action) && Object.hasOwn(TIERS, label?.name ?? '');
  await dequeue(github, core, { ...context.repo, issue_number: (pr ?? issue).number }, tierChange ? label.name : undefined, action === 'labeled' && isBlockedLabel(label?.name ?? ''), tierChange, eventAt);
}

module.exports = { passMergeGroup, dequeueBlocked, dequeue };
