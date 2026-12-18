const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { plan, STEPS } = require('../../../automation/pipeline.js');
const { planArgs } = require('../../../automation/plan-args.js');
const { PROJECT_ID, STATUS_FIELD_ID, STATUS_OPTION, START_DATE_FIELD_ID, TARGET_DATE_FIELD_ID, findPullRequest, isBlocked, isReleasePr, resolveStatus, setStatus, sync } = require('./sync-project-status.js');

const openPr = { state: 'OPEN', isDraft: false, reviewDecision: null };
const reviewedAs = (...states) => ({ latestOpinionatedReviews: { nodes: states.map((state) => ({ state })) } });

test('an open PR with an unresolved review thread is In Progress, even when approved', () => {
  const unresolved = { reviewThreads: { nodes: [{ isResolved: false, isOutdated: false }] } };
  const resolved = { reviewThreads: { nodes: [{ isResolved: true, isOutdated: false }, { isResolved: false, isOutdated: true }] } };
  assert.equal(resolveStatus({ ...openPr, ...unresolved }), '47fc9ee4');
  assert.equal(resolveStatus({ ...openPr, ...reviewedAs('APPROVED'), ...unresolved }, true), '47fc9ee4');
  assert.equal(resolveStatus({ ...openPr, ...resolved }), '432b1b61');
});

test('an approved PR with an unresolved review thread is In Review when a human approval lets the thread bypass', () => {
  const unresolved = { reviewThreads: { nodes: [{ isResolved: false, isOutdated: false }] } };
  assert.equal(resolveStatus({ ...openPr, ...reviewedAs('APPROVED'), ...unresolved }, true, true), resolveStatus({ ...openPr, ...reviewedAs('APPROVED') }, true));
  assert.equal(resolveStatus({ ...openPr, ...unresolved }, false, false), '47fc9ee4');
});

test('a human review comment on the head commit keeps an open PR In Progress until the author pushes or re-requests review', () => {
  const review = (over = {}) => ({ state: 'COMMENTED', body: 'Please rename this', author: { login: 'rev', __typename: 'User' }, commit: { oid: 'head' }, ...over });
  const pr = (reviews, over = {}) => ({ ...openPr, headRefOid: 'head', author: { login: 'me' }, reviewRequests: { nodes: [] }, reviews: { nodes: reviews }, ...over });
  assert.equal(resolveStatus(pr([review()])), '47fc9ee4');
  assert.equal(resolveStatus(pr([review()]), true), '47fc9ee4');
  assert.equal(resolveStatus(pr([review({ commit: { oid: 'old' } })])), '432b1b61');
  assert.equal(resolveStatus(pr([review({ body: '' })])), '432b1b61');
  assert.equal(resolveStatus(pr([review({ author: { login: 'bot', __typename: 'Bot' } })])), '432b1b61');
  assert.equal(resolveStatus(pr([review({ author: { login: 'me', __typename: 'User' } })])), '432b1b61');
  assert.equal(resolveStatus(pr([review(), review({ state: 'APPROVED', body: '' })])), '432b1b61');
  assert.equal(resolveStatus(pr([review()], { reviewRequests: { nodes: [{ requestedReviewer: { login: 'rev' } }] } })), '432b1b61');
});

test('open draft PR maps to In Progress and open ready PR to Review', () => {
  assert.equal(resolveStatus({ ...openPr, isDraft: true }), '47fc9ee4');
  assert.equal(resolveStatus(openPr), '432b1b61');
});

test('approved PR maps to Approved unless changes are also requested', () => {
  assert.equal(resolveStatus({ ...openPr, ...reviewedAs('APPROVED') }, true), 'c6f50cd1');
  assert.equal(resolveStatus({ ...openPr, ...reviewedAs('APPROVED', 'CHANGES_REQUESTED') }, true), '432b1b61');
});

test('PR maps to Approved once codeowner-review passes, with or without an approving review', () => {
  assert.equal(resolveStatus({ ...openPr, ...reviewedAs('APPROVED') }, false), '432b1b61');
  assert.equal(resolveStatus({ ...openPr, ...reviewedAs('APPROVED') }, true), 'c6f50cd1');
  assert.equal(resolveStatus(openPr, true), 'c6f50cd1');
  assert.equal(resolveStatus({ ...openPr, ...reviewedAs('CHANGES_REQUESTED') }, true), '432b1b61');
});

test('blocked PRs keep their draft, review or approved status', () => {
  for (const blocker of [{ reviewDecision: 'CHANGES_REQUESTED' }]) {
    assert.equal(resolveStatus({ ...openPr, ...blocker }), '432b1b61');
    assert.equal(resolveStatus({ ...openPr, ...blocker, isDraft: true }), '47fc9ee4');
  }
  assert.equal(resolveStatus({ ...openPr, ...reviewedAs('APPROVED'), isDraft: true }, true), '47fc9ee4');
});

test('PR in the merge queue maps to In Queue', () => {
  assert.equal(resolveStatus({ ...openPr, ...reviewedAs('APPROVED'), isInMergeQueue: true }, true), '8fd4072b');
});

test('closed or merged PR maps to Done even with requested changes', () => {
  const reviewDecision = 'CHANGES_REQUESTED';
  assert.equal(resolveStatus({ ...openPr, state: 'CLOSED', reviewDecision }), '98236657');
  assert.equal(resolveStatus({ ...openPr, state: 'MERGED', reviewDecision }), '98236657');
  assert.equal(resolveStatus({ ...openPr, state: 'MERGED', isInMergeQueue: true }), '98236657');
});

test('status resolution never references the Triage option', () => {
  const source = fs.readFileSync(path.join(__dirname, 'sync-project-status.js'), 'utf8');
  assert.doesNotMatch(source, /triage/i);
});

test('PR is blocked by requested changes only', () => {
  assert.equal(isBlocked({ ...openPr, reviewDecision: 'CHANGES_REQUESTED' }), true);
  assert.equal(isBlocked({ ...openPr, reviewDecision: 'APPROVED' }), false);
});

const run = { head_sha: 'abc', head_branch: 'fix', head_repository: { full_name: 'fork/r' } };
const listed = (number, { sha = 'abc', ref = 'fix', repo = 'fork/r' } = {}) => ({ number, head: { sha, ref, repo: repo && { full_name: repo } } });
const lookup = (open) => findPullRequest({ paginate: async () => open, rest: { pulls: { list() {} } } }, { payload: { workflow_run: run }, repo: { owner: 'o', repo: 'r' } });

test('a workflow run maps to the open PR with its head sha, branch and repo', async () => {
  const open = [listed(1, { sha: 'other' }), listed(2, { ref: 'other' }), listed(3, { repo: 'other/r' }), listed(4, { repo: null }), listed(5)];
  assert.equal((await lookup(open)).number, 5);
});

test('a workflow run with no matching PR or more than one finds none', async () => {
  assert.equal(await lookup([listed(1, { sha: 'other' })]), undefined);
  assert.equal(await lookup([listed(1), listed(2)]), undefined);
});

test('a PR comment event loads the PR with pulls.get', async () => {
  const github = { rest: { pulls: { get: async ({ pull_number }) => ({ data: { number: pull_number, labels: ['fresh'] } }) } } };
  const repo = { owner: 'o', repo: 'r' };
  assert.deepEqual(await findPullRequest(github, { payload: { issue: { number: 8 } }, repo }), { number: 8, labels: ['fresh'] });
});

test('a PR review event uses the payload PR', async () => {
  const pull_request = { number: 9, labels: ['fresh'] };
  assert.equal(await findPullRequest({}, { payload: { pull_request, review: { state: 'approved' } }, repo: { owner: 'o', repo: 'r' } }), pull_request);
});

const actionNames = () => fs.readFileSync(path.join(__dirname, 'action.yml'), 'utf8').split('\n    - name: ').slice(1);
const stepsFor = (...args) => plan(planArgs(...args));

test('the codeowner review gate runs on pull_request_review events', () => {
  assert.ok(stepsFor('pull_request_review', 'submitted').includes('Codeowner review gate'));
});

test('an empty automation token skips only its steps, then fails the job', () => {
  const tokenSteps = STEPS.filter((step) => step.client === 'automation');
  assert.equal(tokenSteps.length, 14);
  const events = [['pull_request', 'opened'], ['pull_request', 'closed'], ['pull_request_review', 'submitted'], ['issues', 'closed'], ['issues', 'reopened'], ['schedule', ''], ['merge_group', ''], ['check_run', 'completed'], ['workflow_run', 'completed']];
  for (const [event, action] of events) {
    const names = stepsFor(event, action, { automationToken: '', closedPrs: '[1]', payload: { issue: { pull_request: {} }, workflow_run: { name: 'CI' }, check_run: { conclusion: 'failure' } } });
    for (const step of tokenSteps) assert.ok(!names.includes(step.name), `${step.name} on ${event}`);
  }
  const steps = actionNames();
  assert.ok(steps.findIndex((step) => step.startsWith('Run the PR automation steps')) < steps.length - 1);
  assert.match(steps.at(-1), /^Fail on an empty automation token\n      if: \$\{\{ !cancelled\(\) && inputs.automation-token == '' \}\}\n      shell: bash\n      run: \|\n        echo "::error::[^\n]*\n        exit 1\n$/);
});

test('the project status sync runs on PR comment events', () => {
  assert.ok(stepsFor('issue_comment', 'created', { payload: { issue: { pull_request: {} } } }).includes('Sync project status'));
  assert.ok(!stepsFor('issue_comment', 'created', { payload: { issue: {} } }).includes('Sync project status'));
});

test('the project status sync runs on every PR event and the workflow runs the codeowner gate handles', () => {
  assert.ok(stepsFor('pull_request', 'opened').includes('Sync project status'));
  for (const name of ['CI', 'Running Copilot Code Review', 'Other']) {
    const names = stepsFor('workflow_run', 'completed', { payload: { workflow_run: { name } } });
    assert.equal(names.includes('Sync project status'), names.includes('Codeowner review gate'), name);
    assert.equal(names.includes('Sync project status'), name !== 'Other', name);
  }
});

test('blocked labelling also runs on a review, so an approval clears the threads label', () => {
  assert.ok(stepsFor('pull_request_review', 'submitted').includes('Label blocked PR'));
});

test('blocked labelling runs on every open PR event and cannot skip the later steps', () => {
  for (const action of ['opened', 'reopened', 'edited', 'synchronize', 'labeled', 'unlabeled']) assert.ok(stepsFor('pull_request', action).includes('Label blocked PR'), action);
  assert.ok(!stepsFor('pull_request', 'closed').includes('Label blocked PR'));
  assert.ok(!stepsFor('pull_request', 'reconcile', { payload: { action: 'requested' } }).includes('Label blocked PR'));
  assert.ok(stepsFor('pull_request', 'reconcile', { payload: { action: 'completed' } }).includes('Label blocked PR'));
  assert.equal(STEPS.find((step) => step.name === 'Label blocked PR').continueOnError, true);
});

const trackedGithub = () => {
  const queries = [];
  const github = {
    graphql: async (query) => {
      queries.push(query);
      return { addProjectV2ItemById: { item: { id: 'new-item' } } };
    },
  };
  return { github, queries };
};
const inProject = (optionId) => ({ id: 'PR_1', projectItems: { nodes: [{ id: 'item', project: { id: 'other' } }, { id: 'item', project: { id: PROJECT_ID }, fieldValueByName: { optionId } }] } });

test('status already set on the project item makes no GraphQL call', async () => {
  const { github, queries } = trackedGithub();
  await setStatus(github, inProject('432b1b61'), '432b1b61');
  assert.equal(queries.length, 0);
});

test('a different status on an existing project item is updated without adding it again', async () => {
  const { github, queries } = trackedGithub();
  await setStatus(github, inProject('47fc9ee4'), '432b1b61');
  assert.equal(queries.length, 1);
  assert.match(queries[0], /updateProjectV2ItemFieldValue/);
});

test('a PR missing from the project is added then given its status', async () => {
  const { github, queries } = trackedGithub();
  await setStatus(github, { id: 'PR_1', projectItems: { nodes: [{ id: 'x', project: { id: 'other' } }] } }, '432b1b61');
  assert.equal(queries.length, 2);
  assert.match(queries[0], /addProjectV2ItemById/);
  assert.match(queries[1], /updateProjectV2ItemFieldValue/);
});

const syncIssueEvent = async (payload) => {
  const { github, queries } = trackedGithub();
  const variables = [];
  const graphql = github.graphql;
  github.graphql = async (query, vars) => {
    variables.push(vars);
    return graphql(query, vars);
  };
  await sync({ github, context: { eventName: 'issues', repo: { owner: 'o', repo: 'r' }, payload }, core: { info() {} } });
  return { queries, variables };
};

test('an opened issue is added to the project without a status', async () => {
  const { queries, variables } = await syncIssueEvent({ action: 'opened', issue: { node_id: 'I_1' } });
  assert.equal(queries.length, 1);
  assert.match(queries[0], /addProjectV2ItemById/);
  assert.equal(variables[0].contentId, 'I_1');
});

test('a bot or Dependency Dashboard issue is not added to the project', async () => {
  for (const issue of [{ user: { type: 'Bot' } }, { user: { type: 'User' }, title: 'Dependency Dashboard' }]) {
    assert.equal((await syncIssueEvent({ action: 'opened', issue: { node_id: 'I_1', ...issue } })).queries.length, 0);
  }
});

test('a transferred issue adds the issue in the destination repo unless it is private', async () => {
  const changes = (isPrivate) => ({ new_issue: { node_id: 'I_2' }, new_repository: { private: isPrivate } });
  const { variables } = await syncIssueEvent({ action: 'transferred', issue: { node_id: 'I_1' }, changes: changes(false) });
  assert.equal(variables[0].contentId, 'I_2');
  assert.equal((await syncIssueEvent({ action: 'transferred', issue: { node_id: 'I_1' }, changes: changes(true) })).queries.length, 0);
});

const syncStatusChange = async (status, { action = 'status_changed', staleStatus = { name: 'Done' }, user = { type: 'User' }, itemOptionId } = {}) => {
  const calls = [];
  const github = {
    graphql: async (query, vars) => {
      calls.push({ query, vars });
      if (/options/.test(query)) {
        return { project: { field: { options: [{ id: STATUS_OPTION.IN_PROGRESS, name: 'In Progress' }, { id: 'opt-back', name: 'Backlog' }] } }, issue: { projectItems: { nodes: [{ id: 'item', project: { id: PROJECT_ID }, fieldValueByName: { optionId: itemOptionId } }] } } };
      }
      return { addProjectV2ItemById: { item: { id: 'item' } } };
    },
  };
  github.rest = { issues: { get: async ({ owner, repo, issue_number: number }) => {
    calls.push({ query: 'rest', vars: { owner, repo, number } });
    return { data: { status, issue_field_values: [] } };
  } } };
  github.request = async () => ({});
  const payload = { action, issue: { number: 5, node_id: 'I_1', title: 't', user, status: staleStatus } };
  await sync({ github, context: { eventName: 'issues', repo: { owner: 'o', repo: 'r' }, payload }, core: { info() {} } });
  return calls.filter(({ query }) => /updateProjectV2ItemFieldValue/.test(query));
};

test('an issue status change sets the board status option with the same name, ignoring case', async () => {
  const [update, start, ...rest] = await syncStatusChange({ name: 'In progress', category: 'started' });
  assert.equal(rest.length, 0);
  assert.equal(start.vars.fieldId, START_DATE_FIELD_ID);
  assert.deepEqual([update.vars.itemId, update.vars.optionId], ['item', STATUS_OPTION.IN_PROGRESS]);
});

test('an issue status change uses the current issue status, not the event snapshot', async () => {
  const [update] = await syncStatusChange({ name: 'Backlog' }, { staleStatus: { name: 'In progress' } });
  assert.equal(update.vars.optionId, 'opt-back');
});

test('an issue status change leaves the item alone when no option matches or it already matches', async () => {
  assert.equal((await syncStatusChange({ name: 'Todo' })).length, 0);
  assert.equal((await syncStatusChange(null)).length, 0);
  assert.equal((await syncStatusChange({ name: 'Backlog' }, { itemOptionId: 'opt-back' })).length, 0);
  assert.equal((await syncStatusChange({ name: 'Backlog' }, { user: { type: 'Bot' } })).length, 0);
});

test('a reopened issue gets the board status of its current issue status, or Backlog when that is Done or missing', async () => {
  const updated = async (status) => (await syncStatusChange(status, { action: 'reopened' })).filter(({ vars }) => vars.fieldId === STATUS_FIELD_ID).map(({ vars }) => vars.optionId);
  assert.deepEqual(await updated({ name: 'In progress' }), [STATUS_OPTION.IN_PROGRESS]);
  assert.deepEqual(await updated({ name: 'Done' }), ['opt-back']);
  assert.deepEqual(await updated(null), ['opt-back']);
});

test('a scheduled run moves open issues off Done on the board and warns when one fails', async () => {
  const done = { id: 'item', project: { id: PROJECT_ID }, fieldValueByName: { optionId: STATUS_OPTION.DONE } };
  const issues = [{ number: 1, id: 'I_1', projectItems: { nodes: [done] } }, { number: 2, id: 'I_2', projectItems: { nodes: [{ ...done, fieldValueByName: { optionId: 'opt-prog' } }] } }, { number: 3, id: 'I_3', projectItems: { nodes: [done] } }];
  const updates = [];
  const warnings = [];
  const github = {
    graphql: async (query, vars) => {
      if (/updateProjectV2ItemFieldValue/.test(query)) {
        updates.push(vars);
        return {};
      }
      if (/options/.test(query)) {
        if (vars.issueId === 'I_3') {
          throw new Error('boom');
        }
        return { project: { field: { options: [{ id: 'opt-back', name: 'Backlog' }] } }, issue: { projectItems: { nodes: [done] } } };
      }
      if (/issues\(/.test(query)) {
        return { repository: { issues: { nodes: issues, pageInfo: { hasNextPage: false } } } };
      }
      return { repository: { pullRequests: { nodes: [], pageInfo: { hasNextPage: false } } } };
    },
    rest: { issues: { get: async () => ({ data: { status: { name: 'Done' } } }) } },
  };
  await sync({ github, context: { eventName: 'schedule', repo: { owner: 'o', repo: 'r' }, payload: {} }, core: { info() {}, warning: (m) => warnings.push(m) } });
  assert.deepEqual(updates.map(({ itemId, optionId }) => [itemId, optionId]), [['item', 'opt-back']]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /#3/);
});

test('the project sync runs on issue events and the workflow triggers on opened, transferred and status changed issues', () => {
  assert.ok(stepsFor('issues', 'opened').includes('Sync project status'));

  const workflow = fs.readFileSync(path.join(__dirname, '../../workflows/project-automation.yml'), 'utf8');
  assert.match(workflow, /issues:\n    types: \[opened, closed, reopened, transferred, status_changed\]/);
  assert.match(workflow, /github\.event\.action == 'status_changed' && format\('issue-status-\{0\}', github\.event\.issue\.number\) \|\| /);
  for (const action of ['closed', 'reopened']) assert.ok(stepsFor('issues', action).includes('Check dependencies'), action);
  assert.ok(!stepsFor('issues', 'opened').includes('Check dependencies'));
});

test('release-please PRs are recognised by their branch', () => {
  assert.equal(isReleasePr({ payload: { pull_request: { head: { ref: 'release-please--branches--main' } } } }), true);
  assert.equal(isReleasePr({ payload: { workflow_run: { head_branch: 'release-please--branches--main' } } }), true);
  assert.equal(isReleasePr({ payload: { pull_request: { head: { ref: 'alexfayers/fix' } } } }), false);
});

test('a scheduled run sets each open PR status from its state, skips correct ones and adds no release PR to the board', async () => {
  const item = (optionId) => ({ projectItems: { nodes: [{ id: 'item', project: { id: PROJECT_ID }, fieldValueByName: { optionId } }] } });
  const nodes = [
    { id: 'P1', ...openPr, headRefName: 'fix', headRefOid: 's1', ...item('47fc9ee4') },
    { id: 'P2', ...openPr, headRefName: 'ok', headRefOid: 's2', ...item('432b1b61') },
    { id: 'P3', ...openPr, headRefName: 'release-please--branches--main', headRefOid: 's3', ...item('47fc9ee4') },
    { id: 'P4', ...openPr, headRefName: 'release-please--branches--main', headRefOid: 's4', projectItems: { nodes: [] } },
  ];
  const updates = [];
  const github = {
    graphql: async (query, variables) => {
      assert.doesNotMatch(query, /addProjectV2ItemById/);
      if (/updateProjectV2ItemFieldValue/.test(query)) {
        updates.push(variables.optionId);
        return {};
      }
      return { repository: /issues\(/.test(query) ? { issues: { nodes: [], pageInfo: { hasNextPage: false } } } : { pullRequests: { nodes, pageInfo: { hasNextPage: false } } } };
    },
    rest: { repos: { getCombinedStatusForRef: async () => ({ data: { statuses: [] } }) } },
  };
  await sync({ github, context: { eventName: 'schedule', repo: { owner: 'o', repo: 'r' }, payload: {} }, core: { info() {} } });
  assert.deepEqual(updates, ['432b1b61', '432b1b61']);
});

test('a scheduled run sets Done again on each closed issue on the board that is not Done', async () => {
  const item = (optionId) => ({ projectItems: { nodes: [{ id: 'item', project: { id: PROJECT_ID }, fieldValueByName: { optionId } }] } });
  const nodes = [
    { id: 'I1', number: 1, ...item(STATUS_OPTION.IN_PROGRESS) },
    { id: 'I2', number: 2, ...item(STATUS_OPTION.DONE) },
    { id: 'I3', number: 3, projectItems: { nodes: [] } },
  ];
  const updates = [];
  const github = {
    graphql: async (query, variables) => {
      assert.doesNotMatch(query, /addProjectV2ItemById/);
      if (/updateProjectV2ItemFieldValue/.test(query)) {
        updates.push([variables.itemId, variables.optionId]);
        return {};
      }
      if (/issues\(/.test(query)) {
        return { repository: { issues: { nodes: /CLOSED/.test(query) ? nodes : [], pageInfo: { hasNextPage: false } } } };
      }
      return { repository: { pullRequests: { nodes: [], pageInfo: { hasNextPage: false } } } };
    },
  };
  await sync({ github, context: { eventName: 'schedule', repo: { owner: 'o', repo: 'r' }, payload: {} }, core: { info() {}, warning() {} } });
  assert.deepEqual(updates, [['item', STATUS_OPTION.DONE]]);
});

test('a scheduled run adds each open issue missing from the project, except bot and Dependency Dashboard issues', async () => {
  const issue = (id, extra = {}) => ({ id, number: 1, title: 't', author: { __typename: 'User' }, projectItems: { nodes: [] }, ...extra });
  const nodes = [
    issue('I1'),
    issue('I2', { projectItems: { nodes: [{ id: 'item', project: { id: PROJECT_ID } }] } }),
    issue('I3', { projectItems: { nodes: [{ id: 'other', project: { id: 'PVT_other' } }] } }),
    issue('I4', { author: { __typename: 'Bot' } }),
    issue('I5', { title: 'Dependency Dashboard' }),
  ];
  const added = [];
  const github = {
    graphql: async (query, variables) => {
      if (/addProjectV2ItemById/.test(query)) {
        added.push(variables.contentId);
        return { addProjectV2ItemById: { item: { id: 'new' } } };
      }
      const isIssues = /issues\(/.test(query);
      const connection = { nodes: isIssues ? nodes : [], pageInfo: { hasNextPage: false } };
      return { repository: isIssues ? { issues: connection } : { pullRequests: connection } };
    },
  };
  await sync({ github, context: { eventName: 'schedule', repo: { owner: 'o', repo: 'r' }, payload: {} }, core: { info() {}, warning() {} } });
  assert.deepEqual(added, ['I1', 'I3']);
});

test('a release PR event adds no board item', async () => {
  const updates = [];
  const github = {
    graphql: async (query) => {
      if (/addProjectV2ItemById|updateProjectV2ItemFieldValue/.test(query)) {
        updates.push(query);
        return {};
      }
      return { repository: { pullRequest: { id: 'P1', ...openPr, headRefName: 'release-please--branches--main', headRefOid: 's1', projectItems: { nodes: [] } } } };
    },
    rest: { repos: { getCombinedStatusForRef: async () => ({ data: { statuses: [] } }) } },
  };
  const payload = { pull_request: { number: 1, head: { ref: 'release-please--branches--main' } } };
  await sync({ github, context: { eventName: 'pull_request', repo: { owner: 'o', repo: 'r' }, payload }, core: { info() {} } });
  assert.deepEqual(updates, []);
});

test('the dependency check writes unblocked after the other writers, and the template status comes before the conflict labels', () => {
  const names = STEPS.map((step) => step.name);
  const at = (name) => names.indexOf(name);
  assert.ok(at('Check dependencies') > Math.max(at('Label blocked PR'), at('Label conflicting PR')));
  assert.ok(at('Check the PR template') >= 0 && at('Check the PR template') < at('Label conflicting PR'));
  for (const name of ['Check dependencies', 'Check the PR template']) assert.equal(STEPS[at(name)].always, true, name);
  assert.ok(stepsFor('repository_dispatch', 'dependencies-recheck').includes('Check dependencies'));
});

const today = () => new Date().toISOString().slice(0, 10);
const issueItem = (dates = {}) => ({ nodes: [{ id: 'item', project: { id: PROJECT_ID }, fieldValueByName: { optionId: STATUS_OPTION.REVIEW }, ...dates }] });

const ISSUE_START_DATE_FIELD_ID = 50651159;
const ISSUE_TARGET_DATE_FIELD_ID = 50651160;
const issueFields = [];
const issueFieldMocks = (values = []) => ({
  rest: { issues: { get: async () => ({ data: { issue_field_values: values } }) } },
  request: async (route, params) => {
    issueFields.push({ route, ...params });
    return {};
  },
});
const withValue = (id) => [{ issue_field_id: id, value: '2026-01-02' }];

const syncClosedIssue = async (projectItems, values) => {
  issueFields.length = 0;
  const updates = [];
  const github = { ...issueFieldMocks(values), graphql: async (query, vars) => {
    if (/updateProjectV2ItemFieldValue/.test(query)) {
      updates.push(vars);
      return {};
    }
    return { issue: { projectItems }, addProjectV2ItemById: { item: { id: 'new-item' } } };
  } };
  const payload = { action: 'closed', issue: { number: 7, node_id: 'I_1', title: 't', user: { type: 'User' } } };
  await sync({ github, context: { eventName: 'issues', repo: { owner: 'o', repo: 'r' }, payload }, core: { info() {} } });
  return updates;
};

test('a closed issue is set to Done with today as its Target date', async () => {
  const [status, target, ...rest] = await syncClosedIssue(issueItem());
  assert.equal(rest.length, 0);
  assert.equal(status.optionId, STATUS_OPTION.DONE);
  assert.deepEqual([target.fieldId, target.date], [TARGET_DATE_FIELD_ID, today()]);
});

test('a closed issue keeps a Target date that is already set', async () => {
  const updates = await syncClosedIssue(issueItem({ targetDate: { date: '2026-01-02' } }));
  assert.deepEqual(updates.map(({ fieldId }) => fieldId), [STATUS_FIELD_ID]);
});

test('a closed issue also gets today as its Target date issue field', async () => {
  await syncClosedIssue(issueItem());
  assert.deepEqual(issueFields, [{ route: 'POST /repos/{owner}/{repo}/issues/{issue_number}/issue-field-values', owner: 'o', repo: 'r', issue_number: 7, issue_field_values: [{ field_id: ISSUE_TARGET_DATE_FIELD_ID, value: today() }] }]);
});

test('a closed issue keeps a Target date issue field that is already set', async () => {
  await syncClosedIssue(issueItem(), withValue(ISSUE_TARGET_DATE_FIELD_ID));
  assert.deepEqual(issueFields, []);
});

test('a closed issue that keeps its project Target date leaves the issue field alone', async () => {
  await syncClosedIssue(issueItem({ targetDate: { date: '2026-01-02' } }));
  assert.deepEqual(issueFields, []);
});

test('a closed issue missing from the project is added then given Done and a Target date', async () => {
  const updates = await syncClosedIssue({ nodes: [] });
  assert.equal(updates.length, 2);
});

const syncPrWithIssues = async (pr, issues, values) => {
  const updates = [];
  const full = { id: 'P1', ...openPr, headRefName: 'fix', headRefOid: 's1', projectItems: issueItem(), ...pr, closingIssuesReferences: { nodes: issues } };
  issueFields.length = 0;
  const github = {
    ...issueFieldMocks(values),
    graphql: async (query, vars) => {
      if (/updateProjectV2ItemFieldValue/.test(query)) {
        updates.push(vars);
        return {};
      }
      return { repository: { pullRequest: full }, addProjectV2ItemById: { item: { id: 'new-item' } } };
    },
    rest: { ...issueFieldMocks(values).rest, repos: { getCombinedStatusForRef: async () => ({ data: { statuses: [] } }) } },
  };
  await sync({ github, context: { eventName: 'pull_request', repo: { owner: 'o', repo: 'r' }, payload: { pull_request: { number: 1 } } }, core: { info() {} } });
  return updates.filter(({ fieldId }) => fieldId === START_DATE_FIELD_ID);
};
const linked = (dates) => ({ id: 'I_1', number: 4, repository: { name: 'r2', owner: { login: 'o2' } }, state: 'OPEN', projectItems: issueItem(dates) });

test('an open PR sets today as the Start date of its linked open issues', async () => {
  const [start, ...rest] = await syncPrWithIssues({}, [linked()]);
  assert.equal(rest.length, 0);
  assert.equal(start.date, today());
});

test('an open PR also sets the Start date issue field of its linked issue', async () => {
  await syncPrWithIssues({}, [linked()]);
  assert.deepEqual(issueFields, [{ route: 'POST /repos/{owner}/{repo}/issues/{issue_number}/issue-field-values', owner: 'o2', repo: 'r2', issue_number: 4, issue_field_values: [{ field_id: ISSUE_START_DATE_FIELD_ID, value: today() }] }]);
});

test('a linked issue keeps a Start date issue field that is already set', async () => {
  await syncPrWithIssues({}, [linked()], withValue(ISSUE_START_DATE_FIELD_ID));
  assert.deepEqual(issueFields, []);
});

test('a linked issue keeps a Start date that is already set', async () => {
  assert.equal((await syncPrWithIssues({}, [linked({ startDate: { date: '2026-01-02' } })])).length, 0);
});

test('a closed PR or a closed linked issue gets no Start date', async () => {
  assert.equal((await syncPrWithIssues({ state: 'MERGED' }, [linked()])).length, 0);
  assert.equal((await syncPrWithIssues({}, [{ ...linked(), state: 'CLOSED' }])).length, 0);
});
