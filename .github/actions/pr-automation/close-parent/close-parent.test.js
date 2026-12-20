const test = require('node:test');
const assert = require('node:assert/strict');
const { closeCompletedParent, reopenParent, reopenParentsWithOpenSubIssues, CHECK_COMMENT, REOPEN_COMMENT } = require('./close-parent.js');

async function run({ parent = { number: 5, state: 'open', body: '' }, children = [], comments = [], parentError } = {}) {
  const calls = [];
  const client = {
    paginate: async (route) => (route.includes('/sub_issues') ? children : comments),
    request: async () => {
      if (parentError) throw parentError;
      return { data: parent };
    },
    rest: {
      issues: {
        createComment: async ({ issue_number, body }) => calls.push(['comment', issue_number, body]),
        update: async ({ issue_number, state, state_reason }) => calls.push(['update', issue_number, state, state_reason]),
      },
    },
  };
  const context = { repo: { owner: 'o', repo: 'r' }, payload: { issue: { number: 7 } } };
  await closeCompletedParent({ client, context, core: { info() {} } });
  return calls;
}

const done = (reason = 'completed') => ({ state: 'closed', state_reason: reason });
const open = { number: 5, state: 'open' };

test('comments once and never closes the parent when every sub-issue is closed', async () => {
  const check = ['comment', 5, CHECK_COMMENT];
  assert.deepEqual(await run({ parent: { ...open, body: '- [x] a' }, children: [done(), done('not_planned')] }), [check]);
  assert.deepEqual(await run({ parent: { ...open, body: '- [ ] more' }, children: [done()] }), [check]);
  assert.deepEqual(await run({ parent: open, children: [done()], comments: [{ body: CHECK_COMMENT }] }), []);
  assert.equal(CHECK_COMMENT, "[LLM] All sub-issues are closed. Check whether this issue's goal is done, then close it.");
});

test('leaves the parent alone when a sub-issue is open, it has none, or the parent is closed or missing', async () => {
  assert.deepEqual(await run({ parent: open, children: [done(), { state: 'open' }] }), []);
  assert.deepEqual(await run({ parent: open, children: [] }), []);
  assert.deepEqual(await run({ parent: { number: 5, state: 'closed' }, children: [done()] }), []);
  assert.deepEqual(await run({ parentError: Object.assign(new Error('none'), { status: 404 }), children: [done()] }), []);
  await assert.rejects(run({ parentError: Object.assign(new Error('boom'), { status: 500 }) }));
});

function reopenClient({ parent, issues = [], children = {} }) {
  const calls = [];
  const client = {
    paginate: async (route, params) => (route.includes('/sub_issues') ? children[params.issue_number] : issues),
    request: async () => ({ data: parent }),
    rest: {
      issues: {
        createComment: async ({ issue_number, body }) => calls.push(['comment', issue_number, body]),
        update: async ({ issue_number, state }) => calls.push(['update', issue_number, state]),
      },
    },
  };
  return { calls, args: { client, context: { repo: { owner: 'o', repo: 'r' }, payload: { issue: { number: 7 } } }, core: { info() {} } } };
}

test('a reopened sub-issue reopens a parent closed as completed only', async () => {
  const closed = { number: 5, state: 'closed', state_reason: 'completed' };
  const hit = reopenClient({ parent: closed });
  await reopenParent(hit.args);
  assert.deepEqual(hit.calls, [['comment', 5, REOPEN_COMMENT], ['update', 5, 'open']]);
  for (const parent of [{ ...closed, state_reason: 'not_planned' }, { number: 5, state: 'open' }]) {
    const miss = reopenClient({ parent });
    await reopenParent(miss.args);
    assert.deepEqual(miss.calls, []);
  }
});

test('the sweep reopens a recent completed issue that has an open sub-issue', async () => {
  const issue = (number, extra = {}) => ({ number, state_reason: 'completed', sub_issues_summary: { total: 2 }, ...extra });
  const { calls, args } = reopenClient({
    issues: [issue(1), issue(2), issue(3, { state_reason: 'not_planned' }), issue(4, { sub_issues_summary: { total: 0 } }), issue(5, { pull_request: {} })],
    children: { 1: [{ state: 'closed' }, { state: 'open' }], 2: [{ state: 'closed' }, { state: 'closed' }] },
  });
  await reopenParentsWithOpenSubIssues(args);
  assert.deepEqual(calls, [['comment', 1, REOPEN_COMMENT], ['update', 1, 'open']]);
});

test('a parent in another repo of the owner is read and commented on in its own repo', async () => {
  const routes = [];
  const comments = [];
  const client = {
    paginate: async (route, params) => {
      routes.push([route, params.owner, params.repo, params.issue_number]);
      return route.includes('/sub_issues') ? [{ state: 'closed', state_reason: 'completed' }] : [];
    },
    request: async () => ({ data: { number: 4076, state: 'open', repository_url: 'https://api.github.com/repos/o/prompts' } }),
    rest: { issues: { createComment: async ({ owner, repo, issue_number }) => comments.push([owner, repo, issue_number]) } },
  };
  const context = { repo: { owner: 'o', repo: 'ci' }, payload: { issue: { number: 514 } } };
  await closeCompletedParent({ client, context, core: { info() {} } });
  assert.deepEqual(routes[0], ['GET /repos/{owner}/{repo}/issues/{issue_number}/sub_issues', 'o', 'prompts', 4076]);
  assert.deepEqual(comments, [['o', 'prompts', 4076]]);
});
