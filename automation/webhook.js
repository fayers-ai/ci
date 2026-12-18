const crypto = require('node:crypto');
const { FAILED_CHECK_RUN_CONCLUSIONS, BOT_STATE_LABELS } = require('../.github/scripts/constants');

const EVENTS = new Set(['pull_request', 'pull_request_review', 'pull_request_review_comment', 'issue_comment', 'issues', 'check_run']);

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

/** The events the workflows filter out before the pipeline runs: see FAILED_CHECK_RUN_CONCLUSIONS and BOT_STATE_LABELS. */
const skipped = (event, payload) => {
  if (event === 'check_run') return payload.action !== 'completed' || !FAILED_CHECK_RUN_CONCLUSIONS.includes(payload.check_run?.conclusion);
  const labelEvent = payload.action === 'labeled' || payload.action === 'unlabeled';
  return event === 'pull_request' && labelEvent && payload.sender?.type === 'Bot' && BOT_STATE_LABELS.includes(payload.label?.name);
};

const toPipelineArgs = (event, payload) => {
  if (!EVENTS.has(event)) return undefined;
  if (skipped(event, payload)) return undefined;
  const eventAction = payload.action || '';
  return { eventName: event, payload, inputs: { eventName: event, eventAction, prNumber: prNumberOf(payload) } };
};

const queueKey = (_event, payload) => {
  const repo = payload.repository?.full_name;
  const number = prNumberOf(payload) || payload.check_run?.pull_requests?.[0]?.number;
  if (number) return `${repo}#pr-${number}`;
  if (payload.check_run) return `${repo}#sha-${payload.check_run.head_sha}`;
  return `${repo}#issue-${payload.issue?.number ?? ''}`;
};

const coalesceToken = (event, payload) =>
  [
    event,
    payload.action,
    payload.label?.name,
    payload.requested_reviewer?.login ?? payload.requested_team?.slug,
    payload.check_run && `${payload.check_run.name}:${payload.check_run.conclusion}`,
  ]
    .map((part) => part ?? '')
    .join('|');

module.exports = { verifySignature, toPipelineArgs, queueKey, coalesceToken };
