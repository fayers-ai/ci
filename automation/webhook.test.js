const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { verifySignature, toPipelineArgs, queueKey } = require('./webhook.js');

const sign = (secret, body) => `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`;

test('verifySignature accepts the signature of the raw body', () => {
  assert.equal(verifySignature('s3', '{"a":1}', sign('s3', '{"a":1}')), true);
});

test('verifySignature rejects a wrong, malformed or missing signature', () => {
  assert.equal(verifySignature('s3', '{"a":1}', sign('other', '{"a":1}')), false);
  assert.equal(verifySignature('s3', '{"a":1}', 'sha256=zz'), false);
  assert.equal(verifySignature('s3', '{"a":1}', undefined), false);
  assert.equal(verifySignature('', '{"a":1}', sign('', '{"a":1}')), false);
});

test('toPipelineArgs maps a pull_request webhook', () => {
  const payload = { action: 'labeled', pull_request: { number: 7 } };
  const args = toPipelineArgs('pull_request', payload);
  assert.equal(args.eventName, 'pull_request');
  assert.equal(args.payload, payload);
  assert.equal(args.inputs.eventName, 'pull_request');
  assert.equal(args.inputs.eventAction, 'labeled');
  assert.equal(args.inputs.prNumber, '7');
});

test('toPipelineArgs reads the PR number of a PR comment and leaves it empty for an issue', () => {
  assert.equal(toPipelineArgs('issue_comment', { action: 'created', issue: { number: 4, pull_request: {} } }).inputs.prNumber, '4');
  assert.equal(toPipelineArgs('issues', { action: 'closed', issue: { number: 4 } }).inputs.prNumber, '');
});

test('toPipelineArgs returns nothing for an event the pipeline ignores', () => {
  assert.equal(toPipelineArgs('star', { action: 'created' }), undefined);
});

test('queueKey groups the events of one PR and gives other events no key', () => {
  assert.equal(queueKey('pull_request', { repository: { full_name: 'o/r' }, pull_request: { number: 7 } }), 'o/r#7');
  assert.equal(queueKey('pull_request_review', { repository: { full_name: 'o/r' }, pull_request: { number: 7 } }), 'o/r#7');
  assert.equal(queueKey('issues', { repository: { full_name: 'o/r' }, issue: { number: 2 } }), 'o/r#issues');
});
