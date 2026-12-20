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
  assert.equal(toPipelineArgs('pull_request_review_comment', { action: 'deleted', pull_request: { number: 1 } }), undefined);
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
    coalesceToken('pull_request', { action: 'unlabeled', label: { name: 'a' } }),
    coalesceToken('pull_request', { action: 'unlabeled', label: { name: 'b' } }),
    coalesceToken('pull_request', { action: 'dequeued', label: { name: 'a' } }),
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

const ciRun = (fields = {}) => ({ name: 'CI', path: '.github/workflows/ci.yml', event: 'pull_request', conclusion: 'success', head_sha: 'abc', head_branch: 'feat', pull_requests: [{ number: 9 }], ...fields });

test('toPipelineArgs turns a completed CI run of a PR into its reconcile event', () => {
  const payload = { action: 'completed', workflow_run: ciRun() };
  const args = toPipelineArgs('workflow_run', payload);
  assert.equal(args.eventName, 'workflow_run');
  assert.equal(args.payload, payload);
  assert.deepEqual(args.inputs, { eventName: 'pull_request', eventAction: 'reconcile', prNumber: '9' });
  assert.equal(toPipelineArgs('workflow_run', { action: 'completed', workflow_run: ciRun({ pull_requests: [] }) }).inputs.prNumber, '');
});

test('toPipelineArgs skips the workflow runs the automate job skips', () => {
  const run = (action, fields) => toPipelineArgs('workflow_run', { action, workflow_run: ciRun(fields) });
  assert.equal(run('requested'), undefined);
  assert.equal(run('completed', { conclusion: 'cancelled' }), undefined);
  for (const event of ['push', 'merge_group']) assert.equal(run('completed', { event }), undefined);
  assert.equal(run('completed', { name: 'Release' }), undefined);
  assert.equal(run('completed', { name: 'PR event' }), undefined);
  assert.equal(run('completed', { path: '.github/workflows/pr-event.yml' }), undefined);
  assert.equal(run('completed', { conclusion: 'failure' }).inputs.eventAction, 'reconcile');
});

test('toPipelineArgs takes a merge group and only the dispatches the automate job runs', () => {
  const group = toPipelineArgs('merge_group', { action: 'checks_requested', merge_group: { head_sha: 'def', head_ref: 'refs/heads/gh-readonly-queue/main/pr-5-abc' } });
  assert.deepEqual(group.inputs, { eventName: 'merge_group', eventAction: 'checks_requested', prNumber: '' });
  assert.equal(toPipelineArgs('merge_group', { action: 'destroyed', merge_group: {} }), undefined);
  for (const action of ['dependencies-recheck', 'threads-recheck']) assert.equal(toPipelineArgs('repository_dispatch', { action }).inputs.eventAction, action);
  assert.equal(toPipelineArgs('repository_dispatch', { action: 'rebase-queue' }), undefined);
  assert.equal(toPipelineArgs('repository_dispatch', { action: 'other' }), undefined);
});

test('queueKey groups a CI run and a merge group with their PR, else by head commit, and a dispatch by its action', () => {
  const repository = { full_name: 'o/r' };
  assert.equal(queueKey('workflow_run', { repository, workflow_run: ciRun() }), 'o/r#pr-9');
  assert.equal(queueKey('workflow_run', { repository, workflow_run: ciRun({ pull_requests: [] }) }), 'o/r#sha-abc');
  assert.equal(queueKey('merge_group', { repository, merge_group: { head_sha: 'def', head_ref: 'refs/heads/gh-readonly-queue/main/pr-5-abc123' } }), 'o/r#pr-5');
  assert.equal(queueKey('merge_group', { repository, merge_group: { head_sha: 'def', head_ref: 'refs/heads/other' } }), 'o/r#sha-def');
  assert.equal(queueKey('repository_dispatch', { repository, action: 'threads-recheck' }), 'o/r#dispatch-threads-recheck');
});

test('coalesceToken keeps merge groups of one PR apart', () => {
  const group = (sha) => coalesceToken('merge_group', { action: 'checks_requested', merge_group: { head_sha: sha } });
  assert.notEqual(group('a'), group('b'));
});

test('toPipelineArgs drops comments on plain issues and the comments of the bot itself', () => {
  const comment = (issue, login) => toPipelineArgs('issue_comment', { action: 'created', issue, sender: { login, type: 'Bot' } });
  assert.equal(comment({ number: 2 }, 'someone'), undefined);
  assert.equal(comment({ number: 2, pull_request: {} }, 'fayers-ai-bot[bot]'), undefined);
  assert.equal(comment({ number: 2, pull_request: {} }, 'fayers-ai-ci[bot]').inputs.prNumber, '2');
});

test('toPipelineArgs takes only a push to the default branch, keyed by repo', () => {
  const repository = { full_name: 'o/r', default_branch: 'main' };
  const push = (ref, deleted = false) => toPipelineArgs('push', { ref, deleted, repository });
  assert.deepEqual(push('refs/heads/main').inputs, { eventName: 'push', eventAction: '', prNumber: '' });
  assert.equal(push('refs/heads/feat'), undefined);
  assert.equal(push('refs/heads/main', true), undefined);
  assert.equal(push('refs/tags/v1'), undefined);
  assert.equal(queueKey('push', { ref: 'refs/heads/main', repository }), 'o/r#push');
});

test('toPipelineArgs takes an edit of a Copilot review, which may be the only delivery of it, and no other review edit', () => {
  const review = (login) => toPipelineArgs('pull_request_review', { action: 'edited', review: { user: { login } }, pull_request: { number: 9 } });
  assert.equal(review('copilot-pull-request-reviewer[bot]').inputs.eventAction, 'edited');
  assert.equal(review('alexfayers'), undefined);
});

test('toPipelineArgs takes thread resolves, unresolves and replies, except the bot\u2019s own replies', () => {
  const args = (event, action, login = 'alexfayers') => toPipelineArgs(event, { action, sender: { login }, pull_request: { number: 4 } });
  assert.equal(args('pull_request_review_thread', 'resolved').inputs.prNumber, '4');
  assert.equal(args('pull_request_review_thread', 'unresolved').inputs.eventAction, 'unresolved');
  assert.equal(args('pull_request_review_comment', 'created').inputs.eventName, 'pull_request_review_comment');
  assert.equal(args('pull_request_review_comment', 'edited'), undefined);
  assert.equal(args('pull_request_review_comment', 'created', 'fayers-ai-bot[bot]'), undefined);
});

test('toPipelineArgs takes a finished Copilot review run as a review workflow event of its PR', () => {
  const run = { name: 'Running Copilot Code Review', path: 'dynamic/agents/copilot-pull-request-reviewer', event: 'dynamic', conclusion: 'success', head_sha: 'abc', pull_requests: [{ number: 5 }] };
  const args = toPipelineArgs('workflow_run', { action: 'completed', workflow_run: run });
  assert.deepEqual(args.inputs, { eventName: 'workflow_run', eventAction: 'completed', prNumber: '5' });
  assert.equal(toPipelineArgs('workflow_run', { action: 'requested', workflow_run: run }), undefined);
});

test('a cancelled Copilot review run is skipped, and CI and Copilot runs of one PR are not coalesced', () => {
  const copilot = (conclusion) => ({ action: 'completed', workflow_run: { name: 'Running Copilot Code Review', event: 'dynamic', conclusion, pull_requests: [{ number: 5 }] } });
  assert.equal(toPipelineArgs('workflow_run', copilot('cancelled')), undefined);
  const ci = { action: 'completed', workflow_run: { name: 'CI', event: 'pull_request', conclusion: 'success', pull_requests: [{ number: 5 }] } };
  assert.notEqual(coalesceToken('workflow_run', copilot('success')), coalesceToken('workflow_run', ci));
  assert.equal(queueKey('workflow_run', { repository: { full_name: 'o/r' }, ...copilot('success') }), queueKey('workflow_run', { repository: { full_name: 'o/r' }, ...ci }));
});

test('the bot changing a label other than a tier label or blocked:conflicts is skipped, and the same change by a person is not', () => {
  const label = (name, login) => toPipelineArgs('pull_request', { action: 'labeled', label: { name }, sender: { login, type: login.endsWith('[bot]') ? 'Bot' : 'User' }, pull_request: { number: 3 } });
  assert.equal(label('ci', 'fayers-ai-bot[bot]'), undefined);
  assert.equal(label('slightly yappy', 'fayers-ai-bot[bot]'), undefined);
  assert.equal(label('review:human', 'fayers-ai-bot[bot]').inputs.eventAction, 'labeled');
  assert.equal(label('blocked:conflicts', 'fayers-ai-bot[bot]').inputs.eventAction, 'labeled');
  assert.equal(label('ci', 'alexfayers').inputs.eventAction, 'labeled');
});

test('mergeable PR actions share one coalesce token and the others keep their own', () => {
  const token = (action, label) => coalesceToken('pull_request', { action, label: label && { name: label } });
  assert.equal(token('labeled', 'a'), token('synchronize'));
  assert.equal(token('opened'), token('edited'));
  for (const action of ['closed', 'reopened', 'enqueued', 'dequeued', 'unlabeled']) assert.notEqual(token(action), token('synchronize'), action);
});
