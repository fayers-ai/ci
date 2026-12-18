const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { verifySignature, toPipelineArgs, queueKey, coalesceToken } = require('./webhook.js');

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

test('toPipelineArgs takes only completed check runs that failed or timed out', () => {
  const run = (action, conclusion) => toPipelineArgs('check_run', { action, check_run: { name: 'ci', conclusion, head_sha: 'abc', pull_requests: [] } });
  assert.equal(run('completed', 'failure').eventName, 'check_run');
  assert.equal(run('completed', 'timed_out').inputs.eventAction, 'completed');
  for (const conclusion of ['success', 'skipped', 'cancelled', 'neutral']) assert.equal(run('completed', conclusion), undefined);
  assert.equal(run('created', null), undefined);
  assert.equal(run('requested_action', 'failure'), undefined);
});

test('toPipelineArgs skips a bot changing a state label, as pr-event.yml does', () => {
  const label = (action, name, type) => toPipelineArgs('pull_request', { action, label: { name }, sender: { type }, pull_request: { number: 3 } });
  assert.equal(label('labeled', 'pending:merge-queue', 'Bot'), undefined);
  assert.equal(label('unlabeled', 'blocked:checks', 'Bot'), undefined);
  assert.equal(label('labeled', 'pending:merge-queue', 'User').inputs.prNumber, '3');
  assert.equal(label('labeled', 'blocked:conflicts', 'Bot').inputs.eventAction, 'labeled');
  assert.equal(label('labeled', 'review:agent', 'Bot').inputs.eventAction, 'labeled');
});

test('toPipelineArgs takes only the actions the workflow triggers take', () => {
  assert.equal(toPipelineArgs('pull_request', { action: 'assigned', pull_request: { number: 1 } }), undefined);
  assert.equal(toPipelineArgs('pull_request', { action: 'synchronize', pull_request: { number: 1 } }).inputs.prNumber, '1');
  assert.equal(toPipelineArgs('pull_request_review', { action: 'edited', pull_request: { number: 1 } }), undefined);
  assert.equal(toPipelineArgs('pull_request_review', { action: 'submitted', pull_request: { number: 1 } }).eventName, 'pull_request_review');
  for (const action of ['edited', 'labeled', 'field_added']) assert.equal(toPipelineArgs('issues', { action, issue: { number: 2 } }), undefined);
  assert.equal(toPipelineArgs('issues', { action: 'status_changed', issue: { number: 2 } }).inputs.eventAction, 'status_changed');
  assert.equal(toPipelineArgs('pull_request_review_comment', { action: 'created', pull_request: { number: 1 } }), undefined);
  assert.equal(toPipelineArgs('constructor', { action: 'created' }), undefined);
});

test('toPipelineArgs returns nothing for an event the pipeline ignores', () => {
  assert.equal(toPipelineArgs('star', { action: 'created' }), undefined);
});

test('queueKey groups the events of one PR, a check run by its PR or else its head commit, and an issue by its number', () => {
  const repository = { full_name: 'o/r' };
  assert.equal(queueKey('pull_request', { repository, pull_request: { number: 7 } }), 'o/r#pr-7');
  assert.equal(queueKey('pull_request_review', { repository, pull_request: { number: 7 } }), 'o/r#pr-7');
  assert.equal(queueKey('check_run', { repository, check_run: { head_sha: 'abc', pull_requests: [{ number: 7 }] } }), 'o/r#pr-7');
  assert.equal(queueKey('check_run', { repository, check_run: { head_sha: 'abc', pull_requests: [] } }), 'o/r#sha-abc');
  assert.equal(queueKey('issues', { repository, issue: { number: 2 } }), 'o/r#issue-2');
});

test('coalesceToken tells apart events that differ in action, label, reviewer or check', () => {
  const tokens = [
    coalesceToken('pull_request', { action: 'labeled', label: { name: 'a' } }),
    coalesceToken('pull_request', { action: 'labeled', label: { name: 'b' } }),
    coalesceToken('pull_request', { action: 'unlabeled', label: { name: 'a' } }),
    coalesceToken('pull_request', { action: 'review_requested', requested_reviewer: { login: 'x' } }),
    coalesceToken('pull_request', { action: 'review_requested', requested_team: { slug: 'x-team' } }),
    coalesceToken('check_run', { action: 'completed', check_run: { name: 'ci', conclusion: 'failure' } }),
    coalesceToken('check_run', { action: 'completed', check_run: { name: 'ci', conclusion: 'success' } }),
    coalesceToken('pull_request', { action: 'synchronize' }),
  ];
  assert.equal(new Set(tokens).size, tokens.length);
  assert.ok(tokens.every((token) => !token.includes('undefined')));
  assert.equal(coalesceToken('pull_request', { action: 'synchronize', after: '1' }), coalesceToken('pull_request', { action: 'synchronize', after: '2' }));
});
