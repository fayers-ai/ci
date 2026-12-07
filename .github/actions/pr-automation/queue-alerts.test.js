const test = require('node:test');
const assert = require('node:assert/strict');
const { raise, requeue, clearRequeue, alertMissingStatuses, RELEASE_ALERT, QUEUE_ALERT, MISSING_ALERT } = require('./queue-alerts.js');

const repo = { owner: 'o', repo: 'r' };
const core = { info: () => {}, warning: () => {} };

function client({ issues = [], comments = [], prs = [], statuses = {}, runs = {}, commits = {}, required = [], pulls = [], graphql } = {}) {
  const calls = [];
  const github = {
    paginate: async (endpoint, options) => ({
      issues: () => issues,
      comments: () => comments.filter(({ issue }) => issue === options.issue_number),
      prs: () => prs,
      statuses: () => statuses[options.ref] ?? [],
      runs: () => runs[options.ref] ?? [],
      rules: () => [{ type: 'required_status_checks', parameters: { required_status_checks: required.map((context) => ({ context })) } }],
    })[endpoint](),
    graphql: graphql ?? (async (_query, variables) => calls.push(['graphql', variables.id])),
    rest: {
      issues: {
        listForRepo: 'issues',
        listComments: 'comments',
        create: async ({ title, body }) => calls.push(['create', title, body]),
        createComment: async ({ issue_number: number, body }) => calls.push(['comment', number, body]),
        addLabels: async ({ labels }) => calls.push(['label', ...labels]),
        removeLabel: async ({ name }) => calls.push(['unlabel', name]),
      },
      pulls: { list: 'prs', get: async () => ({ data: pulls.length > 1 ? pulls.shift() : pulls[0] }) },
      repos: {
        listCommitStatusesForRef: 'statuses',
        getBranchRules: 'rules',
        getCommit: async ({ ref }) => ({ data: { commit: { committer: { date: commits[ref] } } } }),
      },
      checks: { listForRef: 'runs' },
    },
  };
  return { github, calls };
}

test('raise opens one alert issue, then comments once per marker', async () => {
  const fresh = client();
  await raise({ github: fresh.github, repo, title: 'T', marker: 'm1', body: 'b' });
  assert.deepEqual(fresh.calls, [['create', 'T', 'b\n\n<!-- m1 -->']]);

  const issues = [{ number: 5, title: 'T', body: 'x\n\n<!-- m1 -->' }, { number: 6, title: 'T', pull_request: {} }];
  const open = client({ issues, comments: [{ issue: 5, body: '<!-- m2 -->' }] });
  for (const marker of ['m1', 'm2', 'm3']) await raise({ github: open.github, repo, title: 'T', marker, body: 'b' });
  assert.deepEqual(open.calls, [['comment', 5, 'b\n\n<!-- m3 -->']]);
});

const releasePr = (labels, extra = {}) => ({ number: 7, node_id: 'PR_7', state: 'open', head: { sha: 'abc' }, labels: labels.map((name) => ({ name })), ...extra });
const queued = (pr, options = {}) => client({ pulls: [pr], ...options });
const dequeued = (pr, reason = 'failed_checks') => ({ repo, payload: { action: 'dequeued', reason, pull_request: pr } });

test('a release PR that leaves the merge queue gets auto-merge back once, then an alert', async () => {
  const first = queued(releasePr(['autorelease: pending']));
  await requeue({ github: first.github, context: dequeued(releasePr(['autorelease: pending'])), core });
  assert.deepEqual(first.calls, [['label', 'queue:requeued'], ['graphql', 'PR_7']]);

  const again = queued(releasePr(['autorelease: pending', 'queue:requeued']));
  await requeue({ github: again.github, context: dequeued(releasePr(['autorelease: pending', 'queue:requeued'])), core });
  assert.deepEqual(again.calls.map(([kind, title]) => [kind, title]), [['create', RELEASE_ALERT]]);
  assert.match(again.calls[0][2], /#7/);
});

test('a new head on a retried release PR clears the mark, so the new head gets a retry', async () => {
  const moved = client();
  const pr = releasePr(['autorelease: pending', 'queue:requeued'], { head: { sha: 'new' } });
  await clearRequeue({ github: moved.github, context: { repo, payload: { action: 'synchronize', pull_request: pr } } });
  assert.deepEqual(moved.calls, [['unlabel', 'queue:requeued']]);

  const unmarked = client();
  await clearRequeue({ github: unmarked.github, context: { repo, payload: { action: 'synchronize', pull_request: releasePr(['autorelease: pending']) } } });
  assert.deepEqual(unmarked.calls, []);
});

test('a release PR retries after failed or timed out checks, in any case', async () => {
  for (const reason of ['FAILED_CHECKS', 'checks_timed_out']) {
    const { github, calls } = queued(releasePr(['autorelease: pending']));
    await requeue({ github, context: dequeued(releasePr(['autorelease: pending']), reason), core });
    assert.deepEqual(calls, [['label', 'queue:requeued'], ['graphql', 'PR_7']], reason);
  }
});

test('a release PR that left the queue for any other reason is left alone', async () => {
  for (const reason of ['manual', 'MERGED', 'merge_conflict', null]) {
    const { github, calls } = queued(releasePr(['autorelease: pending']));
    await requeue({ github, context: dequeued(releasePr(['autorelease: pending']), reason), core });
    assert.deepEqual(calls, [], String(reason));
  }
});

test('a release PR alerts when auto-merge cannot be turned back on', async () => {
  const { github, calls } = queued(releasePr(['autorelease: pending']), { graphql: async () => { throw new Error('nope'); } });
  await requeue({ github, context: dequeued(releasePr(['autorelease: pending'])), core });
  assert.deepEqual(calls.map(([kind]) => kind), ['label', 'create']);
  assert.match(calls[1][2], /nope/);
});

test('any other PR that leaves the merge queue gets auto-merge back once per head, then an alert', async () => {
  const first = queued(releasePr(['review:agent']));
  await requeue({ github: first.github, context: dequeued(releasePr(['review:agent'])), core });
  assert.deepEqual(first.calls, [['label', 'queue:requeued'], ['graphql', 'PR_7']]);

  const again = queued(releasePr(['review:agent', 'queue:requeued']));
  await requeue({ github: again.github, context: dequeued(releasePr(['review:agent', 'queue:requeued'])), core });
  assert.deepEqual(again.calls.map(([kind, title]) => [kind, title]), [['create', QUEUE_ALERT]]);
  assert.match(again.calls[0][2], /#7/);
});

test('a dequeued PR that is now merged, closed, blocked, draft, conflicting or on a new head is left alone', async () => {
  for (const live of [
    releasePr(['autorelease: pending'], { state: 'closed', merged: true }),
    releasePr(['autorelease: pending', 'blocked:checks']),
    releasePr(['area', 'blocked:changes-requested']),
    releasePr(['area'], { draft: true }),
    releasePr(['area'], { mergeable: false }),
    releasePr(['area'], { head: { sha: 'new' } }),
  ]) {
    const { github, calls } = queued(live);
    await requeue({ github, context: dequeued(releasePr(['area'])), core });
    assert.deepEqual(calls, [], JSON.stringify(live));
  }
});

test('a retry turns auto-merge on only for the dequeued head, and drops its mark when the head moved meanwhile', async () => {
  const heads = [];
  const graphql = async (_query, { head }) => heads.push(head);
  const moved = queued(releasePr(['area']), { graphql });
  moved.github.rest.pulls.get = async () => ({ data: releasePr(['area'], { head: { sha: heads.length ? 'new' : 'abc' } }) });
  await requeue({ github: moved.github, context: dequeued(releasePr(['area'])), core });
  assert.deepEqual(heads, ['abc']);
  assert.deepEqual(moved.calls, [['label', 'queue:requeued'], ['unlabel', 'queue:requeued']]);

  const refused = queued(releasePr(['area']), { graphql: async () => { throw new Error('head moved'); } });
  refused.github.rest.pulls.get = async () => ({ data: releasePr(['area'], { head: { sha: refused.calls.length ? 'new' : 'abc' } }) });
  await requeue({ github: refused.github, context: dequeued(releasePr(['area'])), core });
  assert.deepEqual(refused.calls, [['label', 'queue:requeued'], ['unlabel', 'queue:requeued']]);
});

test('the old autorelease: requeued mark counts as a retry, and a new head clears it', async () => {
  const old = releasePr(['autorelease: pending', 'autorelease: requeued']);
  const again = queued(old);
  await requeue({ github: again.github, context: dequeued(old), core });
  assert.deepEqual(again.calls.map(([kind, title]) => [kind, title]), [['create', RELEASE_ALERT]]);

  const moved = client();
  await clearRequeue({ github: moved.github, context: { repo, payload: { action: 'synchronize', pull_request: old } } });
  assert.deepEqual(moved.calls, [['unlabel', 'autorelease: requeued']]);
});

const HOUR = 60 * 60 * 1000;
const now = Date.parse('2026-12-04T12:00:00Z');
const ago = (ms) => new Date(now - ms).toISOString();
const autoPr = (number, sha, extra = {}) => ({ number, draft: false, auto_merge: {}, created_at: ago(3 * HOUR), base: { ref: 'main' }, head: { sha }, ...extra });

test('an auto-merge PR missing a required status for over an hour raises one alert per status', async () => {
  const { github, calls } = client({
    required: ['test', 'pr-template-check', 'codeowner-review'],
    prs: [autoPr(1, 'old'), autoPr(2, 'new'), autoPr(3, 'off', { auto_merge: null }), autoPr(4, 'draft', { draft: true })],
    statuses: { old: [{ context: 'codeowner-review', created_at: ago(2 * HOUR) }], new: [{ context: 'codeowner-review', created_at: ago(HOUR / 2) }] },
    runs: { old: [{ name: 'test', started_at: ago(2 * HOUR) }], new: [{ name: 'test', started_at: ago(HOUR / 2) }] },
  });
  await alertMissingStatuses({ github, context: { repo }, core, now });
  assert.deepEqual(calls.map(([kind, title]) => [kind, title]), [['create', MISSING_ALERT]]);
  assert.match(calls[0][2], /#1 .*`pr-template-check`/);
  assert.match(calls[0][2], /<!-- missing-status pr-1 old pr-template-check -->/);
});

test('an auto-merge PR with no statuses yet counts from its head commit, not from when it opened', async () => {
  for (const [committed, alerts] of [[ago(2 * HOUR), 1], [ago(HOUR / 2), 0]]) {
    const { github, calls } = client({ required: ['test'], prs: [autoPr(1, 'sha', { created_at: ago(30 * HOUR), updated_at: ago(30 * HOUR) })], commits: { sha: committed } });
    await alertMissingStatuses({ github, context: { repo }, core, now });
    assert.equal(calls.length, alerts);
  }
});
