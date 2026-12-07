const test = require('node:test');
const assert = require('node:assert/strict');
const { gate, recover } = require('./codeowner-review.js');
const { approvalComment, owner: OWNER } = require('../../review.json');
const { apps } = require('../../repos.json');

process.env.REVIEW_OWNERS = '/prompts/ @alice bob';

const CODEOWNERS = `*.md @${OWNER}\n/src/*/prompts/**/rules/ @${OWNER} @friend\n/src/*/prompts/**/skills/ @${OWNER} @friend\n/src/*/prompts/**/skills/pi-help/ @${OWNER}\n/src/*/prompts/**/rules/hooks*.md @${OWNER}\na**b/ @friend\na?c @friend\n`;

const COPILOT_NO_COMMENTS = ['copilot-pull-request-reviewer[bot]', 'COMMENTED', true];

function fixture({ author, files, reviews = [], labels = ['review:agent'], branch = 'feature', requested = [], draft = false, permission = 'none', codeowners = CODEOWNERS, events = [], suites = [], createdAt = '2020-01-01T00:00:00Z', copilotComments = [], eventName = 'pull_request', copilotApproved = true, labelEvents = labels.filter((name) => name.startsWith('review:')).map((name) => [name, OWNER, '2020-01-01T00:00:00Z']), comments = [], collaborators = {}, activities = [], diffs = {} }) {
  reviews = [...(copilotApproved ? [COPILOT_NO_COMMENTS] : []), ...reviews];
  const calls = [];
  const labelCalls = [];
  const requests = [];
  const removals = [];
  const warnings = [];
  const live = { number: 7, node_id: 'n7', user: { login: author }, labels: labels.map((name) => ({ name })), draft, created_at: createdAt, requested_reviewers: requested.map((login) => ({ login })), requested_teams: [], head: { sha: 'abc', ref: branch, repo: { name: 'r', owner: { login: 'owner' } } }, base: { ref: 'main' } };
  const github = {
    paginate: async (method, params, map) => (map ? map(await method(params)) : typeof method.items === 'function' ? method.items(params) : method.items),
    rest: {
      pulls: { listFiles: { items: files.map((file) => (typeof file === 'string' ? { filename: file } : file)) }, listReviews: { items: reviews.map(([login, state, copilot, commit_id = 'abc', body = '', submitted_at = '2020-01-03T00:00:00Z'], id) => ({ id, user: { login }, state, is_copilot_code_review: copilot, commit_id, body, submitted_at })) }, listCommentsForReview: { items: copilotComments }, requestReviewers: async ({ pull_number, reviewers }) => requests.push([pull_number, reviewers]), removeRequestedReviewers: async ({ pull_number, reviewers }) => removals.push([pull_number, reviewers]), get: async () => ({ data: structuredClone(live) }) },
      checks: { listSuitesForRef: { items: suites.map((created_at) => ({ created_at })) } },
      repos: {
        getContent: async ({ path, ref }) => {
          if (codeowners === null) throw Object.assign(new Error('Not Found'), { status: 404 });
          return { data: { content: Buffer.from(codeowners).toString('base64'), path, ref } };
        },
        createCommitStatus: async ({ sha, context, state }) => calls.push([sha, context, state]),
        getCollaboratorPermissionLevel: async ({ username }) => ({ data: { permission: collaborators[username] ?? permission } }),
        listActivities: { items: ({ owner, repo, ref, activity_type }) => (owner === 'owner' && repo === 'r' && ref === branch && !activity_type ? activities.map(([after, timestamp, type = 'push', before]) => ({ before, after, timestamp, activity_type: type })) : []) },
        compareCommitsWithBasehead: async ({ owner, repo, basehead }) => {
          const [base, sha] = basehead.split('...');
          const files = diffs[base === 'main' ? sha : basehead];
          const mergeBase = base === 'main' && sha === 'abc' && !diffs.samebase ? 'mb2' : 'mb';
          if (owner !== 'owner' || repo !== 'r' || !files) throw Object.assign(new Error('Not Found'), { status: 404 });
          return { data: { files, merge_base_commit: { sha: mergeBase } } };
        },
      },
      issues: {
        createLabel: async ({ name }) => labelCalls.push(['createLabel', name]),
        addLabels: async ({ labels }) => labelCalls.push(['addLabels', labels]),
        removeLabel: async ({ name }) => labelCalls.push(['removeLabel', name]),
        listEvents: { items: labelEvents.map(([name, login, created_at]) => ({ event: 'labeled', label: { name }, actor: { login }, created_at })) },
        addAssignees: async ({ issue_number, assignees }) => labelCalls.push(['addAssignees', issue_number, assignees]),
        listComments: { items: comments.map(([login, body, created_at, type = 'User']) => ({ user: { login, type }, body, created_at })) },
        listEventsForTimeline: { items: events.map(([event, login, created_at]) => ({ event, [event === 'reviewed' ? 'user' : 'requested_reviewer']: { login }, created_at })) } },
    },
  };
  const context = { eventName, repo: { owner: 'owner', repo: 'r' }, payload: { pull_request: structuredClone(live) } };
  return { github, context, core: { warning: (message) => warnings.push(message) }, calls, labelCalls, requests, removals, warnings, live };
}

function scheduled(options = {}) {
  const f = fixture({ author: OWNER, files: ['src/llm_prompts/cli.py'], eventName: 'schedule', ...options });
  f.github.rest.pulls.list = { items: [structuredClone(f.live)] };
  f.github.rest.repos.getCombinedStatusForRef = async () => ({ data: { statuses: [{ context: 'codeowner-review', state: 'pending', description: 'Waiting for the requested Copilot review' }] } });
  f.github.rest.repos.createCommitStatus = async ({ sha, context, state, description }) => f.calls.push([sha, context, state, description]);
  return f;
}

test('scheduled recovery refreshes an answered Copilot wait without requesting reviews', async () => {
  const f = scheduled();
  await recover(f);
  assert.deepEqual(f.calls, [['abc', 'codeowner-review', 'success', 'Review tier review:agent met']]);
  assert.deepEqual(f.requests, []);
});

test('scheduled recovery refreshes a wait Copilot answered on an older head', async () => {
  const f = scheduled({ copilotApproved: false, reviews: [['copilot-pull-request-reviewer[bot]', 'APPROVED', true, 'old']], events: [['review_requested', 'Copilot'], ['reviewed', 'Copilot']] });
  await recover(f);
  assert.deepEqual([f.calls, f.requests], [[['abc', 'codeowner-review', 'success', 'Review tier review:agent met']], []]);
});

test('scheduled recovery leaves unanswered waits and other statuses unchanged', async () => {
  for (const [name, options, change = () => {}] of [
    ['old head review with a newer request', { copilotApproved: false, reviews: [['copilot', 'APPROVED', true, 'old']], events: [['reviewed', 'Copilot'], ['review_requested', 'Copilot']] }],
    ['no review', { copilotApproved: false }],
    ['draft', { draft: true }],
    ['owner wait', {}, (f) => (f.github.rest.repos.getCombinedStatusForRef = async () => ({ data: { statuses: [{ context: 'codeowner-review', state: 'pending', description: 'Needs a code owner approval' }] } }))],
    ['non-pending status', {}, (f) => (f.github.rest.repos.getCombinedStatusForRef = async () => ({ data: { statuses: [{ context: 'codeowner-review', state: 'error', description: 'Waiting for the requested Copilot review' }] } }))],
    ['no status', {}, (f) => (f.github.rest.repos.getCombinedStatusForRef = async () => ({ data: { statuses: [] } }))],
  ]) {
    const f = scheduled(options);
    change(f);
    await recover(f);
    assert.deepEqual(f.calls, [], name);
    assert.deepEqual(f.labelCalls, [], name);
    assert.deepEqual(f.requests, [], name);
  }
});

test('scheduled recovery labels an owner approval wait and asks the needed owners', async () => {
  const f = scheduled({ author: 'stranger', files: [OWNED_FILE], labels: ['review:non-owner'], copilotComments: [{ id: 1 }] });
  await recover(f);
  assert.deepEqual(f.calls, [['abc', 'codeowner-review', 'pending', 'Needs an approving review from the owner']]);
  assert.deepEqual(f.labelCalls, [['createLabel', 'review:agent'], ['createLabel', 'review:owner'], ['createLabel', 'review:non-owner'], ['createLabel', 'pending:approval'], ['addLabels', ['pending:approval']]]);
  assert.deepEqual(f.requests, [[7, ['alice', 'bob', OWNER]]]);
});

test('scheduled recovery writes only the listed head and skips labels after a push', async () => {
  const f = scheduled({ author: 'stranger', files: [OWNED_FILE], labels: ['review:non-owner'], copilotComments: [{ id: 1 }] });
  f.live.head.sha = 'def';
  await recover(f);
  assert.deepEqual(f.calls, [['abc', 'codeowner-review', 'pending', 'Needs an approving review from the owner']]);
  assert.deepEqual(f.labelCalls, []);
  assert.deepEqual(f.requests, []);
});

test('scheduled recovery warns on a PR failure and refreshes later PRs without an error status', async () => {
  for (const method of ['getCombinedStatusForRef', 'createCommitStatus']) {
    const f = scheduled();
    const next = structuredClone(f.live);
    next.number = 8;
    next.head.sha = 'def';
    f.github.rest.pulls.list.items.push(next);
    f.github.rest.pulls.listReviews.items.push({ ...f.github.rest.pulls.listReviews.items[0], commit_id: 'def' });
    const original = f.github.rest.repos[method];
    f.github.rest.repos[method] = async (args) => {
      if ((args.ref ?? args.sha) === 'abc') throw new Error('boom');
      return original(args);
    };
    await recover(f);
    assert.deepEqual(f.warnings, ['Failed to refresh codeowner-review on #7: boom'], method);
    assert.deepEqual(f.calls, [['def', 'codeowner-review', 'success', 'Review tier review:agent met']], method);
    assert.deepEqual(f.requests, [], method);
  }
});

const OWNED_FILE = 'prompts/a.md';
test('bot PRs pass without review only from known-safe branches', async () => {
  for (const [author, branch, labels, reviews, state] of [
    ['renovate[bot]', 'renovate/all-minor-patch', [], [], 'success'],
    ['renovate[bot]', 'renovate/github-actions', [], [], 'success'],
    ['renovate[bot]', 'renovate/lock-file-maintenance', ['ci'], [], 'success'],
    ['renovate[bot]', 'renovate/pi-extensions', [], [], 'success'],
    ['renovate[bot]', 'renovate/major-updates', ['needs-review'], [], 'pending'],
    ['renovate[bot]', 'renovate/major-updates', [], [[OWNER, 'APPROVED']], 'pending'],
    ['renovate[bot]', 'renovate/all-minor-patch-2', [], [], 'pending'],
    ['renovate[bot]', 'feature/all-minor-patch', [], [], 'pending'],
    ['dependabot[bot]', 'renovate/all-minor-patch', [], [], 'pending'],
    ['stranger', 'renovate/all-minor-patch', [], [], 'pending'],
    ...apps.flatMap((app) => [[`${app}[bot]`, 'bot/shared-files', [], [], 'success'], [`${app}[bot]`, 'bot/other', [], [], 'pending']]),
    ['other-app[bot]', 'bot/shared-files', [], [], 'pending'],
    ['renovate[bot]', 'bot/shared-files', [], [], 'pending'],
    ['constructor', 'bot/shared-files', [], [], 'pending'],
  ]) {
    const f = fixture({ author, files: ['README.md'], labels, reviews, branch });
    await gate(f);
    assert.deepEqual(f.calls, [['abc', 'codeowner-review', state]], `${author} ${branch} ${labels} ${JSON.stringify(reviews)}`);
  }
});

test('an API error sets the error status and still fails', async () => {
  const { github, context, calls } = fixture({ author: 'stranger', files: [] });
  github.paginate = async () => { throw new Error('boom'); };
  await assert.rejects(gate({ github, context }), /boom/);
  assert.deepEqual(calls, [['abc', 'codeowner-review', 'error']]);
});

test('a review relay run finds its PR by head sha', async () => {
  const { github, context, calls } = fixture({ author: OWNER, files: ['src/llm_prompts/cli.py'] });
  const pr = { ...context.payload.pull_request, head: { sha: 'abc', ref: 'fix', repo: { full_name: 'fork/r' } } };
  github.rest.pulls.list = { items: [{ ...pr, head: { ...pr.head, sha: 'other' } }, pr] };
  context.payload = { workflow_run: { head_sha: 'abc', head_branch: 'fix', head_repository: { full_name: 'fork/r' } } };
  await gate({ github, context });
  assert.deepEqual(calls, [['abc', 'codeowner-review', 'success']]);

  context.payload.workflow_run.head_sha = 'gone';
  await gate({ github, context });
  assert.equal(calls.length, 1);
});

const COPILOT = 'copilot-pull-request-reviewer[bot]';
const copilotHold = (options) => fixture({ author: OWNER, files: ['src/llm_prompts/cli.py'], copilotApproved: false, labels: ['review:owner'], comments: [[OWNER, 'approved', AFTER]], activities: [['abc', PUSHED]], ...options });
test('a review:agent PR waits for no Copilot review', async () => {
  const f = copilotHold({ labels: ['review:agent'], requested: ['Copilot'] });
  await gate(f);
  assert.deepEqual([f.calls, f.requests], [[['abc', 'codeowner-review', 'success']], []]);
});
const expect = (state, options) => async () => {
  const f = copilotHold(options);
  await gate(f);
  assert.deepEqual([f.calls, f.requests], [[['abc', 'codeowner-review', state]], []]);
};

test('passes when no Copilot review was requested', expect('success', { events: [['review_requested', OWNER]] }));
test('waits while Copilot is a requested reviewer', expect('pending', { requested: ['Copilot'] }));
test('waits after a Copilot review request the reviewer list no longer shows', expect('pending', { events: [['review_requested', 'Copilot']] }));
test('passes once the Copilot request was removed', expect('success', { events: [['review_requested', 'Copilot'], ['review_request_removed', 'Copilot']] }));
test('passes once Copilot has submitted a review', expect('success', { requested: ['Copilot'], reviews: [[COPILOT, 'COMMENTED', true]] }));
test('a human review does not count as the Copilot review', expect('pending', { events: [['review_requested', 'Copilot']], reviews: [['friend', 'COMMENTED']] }));
test('waits while the PR is a draft', expect('pending', { draft: true }));
test('a draft PR waits even when Copilot approved and the owner needs no review', expect('pending', { draft: true, copilotApproved: true }));
test('a stranger PR waiting for the requested Copilot review asks no owner', async () => {
  const f = copilotHold({ author: 'stranger', requested: ['Copilot'], eventName: 'workflow_run' });
  await gate(f);
  assert.deepEqual([f.calls, f.requests], [[['abc', 'codeowner-review', 'pending']], []]);
});

const ready = (requestOnCheck, states, options = { createdAt: new Date().toISOString() }, change = () => {}) => async () => {
  const f = copilotHold(options);
  let checks = 0;
  const delay = async () => {
    f.live.created_at = '2020-01-01T00:00:00Z';
    for (const item of [...f.github.rest.issues.listEventsForTimeline.items, ...f.github.rest.checks.listSuitesForRef.items]) item.created_at = '2020-01-01T00:00:00Z';
    change(f.live);
    if (++checks === requestOnCheck) {
      f.github.rest.issues.listEventsForTimeline.items = [{ event: 'review_requested', requested_reviewer: { login: 'Copilot' } }];
    }
  };
  await gate({ ...f, delay });
  assert.deepEqual(f.calls.map(([, , state]) => state), states);
};

test('a ready PR waits for a Copilot review request that comes later', ready(2, ['pending', 'pending']));
test('a ready PR passes once no Copilot review request comes', ready(0, ['pending', 'success']));
test('a ready stranger PR waits for an owner once no Copilot review request comes', ready(0, ['pending', 'pending'], { author: 'stranger', labels: ['review:owner'], createdAt: new Date().toISOString() }));
test('a run soon after the PR became ready waits out the rest of the window', ready(0, ['pending', 'success'], { events: [['ready_for_review', undefined, new Date().toISOString()]] }));
test('a run soon after the PR reopened waits out the rest of the window', ready(0, ['pending', 'success'], { events: [['ready_for_review', undefined, '2020-01-01T00:00:00Z'], ['reopened', undefined, new Date().toISOString()]] }));
test('a push to a PR ready for long waits for a Copilot review request on the new head', ready(0, ['pending', 'success'], { events: [['ready_for_review', undefined, '2020-01-01T00:00:00Z']], suites: [new Date().toISOString()] }));
test('a head first seen long ago passes without waiting', expect('success', { suites: ['2020-01-01T00:00:00Z', new Date().toISOString()] }));
const stale = { reviews: [[COPILOT, 'APPROVED', true, 'old']] };
test('a Copilot review answering an older request passes without requesting Copilot again', expect('success', { ...stale, events: [['review_requested', 'Copilot'], ['reviewed', 'Copilot']] }));
test('Copilot removed after an older review is not requested again', expect('success', { ...stale, events: [['review_requested', 'Copilot'], ['reviewed', 'Copilot'], ['review_request_removed', 'Copilot']] }));
test('a bot branch PR with an older Copilot review does not request Copilot', expect('success', { ...stale, author: 'renovate[bot]', branch: 'renovate/all-minor-patch' }));
test('a push after an older Copilot review waits out the request window first', ready(0, ['pending', 'success'], { ...stale, suites: [new Date().toISOString()] }));
test('a Copilot review request after its older review waits for the new review', expect('pending', { ...stale, events: [['review_requested', 'Copilot'], ['reviewed', 'Copilot'], ['review_requested', 'Copilot']] }));
test('a PR converted to draft during the wait stays pending', ready(0, ['pending', 'pending'], undefined, (live) => (live.draft = true)));
test('a PR pushed to during the wait gets no final status on the old head', ready(0, ['pending'], undefined, (live) => (live.head.sha = 'def')));
test('a ready PR passes once the wait for a Copilot review request is over', expect('success', { events: [['ready_for_review', undefined, '2020-01-01T00:00:00Z']] }));

const [BEFORE, PUSHED, AFTER] = ['2020-01-01T00:00:00Z', '2020-01-02T00:00:00Z', '2020-01-03T00:00:00Z'];
const tiered = (options) => fixture({ author: 'stranger', files: [OWNED_FILE], activities: [['abc', PUSHED]], ...options });
const outcome = async (options) => {
  const f = tiered(options);
  await gate(f);
  return [f.calls.map(([, , state]) => state), f.requests];
};

test('a PR waiting for an approval gets the tier labels created', async () => {
  const f = tiered({ labels: ['review:owner'] });
  await gate(f);
  assert.deepEqual(f.calls, [['abc', 'codeowner-review', 'pending']]);
  assert.deepEqual(f.labelCalls.slice(0, 3), [['createLabel', 'review:agent'], ['createLabel', 'review:owner'], ['createLabel', 'review:non-owner']]);
});

test('review:owner assigns the repo owner to their own PR once', async () => {
  for (const [author, assignees, expected] of [[OWNER, [], [['addAssignees', 7, [OWNER]]]], [OWNER, [OWNER.toUpperCase()], []], ['stranger', [], []]]) {
    const f = tiered({ author, labels: ['review:owner'] });
    f.context.payload.pull_request.assignees = assignees.map((login) => ({ login }));
    await gate(f);
    assert.deepEqual(f.labelCalls.filter(([call]) => call === 'addAssignees'), expected, `${author} ${assignees}`);
  }
});

test('a failed owner assignment warns and still reports the tier status', async () => {
  const f = tiered({ author: OWNER, labels: ['review:owner'] });
  f.github.rest.issues.addAssignees = async () => { throw new Error('boom'); };
  await gate(f);
  assert.deepEqual([f.calls, f.warnings], [[['abc', 'codeowner-review', 'pending']], ['Failed to assign owner to #7: boom']]);
});

test('review:agent and a review:owner label the repo owner did not add assign no one', async () => {
  for (const options of [{ labels: ['review:agent'] }, { labels: ['review:owner'], labelEvents: [['review:owner', 'stranger', BEFORE]] }]) {
    const f = tiered({ author: OWNER, ...options });
    await gate(f);
    assert.deepEqual(f.labelCalls.filter(([call]) => call === 'addAssignees'), [], options.labels[0]);
  }
});

test('review:agent passes and drops the pending requests of the owners', async () => {
  const f = tiered({ labels: ['review:agent'], requested: [OWNER, 'alice', 'carol'] });
  await gate(f);
  assert.deepEqual([f.calls, f.requests, f.removals], [[['abc', 'codeowner-review', 'success']], [], [[7, [OWNER, 'alice']]]]);
});

test('review:owner passes on the owner approved comment, ignoring case and spaces, and requests no one', async () => {
  assert.deepEqual(await outcome({ author: OWNER, labels: ['review:owner'], comments: [[OWNER.toUpperCase(), ' Approved\n', AFTER]] }), [['success'], []]);
});

const KEPT_DIFF = [{ filename: 'README.md', status: 'modified', patch: '@@ -1 +1 @@\n+b' }];

test('review:owner on another author PR passes on the owner approving review, not the comment', async () => {
  for (const [name, options, expected] of [
    ['approving review', { reviews: [[OWNER.toUpperCase(), 'APPROVED']] }, 'success'],
    ['approved comment', { comments: [[OWNER, 'approved', AFTER]] }, 'pending'],
    ['a later change request', { reviews: [[OWNER, 'APPROVED'], [OWNER, 'CHANGES_REQUESTED']] }, 'pending'],
    ['a review before a push that changed the diff', { reviews: [[OWNER, 'APPROVED', false, 'old', '', BEFORE]] }, 'pending'],
    ['a review submitted after a push on the older head', { reviews: [[OWNER, 'APPROVED', false, 'old', '', AFTER]] }, 'pending'],
    ['a review on an older head the push kept', { reviews: [[OWNER, 'APPROVED', false, 'old', '', AFTER]], diffs: { abc: KEPT_DIFF, old: KEPT_DIFF } }, 'success'],
    ['a dismissed review', { reviews: [[OWNER, 'DISMISSED']] }, 'pending'],
    ['an approval that was dismissed', { reviews: [[OWNER, 'APPROVED'], [OWNER, 'DISMISSED']] }, 'pending'],
  ]) {
    const f = tiered({ labels: ['review:owner'], comments: [[OWNER, 'approved', AFTER]], activities: [['abc', PUSHED]], ...options });
    await gate(f);
    assert.deepEqual(f.calls.map(([, , state]) => state), [expected], name);
  }
});

test('an owner tier asks the repo owner for a review on another author PR and keeps the request', async () => {
  for (const [name, options, expected] of [
    ['review:owner', { labels: ['review:owner'], requested: ['alice'] }, [[[7, [OWNER]]], [[7, ['alice']]]]],
    ['review:owner already requested', { labels: ['review:owner'], requested: [OWNER] }, [[], []]],
    ['an owner approval a push voided', { labels: ['review:owner'], reviews: [[OWNER, 'APPROVED', false, 'old', '', BEFORE]] }, [[[7, [OWNER]]], []]],
    ['an owner comment-only review', { labels: ['review:owner'], reviews: [[OWNER, 'COMMENTED']] }, [[[7, [OWNER]]], []]],
    ['an owner change request', { labels: ['review:owner'], reviews: [[OWNER, 'CHANGES_REQUESTED']] }, [[], []]],
    ['a dismissed approval', { labels: ['review:owner'], reviews: [[OWNER, 'APPROVED'], [OWNER, 'DISMISSED']] }, [[[7, [OWNER]]], []]],
    ['review:non-owner', { labels: ['review:non-owner'] }, [[[7, ['alice', 'bob', OWNER]]], []]],
    ['the owner PR', { author: OWNER, labels: ['review:owner'] }, [[], []]],
  ]) {
    const f = tiered(options);
    await gate(f);
    assert.deepEqual([f.requests, f.removals], expected, name);
  }
});

test('review:owner stays pending without the owner approved comment', async () => {
  for (const [name, comments, labels = ['review:owner']] of [
    ['no comment', []],
    ['another body', [[OWNER, 'approved, thanks', AFTER]]],
    ['another user', [['friend', 'approved', AFTER]]],
    ['the old owner-reviewed label', [], ['owner-reviewed']],
  ]) {
    assert.deepEqual(await outcome({ author: OWNER, labels, comments }), [['pending'], []], name);
  }
});

const withReviewConfig = (exports, run) => {
  const paths = [require.resolve('../../review.json'), require.resolve('./tiers.js'), require.resolve('./codeowner-review.js')];
  const saved = paths.map((file) => require.cache[file]);
  require.cache[paths[0]] = { id: paths[0], filename: paths[0], loaded: true, exports };
  for (const file of paths.slice(1)) delete require.cache[file];
  try {
    return run(() => ({ ...require('./codeowner-review.js'), ...require('./tiers.js') }));
  } finally {
    for (const [i, file] of paths.entries()) require.cache[file] = saved[i];
  }
};

test('the owner approval comment text comes from .github/review.json', () =>
  withReviewConfig({ approvalComment: 'Ship It', owner: OWNER }, async (load) => {
    const { gate: configuredGate, tierResult: configuredTierResult } = load();
    for (const [body, expected] of [['ship it', 'success'], ['approved', 'pending']]) {
      const f = tiered({ author: OWNER, labels: ['review:owner'], comments: [[OWNER, body, AFTER]] });
      await configuredGate(f);
      assert.deepEqual(f.calls.map(([, , state]) => state), [expected], body);
    }
    const { description } = await configuredTierResult(['review:owner'], { owner: async () => false });
    assert.equal(description, 'Needs the owner to comment "Ship It"');
  }));

test('a review.json without an approval comment text or with an empty owner fails to load', () => {
  for (const [exports, error] of [[{}, /approvalComment/], [{ approvalComment: ' ' }, /approvalComment/], [{ approvalComment: 1 }, /approvalComment/], [{ approvalComment, owner: ' ' }, /owner/], [{ approvalComment, owner: 1 }, /owner/]]) {
    withReviewConfig(exports, (load) => assert.throws(load, error, JSON.stringify(exports)));
  }
});

test('without an owner in review.json the repo owning account is the owner', () =>
  withReviewConfig({ approvalComment }, async (load) => {
    const { gate: configuredGate } = load();
    for (const [author, expected] of [['owner', 'success'], [OWNER, 'pending']]) {
      const f = tiered({ author: 'owner', labels: ['review:owner'], labelEvents: [['review:owner', 'owner', BEFORE]], comments: [[author, approvalComment, AFTER]] });
      await configuredGate(f);
      assert.deepEqual(f.calls.map(([, , state]) => state), [expected], author);
    }
  }));

test('an owner approved comment before a push that changed the diff no longer holds', async () => {
  assert.deepEqual(await outcome({ author: OWNER, labels: ['review:owner'], comments: [[OWNER, 'approved', BEFORE]] }), [['pending'], []]);
});

test('an owner approved comment before a rebase that kept the diff still holds', async () => {
  const diff = [{ filename: 'README.md', status: 'modified', patch: '@@ -1 +1 @@\n+b' }];
  const options = { author: OWNER, labels: ['review:owner'], comments: [[OWNER, 'approved', BEFORE]], activities: [['abc', PUSHED, 'force_push', 'old']], diffs: { abc: diff, old: diff } };
  assert.deepEqual(await outcome(options), [['success'], []]);
});

test('review:non-owner needs the owner approval and a write collaborator approval, and asks the review owners', async () => {
  const approved = [OWNER, 'APPROVED'];
  const friend = ['friend', 'APPROVED'];
  const [all, others] = [[[7, ['alice', 'bob', OWNER]]], [[7, ['alice', 'bob']]]];
  for (const [name, options, expected] of [
    ['nothing', {}, [['pending'], all]],
    ['owner review only', { reviews: [approved] }, [['pending'], others]],
    ['collaborator review only', { reviews: [friend], permission: 'write' }, [['pending'], all]],
    ['both', { reviews: [approved, friend], permission: 'write' }, [['success'], []]],
    ['approved comment', { reviews: [approved], comments: [['friend', 'Approved', AFTER]], permission: 'admin' }, [['success'], []]],
    ['a read-only approver', { reviews: [approved, friend], permission: 'read' }, [['pending'], others]],
    ['a later change request', { reviews: [approved, friend, ['friend', 'CHANGES_REQUESTED']], permission: 'write' }, [['pending'], others]],
    ['the author approving', { author: 'friend', reviews: [approved, friend], permission: 'write' }, [['pending'], others]],
    ['the owner commenting instead of reviewing', { comments: [[OWNER, 'approved', AFTER]], reviews: [friend], permission: 'write' }, [['pending'], all]],
    ['the owner PR with the owner comment', { author: OWNER, comments: [[OWNER, 'approved', AFTER]], reviews: [friend], permission: 'write' }, [['success'], []]],
    ['a Copilot approval', { reviews: [approved, ['copilot-pull-request-reviewer[bot]', 'APPROVED', true]], permission: 'write' }, [['pending'], others]],
    ['files without review owners', { files: ['README.md'] }, [['pending'], [[7, [OWNER]]]]],
  ]) {
    assert.deepEqual(await outcome({ labels: ['review:non-owner'], ...options }), expected, name);
  }
});

test('a tier label counts when the repo owner added it last or approved after it, or as review:agent on the owner PR Copilot approved last', async () => {
  for (const [name, options, expected] of [
    ...[['approved', [[OWNER, 'APPROVED']], [['success'], [], []]], ['dismissed', [[OWNER, 'APPROVED'], [OWNER, 'DISMISSED']], [['pending'], [[7, ['alice', 'bob', OWNER]]], []]], ['voided by a push', [[OWNER, 'APPROVED', false, 'old', '', AFTER]], [['pending'], [[7, ['alice', 'bob', OWNER]]], []]]].map(([how, reviews, expected]) => [`review:agent added by another user, then the owner approval ${how}`, { labelEvents: [['review:agent', 'friend', BEFORE]], reviews }, expected]),
    ['review:agent added by another user after the owner approved', { labelEvents: [['review:agent', 'friend', '2020-01-04T00:00:00Z']], reviews: [[OWNER, 'APPROVED']] }, [['pending'], [[7, ['alice', 'bob']]], []]],
    ['review:agent last added by the owner', { labelEvents: [['review:agent', 'friend', BEFORE], ['review:agent', OWNER.toUpperCase(), AFTER]] }, [['success'], [], []]],
    ['review:agent added by automation to the approved owner PR', { author: OWNER, labelEvents: [['review:agent', 'github-actions[bot]', BEFORE]], reviews: [['copilot-pull-request-reviewer[bot]', 'APPROVED', true]] }, [['success'], [], []]],
    ['no tier label on the approved owner PR', { author: OWNER, labels: ['bug'], reviews: [['copilot-pull-request-reviewer[bot]', 'APPROVED', true]] }, [['success'], [], [['addLabels', ['review:agent']]]]],
    ['no tier label on the owner PR Copilot approved on an older commit', { author: OWNER, labels: ['bug'], reviews: [['copilot-pull-request-reviewer[bot]', 'APPROVED', true, 'old']] }, [['pending'], [], []]],
    ['no tier label on another author approved PR', { labels: ['bug'], reviews: [['copilot-pull-request-reviewer[bot]', 'APPROVED', true]] }, [['pending'], [], []]],
  ]) {
    const f = tiered({ labels: ['review:agent'], copilotApproved: false, ...options }); await gate(f);
    assert.deepEqual([f.calls.map(([, , state]) => state), f.requests, f.labelCalls.filter(([call, labels]) => call === 'addLabels' && labels.includes('review:agent'))], expected, name);
  }
});

test('another collaborator approval before a push that changed the diff no longer holds', async () => {
  const options = { labels: ['review:non-owner'], reviews: [[OWNER, 'APPROVED']], permission: 'write', activities: [['abc', PUSHED, 'push', 'old']] };
  assert.deepEqual((await outcome({ ...options, reviews: [...options.reviews, ['friend', 'APPROVED', false, 'old', '', BEFORE]] }))[0], ['pending']);
  assert.deepEqual((await outcome({ ...options, comments: [['friend', 'approved', BEFORE]] }))[0], ['pending']);
});

test('an approved comment from a bot does not count as another approval', async () => {
  const options = { labels: ['review:non-owner'], reviews: [[OWNER, 'APPROVED']], comments: [['some-bot', 'approved', AFTER, 'Bot']], permission: 'write' };
  assert.deepEqual((await outcome(options))[0], ['pending']);
});

test('a PR with no review label gets the tier labels created and stays pending without the pending approval label', async () => {
  const f = tiered({ labels: ['bug'] });
  await gate(f);
  assert.deepEqual(f.calls, [['abc', 'codeowner-review', 'pending']]);
  assert.deepEqual(f.labelCalls.slice(0, 3), [['createLabel', 'review:agent'], ['createLabel', 'review:owner'], ['createLabel', 'review:non-owner']]);
  assert.deepEqual(f.labelCalls.filter(([, name]) => name === 'pending:approval' || (Array.isArray(name) && name.includes('pending:approval'))), []);
});
