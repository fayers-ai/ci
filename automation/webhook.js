const crypto = require('node:crypto');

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

const toPipelineArgs = (event, payload) => {
  if (!EVENTS.has(event)) return undefined;
  const eventAction = payload.action || '';
  return { eventName: event, payload, inputs: { eventName: event, eventAction, prNumber: prNumberOf(payload) } };
};

const queueKey = (_event, payload) => {
  const repo = payload.repository?.full_name;
  const number = prNumberOf(payload);
  return `${repo}#${number || 'issues'}`;
};

module.exports = { verifySignature, toPipelineArgs, queueKey };
