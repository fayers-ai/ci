const crypto = require('node:crypto');
const { WEBHOOK_ACTIONS, BOT_ONLY_ACTIONS, COPILOT_REVIEWER, RECONCILE_WORKFLOW, COPILOT_REVIEW_WORKFLOW, BOT_LOGIN, DISPATCH_ACTIONS, FAILED_CHECK_RUN_CONCLUSIONS, BOT_STATE_LABELS, BOT_LABEL_EVENTS, MERGEABLE_PR_ACTIONS } = require('../.github/scripts/constants');
const { PR_EVENT_PATH } = require('../.github/actions/pr-event/pr-event.js');

const verifySignature = (secret, rawBody, header) => {
  if (!secret || typeof header !== 'string' || !/^sha256=[0-9a-f]{64}$/.test(header)) return false;
  const expected = Buffer.from(`sha256=${crypto.createHmac('sha256', secret).update(rawBody).digest('hex')}`);
  const given = Buffer.from(header);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
};

const prNumberOf = (payload) => {
  if (payload.pull_request) return String(payload.pull_request.number);
  if (payload.issue?.pull_request) return String(payload.issue.number);
  return '';
};

/** The PR number of a merge group, from its `gh-readonly-queue/<base>/pr-<number>-<sha>` head ref. */
const mergeGroupNumber = (payload) => payload.merge_group?.head_ref?.match(/\/pr-(\d+)-[0-9a-f]+$/)?.[1] ?? '';

/** Whether a workflow run is one the automate job relays: a completed CI run of a pull_request that was not cancelled. */
/** Whether a workflow run is a finished Copilot review that was not cancelled, as the automate job skips cancelled runs. */
const copilotReviewed = (run) => run?.name === COPILOT_REVIEW_WORKFLOW && run.conclusion !== 'cancelled';

const reconciles = (run) => run?.name === RECONCILE_WORKFLOW && run.path !== PR_EVENT_PATH && run.event === 'pull_request' && run.conclusion !== 'cancelled';

/**
 * The events the workflows filter out before the pipeline: see WEBHOOK_ACTIONS, RECONCILE_WORKFLOW, DISPATCH_ACTIONS,
 * FAILED_CHECK_RUN_CONCLUSIONS and BOT_STATE_LABELS. A comment on an issue that is not a PR, which the automate job
 * skips, and a comment from the bot itself are dropped too, and a push counts only on the default branch.
 */
/** Whether a push is to the default branch, which is the only push project-automation.yml runs on. */
const toDefaultBranch = (payload) => !payload.deleted && payload.ref === `refs/heads/${payload.repository?.default_branch}`;

/** Copilot posts its review and then writes its overview into the body, which can reach the App only as an edit. */
const copilotReviewEdit = (event, payload) => event === 'pull_request_review' && payload.action === 'edited' && payload.review?.user?.login === COPILOT_REVIEWER;

/** A bot's label change the pipeline need not see: any label the receiver itself changed but a tier label or blocked:conflicts, and a state label from any bot. */
const skippedLabelEvent = (payload) => {
  if (payload.action !== 'labeled' && payload.action !== 'unlabeled') return false;
  if (payload.sender?.login === BOT_LOGIN && !BOT_LABEL_EVENTS.includes(payload.label?.name)) return true;
  return payload.sender?.type === 'Bot' && BOT_STATE_LABELS.includes(payload.label?.name);
};

const skipped = (event, payload) => {
  if (event === 'push') return !toDefaultBranch(payload);
  if (copilotReviewEdit(event, payload)) return false;
  if (Object.hasOwn(BOT_ONLY_ACTIONS, event)) return !BOT_ONLY_ACTIONS[event].includes(payload.action) || payload.sender?.login === BOT_LOGIN;
  if (!Object.hasOwn(WEBHOOK_ACTIONS, event) || !WEBHOOK_ACTIONS[event].includes(payload.action)) return true;
  if (event === 'issue_comment') return !payload.issue?.pull_request || payload.sender?.login === BOT_LOGIN;
  if (event === 'check_run') return !FAILED_CHECK_RUN_CONCLUSIONS.includes(payload.check_run?.conclusion);
  if (event === 'workflow_run') return !reconciles(payload.workflow_run) && !copilotReviewed(payload.workflow_run);
  if (event === 'repository_dispatch') return !DISPATCH_ACTIONS.includes(payload.action);
  return event === 'pull_request' && skippedLabelEvent(payload);
};

/**
 * The `pipeline.js` arguments of a webhook, or undefined for an event the workflows filter out. A CI run becomes its PR's
 * reconcile event, as the pr-event action relays it. Its PR number comes from the run here, and `relayJob` finds it live.
 */
const toPipelineArgs = (event, payload) => {
  if (skipped(event, payload)) return undefined;
  const runPr = String(payload.workflow_run?.pull_requests?.[0]?.number ?? '');
  if (event === 'workflow_run' && reconciles(payload.workflow_run)) return { eventName: event, payload, inputs: { eventName: 'pull_request', eventAction: 'reconcile', prNumber: runPr } };
  if (event === 'workflow_run') return { eventName: event, payload, inputs: { eventName: event, eventAction: payload.action, prNumber: runPr } };
  const eventAction = payload.action || '';
  return { eventName: event, payload, inputs: { eventName: event, eventAction, prNumber: prNumberOf(payload) } };
};

const queueKey = (event, payload) => {
  const repo = payload.repository?.full_name;
  const number = prNumberOf(payload) || (payload.check_run ?? payload.workflow_run)?.pull_requests?.[0]?.number || mergeGroupNumber(payload);
  if (number) return `${repo}#pr-${number}`;
  const sha = (payload.check_run ?? payload.workflow_run ?? payload.merge_group)?.head_sha;
  if (sha) return `${repo}#sha-${sha}`;
  if (event === 'repository_dispatch') return `${repo}#dispatch-${payload.action}`;
  if (event === 'push') return `${repo}#push`;
  return `${repo}#issue-${payload.issue?.number ?? ''}`;
};

/** The coalesce token of an event. A pull_request action in MERGEABLE_PR_ACTIONS shares one token, so a burst of them on one PR runs once, with the steps of every event in it. */
const coalesceToken = (event, payload) =>
  event === 'pull_request' && MERGEABLE_PR_ACTIONS.includes(payload.action)
    ? 'pull_request|live'
    : [
    event,
    payload.action,
    payload.label?.name,
    payload.requested_reviewer?.login ?? payload.requested_team?.slug,
    payload.check_run && `${payload.check_run.name}:${payload.check_run.conclusion}`,
    payload.merge_group?.head_sha,
    payload.workflow_run?.name,
  ]
    .map((part) => part ?? '')
    .join('|');

module.exports = { verifySignature, toPipelineArgs, queueKey, coalesceToken };
