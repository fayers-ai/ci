const test = require('node:test');
const assert = require('node:assert/strict');
const { holdAutoMerge, requestReview, waitForReview } = require('./copilot-review.js');

function holdFixture({ autoMerge = true, reviews = [], inline = [], issueComments = [], graphqlError } = {}) {
  const calls = [];
  const warnings = [];
  const github = {
    paginate: async (method) => method.items,
    graphql: async (_query, variables) => {
      if (graphqlError) {
        throw new Error(graphqlError);
      }
      calls.push(['disable', variables.id]);
    },
    rest: {
      pulls: {
        listReviews: { items: reviews.map(([id, state, body]) => ({ id, state, body, user: { login: 'copilot-pull-request-reviewer[bot]' }, is_copilot_code_review: true })) },
        listReviewComments: { items: inline.map((login) => ({ user: { login } })) },
      },
      issues: {
        listComments: { items: issueComments.map((body) => ({ body })) },
        createComment: async ({ body }) => calls.push(['comment', body.split('\n')[0]]),
      },
    },
  };
  const context = { repo: { owner: 'owner', repo: 'r' }, payload: { pull_request: { number: 7, node_id: 'PR_7', auto_merge: autoMerge ? {} : null, head: { sha: 'abc' } } } };
  const core = { warning: (message) => warnings.push(message) };
  return { github, context, core, calls, warnings };
}

const hold = (options, expected) => async () => {
  const f = holdFixture(options);
  await holdAutoMerge(f);
  assert.deepEqual(f.calls, expected);
};

test('a Copilot review without approval or inline comments disables auto-merge and comments once', hold({ reviews: [[5, 'COMMENTED']] }, [['disable', 'PR_7'], ['comment', '<!-- copilot-review-hold:5 -->']]));
test('an approving Copilot review keeps auto-merge', hold({ reviews: [[5, 'APPROVED']] }, []));
test('a Copilot review with inline comments keeps auto-merge for the thread rule', hold({ reviews: [[5, 'COMMENTED']], inline: ['Copilot'] }, []));
test('a COMMENTED Copilot review recommending approval keeps auto-merge', hold({ reviews: [[5, 'COMMENTED', '### \u{1F7E2} Approval recommended\n\nLooks good.']] }, []));
test('a review already held is not held again', hold({ reviews: [[5, 'COMMENTED']], issueComments: ['<!-- copilot-review-hold:5 -->\nheld'] }, []));
test('a PR without auto-merge is left alone', hold({ autoMerge: false, reviews: [[5, 'COMMENTED']] }, []));
test('only the latest Copilot review counts', hold({ reviews: [[4, 'COMMENTED'], [5, 'APPROVED']] }, []));

test('a failed disable only warns and posts no comment', async () => {
  const f = holdFixture({ reviews: [[5, 'COMMENTED']], graphqlError: 'denied' });
  await holdAutoMerge(f);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.warnings, ['Failed to disable auto-merge: denied']);
});

const wait = ({ requested = 'Copilot', polls }, expected, delays) => async () => {
  const waited = [];
  const calls = [];
  let poll = {};
  const github = {
    paginate: async () => calls.push('poll') && (poll.reviews ?? []),
    rest: { repos: { createCommitStatus: async ({ sha, context, state }) => calls.push([sha, context, state]) }, pulls: { listReviews: {}, get: async () => { poll = polls.shift() ?? {}; return { data: { state: 'open', draft: false, head: { sha: 'abc' }, ...poll.pr } }; } } },
  };
  const context = { repo: { owner: 'owner', repo: 'r' }, payload: { requested_reviewer: { login: requested }, pull_request: { number: 7, head: { sha: 'abc' } } } };
  assert.equal(await waitForReview({ github, context, delay: async (ms) => waited.push(ms) }), expected);
  assert.equal(waited.length, delays);
  return calls;
};
const copilotOn = (commit_id) => ({ user: { login: 'copilot-pull-request-reviewer[bot]' }, commit_id });

test('a review request for someone else does not wait', wait({ requested: 'owner', polls: [] }, false, 0));
test('waits until Copilot reviews the current head commit', wait({ polls: [{}, { reviews: [copilotOn('old')] }, { reviews: [copilotOn('abc')] }] }, true, 2));
test('stops waiting once the PR has a new head commit', wait({ polls: [{}, { pr: { head: { sha: 'new' } }, reviews: [copilotOn('new')] }] }, false, 1));
test('gives up after ten minutes without a Copilot review', wait({ polls: [] }, false, 30));
test('stops waiting once the PR is closed', wait({ polls: [{}, { pr: { state: 'closed' } }] }, false, 1));
test('stops waiting once the PR is back in draft', wait({ polls: [{ pr: { draft: true } }] }, false, 0));
test('holds the review check pending before polling', async () => {
  const calls = await wait({ polls: [{ reviews: [copilotOn('abc')] }] }, true, 0)();
  assert.deepEqual(calls, [['abc', 'codeowner-review', 'pending'], 'poll']);
});

function requestFixture(action, { draft = false, labels = [], liveLabels = labels, error, label, events = [], reviews = [] } = {}) {
  const calls = [];
  const warnings = [];
  const github = {
    request: async (route, params) => {
      if (error) {
        throw new Error(error);
      }
      calls.push([route, params.pull_number]);
    },
    paginate: async (method) => (method === 'reviews' ? reviews : events),
    rest: {
      issues: { listEventsForTimeline: 'timeline' },
      pulls: { listReviews: 'reviews', get: async () => ({ data: { ...pull_request, labels: liveLabels.map((name) => ({ name })) } }) },
    },
  };
  const pull_request = { number: 7, draft, head: { sha: 'abc' }, labels: labels.map((name) => ({ name })) };
  const context = { repo: { owner: 'owner', repo: 'r' }, payload: { action, pull_request, label: label && { name: label } } };
  const core = { warning: (message) => warnings.push(message) };
  return { run: () => requestReview({ github, context, core }), calls, warnings };
}

const REQUEST = ['POST /repos/{owner}/{repo}/pulls/{pull_number}/copilot-code-review', 7];

for (const [name, action, options, expected] of [
  ['requests a review when a PR is marked ready', 'ready_for_review', {}, [REQUEST]],
  ['requests a review when a PR opens as ready', 'opened', {}, [REQUEST]],
  ['skips a PR that opens as a draft', 'opened', { draft: true }, []],
  ['skips a ready PR with the review:agent label', 'ready_for_review', { labels: ['review:agent'] }, []],
  ['skips a PR labelled review:agent after the event', 'opened', { liveLabels: ['review:agent'] }, []],
  ['skips other actions', 'synchronize', {}, []],
  ['requests a review when a ready PR moves to a human tier', 'labeled', { label: 'review:human', labels: ['review:human'] }, [REQUEST]],
  ['skips a draft PR that moves to a human tier', 'labeled', { label: 'review:human', draft: true }, []],
  ['skips a PR labelled with a non-tier label', 'labeled', { label: 'bug' }, []],
  ['skips a PR that moves to a human tier but keeps review:agent', 'labeled', { label: 'review:other-human', labels: ['review:agent', 'review:other-human'] }, []],
  ['requests a review when review:agent leaves a ready PR with a human tier', 'unlabeled', { label: 'review:agent', labels: ['review:human'] }, [REQUEST]],
  ['skips a PR that already had a Copilot review request', 'labeled', { label: 'review:human', events: [{ event: 'review_requested', requested_reviewer: { login: 'Copilot' } }] }, []],
  ['skips a ready PR whose head Copilot already reviewed', 'ready_for_review', { reviews: [copilotOn('abc')] }, []],
  ['requests a review when a PR is marked ready again after a new commit', 'ready_for_review', { reviews: [copilotOn('old')] }, [REQUEST]],
  ['skips a PR that Copilot already reviewed', 'labeled', { label: 'review:human', events: [{ event: 'reviewed', user: { login: 'Copilot' } }] }, []],
]) {
  test(name, async () => {
    const fixture = requestFixture(action, options);
    await fixture.run();
    assert.deepEqual(fixture.calls, expected);
  });
}

test('warns when the review request fails', async () => {
  const fixture = requestFixture('ready_for_review', { error: 'Not Found' });
  await fixture.run();
  assert.deepEqual(fixture.warnings, ['Failed to request a Copilot review: Not Found']);
});
