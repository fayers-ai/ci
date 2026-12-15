const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { raise, requeue, requeueAfterConflict, alertMissingStatuses, RELEASE_ALERT, QUEUE_ALERT, MISSING_ALERT } = require('./queue-alerts.js');

const repo = { owner: 'o', repo: 'r' };
const core = { info: () => {}, warning: () => {} };

function client({ issues = [], comments = [], prs = [], statuses = {}, runs = {}, commits = {}, required = [], pulls = [], workflowRuns = [], timeline = [], graphql } = {}) {
  const calls = [];
  const github = {
    paginate: async (endpoint, options) => ({
      issues: () => issues,
      comments: () => comments.filter(({ issue }) => issue === options.issue_number),
      prs: () => prs,
      statuses: () => statuses[options.ref] ?? [],
      runs: () => runs[options.ref] ?? [],
      workflowRuns: () => workflowRuns,
      timeline: () => timeline,
      rules: () => [{ type: 'required_status_checks', parameters: { required_status_checks: required.map((context) => ({ context })) } }],
    })[endpoint](),
    graphql: graphql ?? (async (_query, variables) => calls.push(['graphql', variables.id])),
    rest: {
      issues: {
        listForRepo: 'issues',
        listComments: 'comments',
        listEventsForTimeline: 'timeline',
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
      actions: { listWorkflowRunsForRepo: 'workflowRuns' },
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

const releasePr = (labels, extra = {}) => ({ number: 7, node_id: 'PR_7', state: 'open', base: { ref: 'main' }, head: { sha: 'abc' }, mergeable: true, labels: labels.map((name) => ({ name })), ...extra });
const queued = (pr, options = {}) => client({ pulls: [pr], ...options });
const dequeued = (pr, reason = 'failed_checks') => ({ repo, payload: { action: 'dequeued', reason, run_id: 2, pull_request: pr } });
const kinds = (calls) => calls.map(([kind]) => kind);
const BOT = { login: 'bot[bot]', type: 'Bot' };
const marked = (sha, user = BOT, run = 1) => [{ issue: 7, user, body: `<!-- queue-requeue ${sha} ${run} -->` }];

test('a release PR that leaves the merge queue gets auto-merge back once per head, then an alert', async () => {
  const first = queued(releasePr(['autorelease: pending']));
  await requeue({ github: first.github, context: dequeued(releasePr(['autorelease: pending'])), core });
  assert.deepEqual(kinds(first.calls), ['graphql', 'comment']);
  assert.match(first.calls[1][2], /<!-- queue-requeue abc 2 -->/);

  const again = queued(releasePr(['autorelease: pending']), { comments: marked('abc') });
  await requeue({ github: again.github, context: dequeued(releasePr(['autorelease: pending'])), core });
  assert.deepEqual(again.calls.map(([kind, title]) => [kind, title]), [['create', RELEASE_ALERT]]);
  assert.match(again.calls[0][2], /#7/);

  const moved = queued(releasePr(['autorelease: pending']), { comments: marked('old') });
  await requeue({ github: moved.github, context: dequeued(releasePr(['autorelease: pending'])), core });
  assert.deepEqual(kinds(moved.calls), ['graphql', 'comment']);

  const rerun = queued(releasePr(['autorelease: pending']), { comments: marked('abc', BOT, 2) });
  await requeue({ github: rerun.github, context: dequeued(releasePr(['autorelease: pending'])), core });
  assert.deepEqual(rerun.calls, []);
});

test('a retry mark counts only when automation wrote it', async () => {
  const { github, calls } = queued(releasePr(['area']), { comments: marked('abc', { login: 'someone', type: 'User' }) });
  await requeue({ github, context: dequeued(releasePr(['area'])), core });
  assert.deepEqual(kinds(calls), ['graphql', 'comment']);
});

test('a release PR retries after failed or timed out checks, in any case', async () => {
  for (const reason of ['FAILED_CHECKS', 'checks_timed_out']) {
    const { github, calls } = queued(releasePr(['autorelease: pending']));
    await requeue({ github, context: dequeued(releasePr(['autorelease: pending']), reason), core });
    assert.deepEqual(kinds(calls), ['graphql', 'comment'], reason);
  }
});

test('a release PR that left the queue for any other reason is left alone', async () => {
  for (const reason of ['manual', 'MERGED', 'merge_conflict', null]) {
    const { github, calls } = queued(releasePr(['autorelease: pending']));
    await requeue({ github, context: dequeued(releasePr(['autorelease: pending']), reason), core });
    assert.deepEqual(calls, [], String(reason));
  }
});

test('a PR automation took out of the merge queue gets auto-merge back once the removal lands, unless it is blocked or a person removed it', async () => {
  const removedByBot = [queueEvent('added_to_merge_queue', 'me', 'User'), queueEvent('removed_from_merge_queue', 'app[bot]')];
  const requeued = queued(basePr(), { timeline: removedByBot });
  await requeue({ github: requeued.github, context: dequeued(basePr(), 'MANUAL'), core });
  assert.deepEqual(requeued.calls, [['graphql', 'PR_7']]);

  for (const [pr, timeline] of [
    [basePr(), [...removedByBot, queueEvent('removed_from_merge_queue', 'me', 'User')]],
    [basePr(), [...removedByBot, queueEvent('added_to_merge_queue', 'app[bot]')]],
    [basePr(), [queueEvent('added_to_merge_queue', 'me', 'User'), queueEvent('auto_merge_disabled', 'app[bot]'), queueEvent('removed_from_merge_queue', 'app[bot]')]],
    [releasePr(['area', 'blocked:wait']), removedByBot],
    [basePr({ auto_merge: { merge_method: 'squash' } }), removedByBot],
  ]) {
    const { github, calls } = queued(pr, { timeline });
    await requeue({ github, context: dequeued(basePr(), 'MANUAL'), core });
    assert.deepEqual(calls, [], JSON.stringify([pr, timeline]));
  }
});

test('a release PR alerts when auto-merge cannot be turned back on', async () => {
  const { github, calls } = queued(releasePr(['autorelease: pending']), { graphql: async () => { throw new Error('nope'); } });
  await requeue({ github, context: dequeued(releasePr(['autorelease: pending'])), core });
  assert.deepEqual(kinds(calls), ['create']);
  assert.match(calls[0][2], /nope/);
});

test('any other PR that leaves the merge queue gets auto-merge back once per head, then an alert', async () => {
  const first = queued(releasePr(['review:agent']));
  await requeue({ github: first.github, context: dequeued(releasePr(['review:agent'])), core });
  assert.deepEqual(kinds(first.calls), ['graphql', 'comment']);

  const again = queued(releasePr(['review:agent']), { comments: marked('abc') });
  await requeue({ github: again.github, context: dequeued(releasePr(['review:agent'])), core });
  assert.deepEqual(again.calls.map(([kind, title]) => [kind, title]), [['create', QUEUE_ALERT]]);
  assert.match(again.calls[0][2], /#7/);
});

const queueRun = (id, sha = 'q1', number = 7) => ({ id, head_sha: sha, head_branch: `gh-readonly-queue/main/pr-${number}-${sha}` });
const check = (conclusion) => ({ status: conclusion ? 'completed' : 'in_progress', conclusion });
const group = (...conclusions) => ({ workflowRuns: [queueRun(6), queueRun(1, 'old'), queueRun(9, 'q9', 8)], runs: { q1: conclusions.map(check), old: [check('failure')], q9: [check('failure')] } });
const marks = (count) => Array.from({ length: count }, (_, run) => marked('abc', BOT, run + 10)[0]);
const basePr = (extra) => releasePr(['area'], extra);

test('a PR whose merge queue run was cancelled gets auto-merge back up to 3 times per head, then an alert', async () => {
  for (const count of [0, 2]) {
    const { github, calls } = queued(basePr(), { ...group('success', 'cancelled', null), comments: marks(count) });
    await requeue({ github, context: dequeued(basePr()), core });
    assert.deepEqual(kinds(calls), ['graphql', 'comment'], String(count));
    assert.match(calls[1][2], new RegExp(`try ${count + 1} of 3, as its run was cancelled`));
  }
  const { github, calls } = queued(basePr(), { ...group('cancelled'), comments: marks(3) });
  await requeue({ github, context: dequeued(basePr()), core });
  assert.deepEqual(kinds(calls), ['create']);
  assert.match(calls[0][2], /after 3 retries/);
});

test('a queue timeout with unfinished and no failed checks counts as cancelled, and a failed check retries once', async () => {
  const timedOut = queued(basePr(), { ...group(null, 'success'), comments: marks(1) });
  await requeue({ github: timedOut.github, context: dequeued(basePr(), 'checks_timed_out'), core });
  assert.deepEqual(kinds(timedOut.calls), ['graphql', 'comment']);

  for (const [options, reason] of [
    [group('cancelled', 'failure', null), 'failed_checks'],
    [group('cancelled', 'startup_failure'), 'checks_timed_out'],
    [group(null), 'failed_checks'],
    [{}, 'checks_timed_out'],
  ]) {
    const failed = queued(basePr(), { ...options, comments: marks(1) });
    await requeue({ github: failed.github, context: dequeued(basePr(), reason), core });
    assert.deepEqual(kinds(failed.calls), ['create'], JSON.stringify({ options, reason }));
    assert.match(failed.calls[0][2], /after 1 retry\./);
  }
});

test('the alert counts the retries already spent on the head', async () => {
  const { github, calls } = queued(basePr(), { ...group('failure'), comments: marks(2) });
  await requeue({ github, context: dequeued(basePr()), core });
  assert.match(calls[0][2], /after 2 retries\./);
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

test('a dequeued PR whose mergeable state is unknown is read again up to 3 times 5 seconds apart, and skipped only when it is not mergeable', async () => {
  const delays = [];
  const delay = async (ms) => delays.push(ms);
  const settles = queued(releasePr(['area']), { pulls: [releasePr(['area'], { mergeable: null }), releasePr(['area'], { mergeable: null }), releasePr(['area'])] });
  await requeue({ github: settles.github, context: dequeued(releasePr(['area'])), core, delay });
  assert.deepEqual(kinds(settles.calls), ['graphql', 'comment']);
  assert.deepEqual(delays, [5000, 5000]);

  delays.length = 0;
  const conflicting = queued(releasePr(['area']), { pulls: [releasePr(['area'], { mergeable: null }), releasePr(['area'], { mergeable: false })] });
  await requeue({ github: conflicting.github, context: dequeued(releasePr(['area'])), core, delay });
  assert.deepEqual(conflicting.calls, []);
  assert.deepEqual(delays, [5000]);

  delays.length = 0;
  const unknown = queued(releasePr(['area'], { mergeable: null }));
  await requeue({ github: unknown.github, context: dequeued(releasePr(['area'])), core, delay });
  assert.deepEqual(kinds(unknown.calls), ['graphql', 'comment']);
  assert.deepEqual(delays, [5000, 5000, 5000]);
});

test('a retry turns auto-merge on only for the dequeued head, and raises no alert when the head moved meanwhile', async () => {
  const heads = [];
  const refused = queued(releasePr(['area']), { graphql: async (_query, { head }) => { heads.push(head); throw new Error('head moved'); } });
  refused.github.rest.pulls.get = async () => ({ data: releasePr(['area'], { head: { sha: heads.length ? 'new' : 'abc' } }) });
  await requeue({ github: refused.github, context: dequeued(releasePr(['area'])), core });
  assert.deepEqual(heads, ['abc']);
  assert.deepEqual(refused.calls, []);
});

test('every run for one PR waits in one queue, so dequeue runs never overlap', () => {
  const workflow = fs.readFileSync(path.join(__dirname, '..', '..', 'workflows', 'pr-automation.yml'), 'utf8');
  const job = workflow.split('\n  automate:\n')[1].split('\n    steps:\n')[0];
  assert.match(job, /\n    concurrency:\n      group: pr-\$\{\{ github\.repository \}\}-\$\{\{ github\.event\.workflow_run\.pull_requests\[0\]\.number \|\| github\.event\.check_run\.pull_requests\[0\]\.number \|\| needs\.fork-pr\.outputs\.number \|\| github\.event\.pull_request\.number \|\| github\.event\.issue\.number \|\| github\.run_id \}\}\n      queue: max\n/);
  assert.doesNotMatch(job, /cancel-in-progress/);
  const fork = workflow.split('\n  fork-pr:\n')[1].split('\n  automate:\n')[0];
  assert.match(fork, /gh api "repos\/\$HEAD_REPO\/commits\/\$HEAD_SHA\/pulls"/);
  assert.doesNotMatch(fs.readFileSync(path.join(__dirname, 'action.yml'), 'utf8'), /clearRequeue/);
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

const unlabeled = (pr, name = 'blocked:conflicts') => ({ repo, runId: 5, payload: { action: 'unlabeled', label: { name }, pull_request: pr } });
const queueEvent = (event, login, type = 'Bot') => ({ event, actor: { login, type } });
const removedByQueue = [queueEvent('added_to_merge_queue', 'me', 'User'), queueEvent('removed_from_merge_queue', 'github-merge-queue[bot]')];

test('a PR the merge queue removed gets auto-merge back once per head when its conflicts label clears', async () => {
  const first = queued(basePr(), { timeline: removedByQueue });
  await requeueAfterConflict({ github: first.github, context: unlabeled(basePr()), core });
  assert.deepEqual(kinds(first.calls), ['graphql', 'comment']);
  assert.match(first.calls[1][2], /<!-- queue-requeue abc /);

  const again = queued(basePr(), { timeline: removedByQueue, comments: marked('abc') });
  await requeueAfterConflict({ github: again.github, context: unlabeled(basePr()), core });
  assert.deepEqual(again.calls, []);
});

test('a cleared conflicts label leaves alone a PR a person dequeued, a PR never removed, other labels and a PR that cannot merge yet', async () => {
  const cases = [
    [{ timeline: [...removedByQueue, queueEvent('removed_from_merge_queue', 'me', 'User')] }, unlabeled(basePr())],
    [{ timeline: [...removedByQueue, queueEvent('added_to_merge_queue', 'me', 'User')] }, unlabeled(basePr())],
    [{ timeline: [] }, unlabeled(basePr())],
    [{ timeline: removedByQueue }, unlabeled(basePr(), 'blocked:checks')],
    [{ timeline: removedByQueue, pulls: [releasePr(['pending:approval'])] }, unlabeled(basePr())],
    [{ timeline: removedByQueue, pulls: [basePr({ draft: true })] }, unlabeled(basePr())],
    [{ timeline: removedByQueue, pulls: [basePr({ auto_merge: { merge_method: 'squash' } })] }, unlabeled(basePr())],
  ];
  for (const [options, context] of cases) {
    const { github, calls } = queued(basePr(), options);
    await requeueAfterConflict({ github, context, core });
    assert.deepEqual(calls, [], JSON.stringify(options));
  }
});
