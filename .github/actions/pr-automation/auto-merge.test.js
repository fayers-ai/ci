const test = require('node:test');
const assert = require('node:assert/strict');
const { isContributeBranch, enable, resumeAutoMerge } = require('./auto-merge.js');
const { ownerLogin } = require('./tiers.js');

test('contribute batch branch matches', () => {
  assert.equal(isContributeBranch('octo/contribute/foo'), true);
});

test('non-contribute branch is rejected', () => {
  assert.equal(isContributeBranch('octo/feature'), false);
});

test('branch without a login prefix is rejected', () => {
  assert.equal(isContributeBranch('contribute/foo'), false);
});

test('main is rejected', () => {
  assert.equal(isContributeBranch('main'), false);
});

test('nested prefix before contribute is rejected', () => {
  assert.equal(isContributeBranch('a/b/contribute/c'), false);
});

for (const [name, draft, calls] of [['a ready contribute PR gets auto-merge', false, 1], ['a draft contribute PR does not', true, 0]]) {
  test(name, async () => {
    const queries = [];
    const github = { graphql: async (...args) => queries.push(args) };
    await enable({ github, context: { payload: { pull_request: { draft, head: { ref: 'octo/contribute/foo' }, node_id: 'PR_1' } } }, core: {} });
    assert.equal(queries.length, calls);
  });
}

const OWNER = ownerLogin({ owner: 'owner' });
const HOLD = { body: '<!-- copilot-review-hold:5 -->\nheld', created_at: '2026-01-01T10:00:00Z', user: { login: 'bot', type: 'Bot' } };
const APPROVED = { body: ' Approved ', created_at: '2026-01-01T11:00:00Z', user: { login: OWNER, type: 'User' } };

function resumeFixture({ comments = [HOLD, APPROVED], reviews = [], gate = 'success', pr = {}, payload } = {}) {
  const queries = [];
  const warnings = [];
  const prData = { number: 7, node_id: 'PR_7', state: 'open', draft: false, auto_merge: null, head: { ref: 'octo/contribute/foo', sha: 'abc' }, ...pr };
  const github = {
    paginate: async (method) => method.items,
    graphql: async (query, variables) => queries.push([query, variables]),
    rest: {
      pulls: { get: async () => ({ data: prData }), listReviews: { items: reviews } },
      issues: { listComments: { items: comments } },
      repos: { getCombinedStatusForRef: async () => ({ data: { statuses: [{ context: 'codeowner-review', state: gate }] } }) },
    },
  };
  const context = { repo: { owner: 'owner', repo: 'r' }, payload: payload ?? { issue: { number: 7 } } };
  return { github, context, core: { warning: (message) => warnings.push(message) }, queries, warnings };
}

for (const [name, options, enabled] of [
  ['an owner approval comment after a Copilot hold turns auto-merge on', {}, true],
  ['an owner approving review after a Copilot hold turns auto-merge on', { comments: [HOLD], reviews: [{ user: { login: OWNER }, state: 'APPROVED', submitted_at: '2026-01-01T11:00:00Z' }] }, true],
  ['a PR event payload works as well as an issue payload', { payload: { pull_request: { number: 7, node_id: 'PR_7', state: 'open', draft: false, auto_merge: null, head: { ref: 'octo/contribute/foo', sha: 'abc' } } } }, true],
  ['no hold comment leaves auto-merge alone', { comments: [APPROVED] }, false],
  ['an approval comment from before the hold does not count', { comments: [{ ...APPROVED, created_at: '2026-01-01T09:00:00Z' }, HOLD] }, false],
  ['an approval comment from someone else does not count', { comments: [HOLD, { ...APPROVED, user: { login: 'other', type: 'User' } }] }, false],
  ['an approval comment from a bot does not count', { comments: [HOLD, { ...APPROVED, user: { login: OWNER, type: 'Bot' } }] }, false],
  ['a review that does not approve does not count', { comments: [HOLD], reviews: [{ user: { login: OWNER }, state: 'COMMENTED', submitted_at: '2026-01-01T11:00:00Z' }] }, false],
  ['a gate that has not passed leaves auto-merge off', { gate: 'pending' }, false],
  ['a PR with auto-merge on is left alone', { pr: { auto_merge: {} } }, false],
  ['a draft PR is left alone', { pr: { draft: true } }, false],
  ['a closed PR is left alone', { pr: { state: 'closed' } }, false],
  ['a non-contribute branch is left alone', { pr: { head: { ref: 'octo/feature', sha: 'abc' } } }, false],
]) {
  test(name, async () => {
    const f = resumeFixture(options);
    await resumeAutoMerge(f);
    assert.deepEqual(f.queries.map(([, variables]) => variables), enabled ? [{ id: 'PR_7', head: 'abc' }] : []);
  });
}

test('a failed resume only warns', async () => {
  const f = resumeFixture();
  f.github.graphql = async () => {
    throw new Error('denied');
  };
  await resumeAutoMerge(f);
  assert.deepEqual(f.warnings, ['Failed to enable auto-merge: denied']);
});
