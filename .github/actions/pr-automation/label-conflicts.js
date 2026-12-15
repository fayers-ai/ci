const { BLOCKED_LABEL, CHANGES_REQUESTED_LABEL, PENDING_APPROVAL_LABEL, AGENT_APPROVED_LABEL, removeLabel, labelledByBot, blockedLabel, syncLabel } = require('./label-pr.js');
const { PENDING_MERGE_QUEUE_LABEL } = require('./queue/queue-label.js');
const { REVIEWS, writerReviews, changesRequested } = require('./sync-project-status.js');
const { syncUnblocked, UNBLOCKED_CONTEXT } = require('../blocked/blocked.js');

const CONFLICTS_LABEL = blockedLabel('conflicts', 'Merge conflicts with the base branch');
const CHECKS_LABEL = blockedLabel('checks', 'A required check failed');
const DEPENDENCIES_LABEL = blockedLabel('dependencies', 'Open dependencies');
const STATE_LABELS = [CHECKS_LABEL, CONFLICTS_LABEL, CHANGES_REQUESTED_LABEL, PENDING_APPROVAL_LABEL].map(({ name }) => name);
/** Labels cleared when a PR closes. approved:agent and pending:merge-queue are no state labels for the requeue and recheck rules. */
const CLOSED_CLEARED_LABELS = [...STATE_LABELS, AGENT_APPROVED_LABEL.name, PENDING_MERGE_QUEUE_LABEL.name];
const MERGEABLE_ATTEMPTS = 5;
const MERGEABLE_DELAY_MS = 3000;
const FAILED_CONCLUSIONS = ['failure', 'timed_out'];
const FAILED_STATES = ['failure', 'error'];

const GET_PR = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) { pullRequest(number: $number) { reviewDecision ${REVIEWS} mergeable labels(first: 50) { nodes { name } } } }
}`;

async function fetchPr(github, context, number, delay) {
  for (let attempt = 1; ; attempt++) {
    const { pullRequest } = (await github.graphql(GET_PR, { ...context.repo, number })).repository;
    if (pullRequest.mergeable !== 'UNKNOWN' || attempt === MERGEABLE_ATTEMPTS) {
      return pullRequest;
    }
    await delay(MERGEABLE_DELAY_MS);
  }
}

async function requiredCheckFailed(github, repo, { head, base }, rulesCache = new Map()) {
  if (!rulesCache.has(base.ref)) rulesCache.set(base.ref, github.paginate(github.rest.repos.getBranchRules, { ...repo, branch: base.ref, per_page: 100 }));
  const rules = await rulesCache.get(base.ref);
  const required = rules.filter(({ type }) => type === 'required_status_checks').flatMap(({ parameters }) => parameters.required_status_checks.map(({ context }) => context));
  const runs = required.length ? await github.paginate(github.rest.checks.listForRef, { ...repo, ref: head.sha, per_page: 100 }) : [];
  const newest = new Map();
  for (const run of runs.filter(({ name }) => required.includes(name))) {
    if (!newest.has(run.name) || run.started_at > newest.get(run.name).started_at) {
      newest.set(run.name, run);
    }
  }
  if ([...newest.values()].some(({ conclusion }) => FAILED_CONCLUSIONS.includes(conclusion))) {
    return true;
  }
  const statuses = required.length ? (await github.rest.repos.getCombinedStatusForRef({ ...repo, ref: head.sha })).data.statuses : [];
  return statuses.some(({ context, state }) => context !== UNBLOCKED_CONTEXT && required.includes(context) && FAILED_STATES.includes(state));
}

function clearsBlock(pr, failed) {
  return pr.mergeable === 'MERGEABLE' && !failed && !changesRequested(pr, writerReviews(pr));
}

async function labelConflicts({ github, removeClient = github, context, core, syncStatus = true, delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }) {
  const { payload, repo, ref } = context;
  const headSha = (payload.workflow_run ?? payload.check_run)?.head_sha;
  const prs = payload.pull_request
    ? [payload.pull_request]
    : (await github.paginate(github.rest.pulls.list, { ...repo, state: 'open', base: ref.replace('refs/heads/', ''), per_page: 100 })).filter((pr) => (!headSha || pr.head.sha === headSha) && (context.eventName !== 'schedule' || pr.labels.some(({ name }) => name === CONFLICTS_LABEL.name)));

  const rulesCache = new Map();
  const eventsCache = new Map();
  for (const listed of prs) {
    const { number } = listed;
    const pr = await fetchPr(github, context, number, delay);
    if (pr.mergeable === 'UNKNOWN' && context.eventName === 'schedule') continue;
    const names = pr.labels.nodes.map(({ name }) => name);
    const target = { ...repo, issue_number: number };
    const failed = await requiredCheckFailed(github, repo, listed, rulesCache);

    if (pr.mergeable !== 'UNKNOWN') {
      await syncLabel({ github, removeClient, core, target, names, label: CONFLICTS_LABEL, active: pr.mergeable === 'CONFLICTING', eventsCache });
    }
    await syncLabel({ github, removeClient, core, target, names, label: CHECKS_LABEL, active: failed, eventsCache });
    if (names.includes(BLOCKED_LABEL.name) && clearsBlock(pr, failed) && await labelledByBot(github, target, BLOCKED_LABEL.name, eventsCache) && !names.includes(DEPENDENCIES_LABEL.name)) {
      await removeLabel(removeClient, core, target, BLOCKED_LABEL.name);
    }
    if (syncStatus) {
      await syncUnblocked({ github, repo, number });
    }
  }
}

async function clearStateLabels({ removeClient, context, core }) {
  const { number, labels } = context.payload.pull_request;
  for (const { name } of labels.filter(({ name }) => CLOSED_CLEARED_LABELS.includes(name))) {
    await removeLabel(removeClient, core, { ...context.repo, issue_number: number }, name);
  }
}

module.exports = { labelConflicts, clearStateLabels, CONFLICTS_LABEL, STATE_LABELS, CLOSED_CLEARED_LABELS, DEPENDENCIES_LABEL, fetchPr, requiredCheckFailed, clearsBlock };
