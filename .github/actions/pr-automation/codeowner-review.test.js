const test = require('node:test');
const assert = require('node:assert/strict');
const { gate, recover } = require('./codeowner-review.js');
const { approvalComment, owner: OWNER } = require('../../review.json');
const { apps } = require('../../repos.json');

process.env.REVIEW_OWNERS = '/prompts/ @alice bob';

const CODEOWNERS = `*.md @${OWNER}\n/src/*/prompts/**/rules/ @${OWNER} @friend\n/src/*/prompts/**/skills/ @${OWNER} @friend\n/src/*/prompts/**/skills/pi-help/ @${OWNER}\n/src/*/prompts/**/rules/hooks*.md @${OWNER}\na**b/ @friend\na?c @friend\n`;

const COPILOT_RECOMMENDS = ['copilot-pull-request-reviewer[bot]', 'COMMENTED', true, 'abc', '### Approval recommended'];
const COPILOT_CHANGES = { copilotApproved: false, reviews: [['copilot-pull-request-reviewer[bot]', 'COMMENTED', true, 'abc', '### Changes recommended']] };

function fixture({ author, files, reviews = [], labels = ['review:agent'], branch = 'feature', requested = [], draft = false, permission = 'none', codeowners = CODEOWNERS, events = [], suites = [], createdAt = '2020-01-01T00:00:00Z', copilotComments = [], eventName = 'pull_request', copilotApproved = true, labelEvents = labels.filter((name) => name.startsWith('review:')).map((name) => [name, OWNER, '2020-01-01T00:00:00Z']), comments = [], collaborators = {}, activities = [], diffs = {}, authorType = 'User', requestedTeams = [], localReview = 'success', unresolvedThreads = false, tierStatuses = {} }) {
  reviews = [...(copilotApproved ? [COPILOT_RECOMMENDS] : []), ...reviews];
  const calls = [];
  const labelCalls = [];
  const requests = [];
  const removals = [];
  const warnings = [];
  const posted = [];
  const summaries = [];
  const live = { number: 7, node_id: 'n7', user: { login: author, type: authorType }, labels: labels.map((name) => ({ name })), draft, created_at: createdAt, requested_reviewers: requested.map((login) => ({ login })), requested_teams: requestedTeams.map((slug) => ({ slug })), head: { sha: 'abc', ref: branch, repo: { name: 'r', owner: { login: 'owner' } } }, base: { ref: 'main' } };
  const github = {
    request: async () => {},
    graphql: async () => ({ repository: { pullRequest: { reviewThreads: { nodes: [{ isResolved: !unresolvedThreads, isOutdated: false }] } } } }),
    paginate: async (method, params, map) => (map ? map(await method(params)) : typeof method.items === 'function' ? method.items(params) : method.items),
    rest: {
      pulls: { listFiles: { items: files.map((file) => (typeof file === 'string' ? { filename: file } : file)) }, listReviews: { items: reviews.map(([login, state, copilot, commit_id = 'abc', body = '', submitted_at = '2020-01-03T00:00:00Z'], id) => ({ id, user: { login }, state, is_copilot_code_review: copilot, commit_id, body, submitted_at })) }, listCommentsForReview: { items: copilotComments }, requestReviewers: async ({ pull_number, reviewers, team_reviewers }) => requests.push(team_reviewers ? [pull_number, reviewers, team_reviewers] : [pull_number, reviewers]), removeRequestedReviewers: async ({ pull_number, reviewers, team_reviewers }) => removals.push(team_reviewers ? [pull_number, reviewers, team_reviewers] : [pull_number, reviewers]), get: async () => ({ data: structuredClone(live) }) },
      checks: { listSuitesForRef: { items: suites.map((created_at) => ({ created_at })) } },
      repos: {
        getContent: async ({ path, ref }) => {
          if (codeowners === null) throw Object.assign(new Error('Not Found'), { status: 404 });
          return { data: { content: Buffer.from(codeowners).toString('base64'), path, ref } };
        },
        createCommitStatus: async ({ sha, context, state }) => calls.push([sha, context, state]),
        getCombinedStatusForRef: async ({ ref }) => {
          if (/^0+$/.test(ref)) throw Object.assign(new Error('No commit found'), { status: 422 });
          const state = typeof localReview === 'object' ? localReview?.[ref] : localReview;
          return { data: { statuses: state ? [{ context: 'local-review', state }] : [] } };
        },
        listCommitStatusesForRef: { items: ({ ref }) => {
          if (/^0+$/.test(ref)) throw Object.assign(new Error('No commit found'), { status: 422 });
          const state = typeof localReview === 'object' ? localReview?.[ref] : localReview;
          return [...(tierStatuses[ref] ?? []).map(([description, login, state = 'success']) => ({ context: 'review-tier', state, description, creator: { login } })), ...(state ? [{ context: 'local-review', state }] : [])];
        } },
        getCollaboratorPermissionLevel: async ({ username }) => ({ data: { permission: collaborators[username] ?? permission } }),
        listActivities: async ({ owner, repo, ref, activity_type }) => ({ data: owner === 'owner' && repo === 'r' && ref === branch && !activity_type ? activities.map(([after, timestamp, type = 'push', before]) => ({ before, after, timestamp, activity_type: type })) : [] }),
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
        addLabels: async ({ labels }) => { labelCalls.push(['addLabels', labels]); for (const name of labels) if (!live.labels.some((l) => l.name === name)) live.labels.push({ name }); },
        removeLabel: async ({ name }) => labelCalls.push(['removeLabel', name]),
        listEvents: { items: labelEvents.map(([name, login, created_at]) => ({ event: 'labeled', label: { name }, actor: { login }, created_at })) },
        addAssignees: async ({ issue_number, assignees }) => labelCalls.push(['addAssignees', issue_number, assignees]),
        removeAssignees: async ({ issue_number, assignees }) => labelCalls.push(['removeAssignees', issue_number, assignees]),
        createComment: async ({ body }) => posted.push(body),
        listComments: { items: comments.map(([login, body, created_at, type = 'User']) => ({ user: { login, type }, body, created_at })) },
        listEventsForTimeline: { items: events.map(([event, login, created_at]) => ({ event, [event === 'reviewed' ? 'user' : 'requested_reviewer']: { login }, created_at })) } },
    },
  };
  const context = { eventName, repo: { owner: 'owner', repo: 'r' }, payload: { pull_request: structuredClone(live) } };
  return { github, context, core: { warning: (message) => warnings.push(message), summary: { addRaw(text) { summaries.push(text); return this; }, write: async () => {} } }, calls, labelCalls, requests, removals, warnings, live, posted, summaries };
}

function scheduled(options = {}) {
  const f = fixture({ author: OWNER, files: ['src/llm_prompts/cli.py'], eventName: 'schedule', ...options });
  f.github.rest.pulls.list = { items: [structuredClone(f.live)] };
  f.github.rest.repos.getCombinedStatusForRef = async () => ({ data: { statuses: [{ context: 'codeowner-review', state: 'pending', description: 'Waiting for the requested Copilot review' }, { context: 'local-review', state: 'success' }] } });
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

test('scheduled recovery adds approved:agent to an open review:agent PR whose status is already set', async () => {
  const f = scheduled({ labels: ['review:agent'] });
  f.github.rest.repos.getCombinedStatusForRef = async () => ({ data: { statuses: [{ context: 'codeowner-review', state: 'success' }, { context: 'local-review', state: 'success' }] } });
  await recover(f);
  assert.deepEqual(f.labelCalls.filter((call) => [call[1]].flat().includes('approved:agent')), [['createLabel', 'approved:agent'], ['addLabels', ['approved:agent']]]);
});

test('scheduled recovery leaves unanswered waits and other statuses unchanged', async () => {
  for (const [name, options, change = () => {}] of [
    ['old head review with a newer request', { copilotApproved: false, reviews: [['copilot', 'APPROVED', true, 'old']], events: [['reviewed', 'Copilot'], ['review_requested', 'Copilot']] }],
    ['no review', { copilotApproved: false }],
    ['draft', { draft: true }],
    ['non-pending status', {}, (f) => (f.github.rest.repos.getCombinedStatusForRef = async () => ({ data: { statuses: [{ context: 'codeowner-review', state: 'error', description: 'Waiting for the requested Copilot review' }] } }))],
    ['no status', {}, (f) => (f.github.rest.repos.getCombinedStatusForRef = async () => ({ data: { statuses: [] } }))],
  ]) {
    const f = scheduled(options);
    change(f);
    await recover(f);
    assert.deepEqual(f.calls, [], name);
    assert.deepEqual(f.labelCalls.filter((call) => ![call[1]].flat().includes('approved:agent')), [], name);
    assert.deepEqual(f.requests, [], name);
  }
});

test('scheduled recovery labels an owner approval wait and asks the needed owners', async () => {
  const f = scheduled({ author: 'stranger', files: [OWNED_FILE], labels: ['review:maintainers'], copilotComments: [{ id: 1 }] });
  await recover(f);
  assert.deepEqual(f.calls, [['abc', 'codeowner-review', 'pending', 'Needs an approval from a collaborator other than the author']]);
  assert.deepEqual(f.labelCalls, [['createLabel', 'pending:approval'], ['addLabels', ['pending:approval']]]);
  assert.deepEqual(f.requests, [[7, ['alice', 'bob', OWNER]]]);
});

test('scheduled recovery asks the owners again when a pending owner wait lost its review requests', async () => {
  const f = scheduled({ author: 'stranger', files: [OWNED_FILE], labels: ['review:maintainers'], copilotComments: [{ id: 1 }] });
  f.github.rest.repos.getCombinedStatusForRef = async () => ({ data: { statuses: [{ context: 'codeowner-review', state: 'pending', description: 'Needs a code owner approval' }] } });
  await recover(f);
  assert.deepEqual(f.requests, [[7, ['alice', 'bob', OWNER]]]);
});

test('scheduled recovery writes only the listed head and skips labels after a push', async () => {
  const f = scheduled({ author: 'stranger', files: [OWNED_FILE], labels: ['review:maintainers'], copilotComments: [{ id: 1 }] });
  f.live.head.sha = 'def';
  await recover(f);
  assert.deepEqual(f.calls, [['abc', 'codeowner-review', 'pending', 'Needs an approval from a collaborator other than the author']]);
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
    ['renovate[bot]', 'renovate/major-updates', [], [[OWNER, 'APPROVED']], 'success'],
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

test('the gate reads the PR live, not the draft flag of a stale event payload', async () => {
  const { github, context, calls } = fixture({ author: OWNER, files: ['src/llm_prompts/cli.py'] });
  context.payload.pull_request.draft = true;
  await gate({ github, context });
  assert.deepEqual(calls, [['abc', 'codeowner-review', 'success']]);
});

test('the gate sets no status, label or request on a closed PR', async () => {
  for (const [name, change] of [
    ['closed in the event', (f) => (f.context.payload.pull_request.state = 'closed')],
    ['closed since the event', (f) => (f.github.rest.pulls.get = async () => ({ data: { number: 7, state: 'closed', merged: true, labels: [], head: { sha: 'abc' } } }))],
  ]) {
    const f = fixture({ author: 'stranger', files: [OWNED_FILE], labels: ['review:human'], activities: [['abc', PUSHED]] });
    change(f);
    await gate(f);
    assert.deepEqual([f.calls, f.labelCalls, f.requests, f.removals], [[], [], [], []], name);
  }
});

test('a workflow run finds its PR by head sha', async () => {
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
const copilotHold = (options) => fixture({ author: OWNER, files: ['src/llm_prompts/cli.py'], copilotApproved: false, labels: ['review:human'], comments: [[OWNER, 'approved', AFTER]], activities: [['abc', PUSHED]], ...options });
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
  const f = copilotHold({ author: 'stranger', requested: ['Copilot'], events: [['review_requested', 'Copilot', new Date().toISOString()]], eventName: 'workflow_run' });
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
test('a ready stranger PR waits for an owner once no Copilot review request comes', ready(0, ['pending', 'pending'], { author: 'stranger', labels: ['review:human'], createdAt: new Date().toISOString() }));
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
/** A teams client whose REVIEW_TEAM members are `logins`. */
const members = (logins) => ({ getMembershipForUserInOrg: async ({ org, team_slug, username }) => {
  if (org !== 'owner' || team_slug !== process.env.REVIEW_TEAM || !logins.includes(username)) throw Object.assign(new Error('Not Found'), { status: 404 });
  return { data: { state: 'active' } };
} });

const outcome = async (options) => {
  const f = tiered(options);
  await gate(f);
  return [f.calls.map(([, , state]) => state), f.requests];
};

test('a PR waiting for an approval creates no tier labels', async () => {
  const f = tiered({ labels: ['review:human'] });
  await gate(f);
  assert.deepEqual(f.calls, [['abc', 'codeowner-review', 'pending']]);
  assert.deepEqual(f.labelCalls.filter(([, name]) => String(name).startsWith('review:')), []);
});

test('review:human assigns the repo owner to their own PR once, and the other tiers assign no one', async () => {
  for (const [author, assignees, expected, labels = ['review:human']] of [[OWNER, [], [['addAssignees', 7, [OWNER]]]], [OWNER, [OWNER.toUpperCase()], []], ['stranger', [], []], [OWNER, [], [], ['review:agent']], [OWNER, [], [], ['review:maintainers']]]) {
    const f = tiered({ author, labels, ...COPILOT_CHANGES });
    f.live.assignees = f.context.payload.pull_request.assignees = assignees.map((login) => ({ login }));
    await gate(f);
    assert.deepEqual(f.labelCalls.filter(([call]) => call === 'addAssignees'), expected, `${author} ${assignees} ${labels}`);
  }
});

test('a failed owner assignment warns and still reports the tier status', async () => {
  const f = tiered({ author: OWNER, labels: ['review:human'], ...COPILOT_CHANGES });
  f.github.rest.issues.addAssignees = async () => { throw new Error('boom'); };
  await gate(f);
  assert.deepEqual([f.calls, f.warnings], [[['abc', 'codeowner-review', 'pending']], ['Failed to assign owner to #7: boom']]);
});

test('review:agent passes and drops the pending requests of the owners', async () => {
  const f = tiered({ labels: ['review:agent'], requested: [OWNER, 'alice', 'carol'] });
  await gate(f);
  assert.deepEqual([f.calls, f.requests, f.removals], [[['abc', 'codeowner-review', 'success']], [], [[7, [OWNER, 'alice']]]]);
});

test('review:agent without a local-review success on the head needs a human approval like review:human', async () => {
  const human = tiered({ labels: ['review:human'] });
  await gate(human);
  for (const localReview of [null, 'failure']) {
    const f = tiered({ labels: ['review:agent'], localReview });
    await gate(f);
    assert.deepEqual([f.calls, f.requests], [[['abc', 'codeowner-review', 'pending']], human.requests], String(localReview));
  }
  const stranger = tiered({ labels: ['review:agent'], localReview: null, labelEvents: [['review:agent', 'friend', '2020-01-01T00:00:00Z']] });
  await gate(stranger);
  assert.deepEqual(stranger.labelCalls.filter(([call, labels]) => call === 'addLabels' && labels.includes('review:maintainers')).length, 1);
  const f = tiered({ author: OWNER, labels: ['bug'], localReview: null, copilotApproved: false, reviews: [['copilot-pull-request-reviewer[bot]', 'APPROVED', true]] });
  await gate(f);
  assert.deepEqual(f.labelCalls.filter(([call]) => call === 'addLabels').flatMap(([, labels]) => labels).filter((label) => label.startsWith('review:')), ['review:human']);
});

test('review:agent keeps its tier with a local-review success on an earlier head when the rebase since kept the diff', async () => {
  const activities = [['old', BEFORE, 'branch_creation', '0'.repeat(40)], ['abc', PUSHED, 'force_push', 'old']];
  for (const [name, diffs, expected, localReview = { old: 'success' }] of [
    ['kept', { abc: KEPT_DIFF, old: KEPT_DIFF }, 'success'],
    ['changed', { abc: [{ ...KEPT_DIFF[0], patch: '@@ -1 +1 @@\n+c' }], old: KEPT_DIFF }, 'pending'],
    ['heading changed', { abc: [{ ...KEPT_DIFF[0], patch: '@@ -8 +8 @@ const added = 1\n+b' }], old: [{ ...KEPT_DIFF[0], patch: '@@ -1 +1 @@ const old = 1\n+b' }] }, 'success'],
    ['never reviewed', { abc: KEPT_DIFF, old: KEPT_DIFF }, 'pending', {}],
  ]) {
    const f = tiered({ labels: ['review:agent'], activities, localReview, diffs });
    await gate(f);
    assert.deepEqual(f.calls, [['abc', 'codeowner-review', expected]], name);
  }
});

test('review:human passes on the owner approved comment, ignoring case and spaces, and requests no one', async () => {
  assert.deepEqual(await outcome({ author: OWNER, labels: ['review:human'], comments: [[OWNER.toUpperCase(), ' Approved\n', AFTER]], ...COPILOT_CHANGES }), [['success'], []]);
});

const KEPT_DIFF = [{ filename: 'README.md', status: 'modified', patch: '@@ -1 +1 @@\n+b' }];

test('review:human on another author PR passes on the owner approving review, not the comment', async () => {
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
    const f = tiered({ labels: ['review:human'], comments: [[OWNER, 'approved', AFTER]], activities: [['abc', PUSHED]], ...options });
    await gate(f);
    assert.deepEqual(f.calls.map(([, , state]) => state), [expected], name);
  }
});

test('a human tier asks the repo owner and the review owners on another author PR, and drops the requests once it passes', async () => {
  const all = [[7, ['alice', 'bob', OWNER]]];
  for (const [name, options, expected] of [
    ['review:human', { labels: ['review:human'], requested: ['alice'] }, [[[7, ['bob', OWNER]]], []]],
    ['review:human already requested', { labels: ['review:human'], requested: [OWNER] }, [[[7, ['alice', 'bob']]], []]],
    ['an owner approval a push voided', { labels: ['review:human'], reviews: [[OWNER, 'APPROVED', false, 'old', '', BEFORE]] }, [all, []]],
    ['an owner comment-only review', { labels: ['review:human'], reviews: [[OWNER, 'COMMENTED']] }, [all, []]],
    ['an owner change request', { labels: ['review:human'], reviews: [[OWNER, 'CHANGES_REQUESTED']] }, [[[7, ['alice', 'bob']]], []]],
    ['a dismissed approval', { labels: ['review:human'], reviews: [[OWNER, 'APPROVED'], [OWNER, 'DISMISSED']] }, [all, []]],
    ['review:maintainers', { labels: ['review:maintainers'] }, [all, []]],
    ['the owner PR', { author: OWNER, labels: ['review:human'] }, [[], []]],
    ['a met tier', { labels: ['review:maintainers'], reviews: [['friend', 'APPROVED']], permission: 'write', requested: ['alice', OWNER, 'friend'] }, [[], [[7, ['alice', OWNER]]]]],
  ]) {
    const f = tiered(options);
    await gate(f);
    assert.deepEqual([f.requests, f.removals], expected, name);
  }
});

test('review:human stays pending without the owner approved comment', async () => {
  for (const [name, comments, labels = ['review:human']] of [
    ['no comment', []],
    ['another body', [[OWNER, 'approved, thanks', AFTER]]],
    ['another user', [['friend', 'approved', AFTER]]],
    ['the old owner-reviewed label', [], ['owner-reviewed']],
  ]) {
    assert.deepEqual(await outcome({ author: OWNER, labels, comments, ...COPILOT_CHANGES }), [['pending'], []], name);
  }
});

const withReviewConfig = (exports, run) => {
  const paths = [require.resolve('../../review.json'), require.resolve('./tiers.js'), require.resolve('./copilot-review.js'), require.resolve('./codeowner-review.js')];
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
      const f = tiered({ author: OWNER, labels: ['review:human'], comments: [[OWNER, body, AFTER]], ...COPILOT_CHANGES });
      await configuredGate(f);
      assert.deepEqual(f.calls.map(([, , state]) => state), [expected], body);
    }
    const { description } = await configuredTierResult(['review:human'], async () => false, true);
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
      const f = tiered({ author: 'owner', labels: ['review:human'], labelEvents: [['review:human', 'owner', BEFORE]], comments: [[author, approvalComment, AFTER]], ...COPILOT_CHANGES });
      await configuredGate(f);
      assert.deepEqual(f.calls.map(([, , state]) => state), [expected], author);
    }
  }));

test('an owner approved comment before a push that changed the diff no longer holds', async () => {
  assert.deepEqual(await outcome({ author: OWNER, labels: ['review:human'], comments: [[OWNER, 'approved', BEFORE]], ...COPILOT_CHANGES }), [['pending'], []]);
});

test('an owner approved comment before a rebase that kept the diff still holds', async () => {
  const diff = [{ filename: 'README.md', status: 'modified', patch: '@@ -1 +1 @@\n+b' }];
  const options = { author: OWNER, labels: ['review:human'], comments: [[OWNER, 'approved', BEFORE]], activities: [['abc', PUSHED, 'force_push', 'old']], diffs: { abc: diff, old: diff }, ...COPILOT_CHANGES };
  assert.deepEqual(await outcome(options), [['success'], []]);
});

test('an owner approved comment holds over a push that adds a file only when the base branch changed that file', async () => {
  const diff = [{ filename: 'README.md', status: 'modified', patch: '@@ -1 +1 @@\n+b' }];
  const added = [...diff, { filename: 'tests/t.py', status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b' }];
  const options = { author: OWNER, labels: ['review:human'], comments: [[OWNER, 'approved', BEFORE]], activities: [['abc', PUSHED, 'force_push', 'old']], ...COPILOT_CHANGES };
  for (const [name, base, expected] of [['changed', [{ filename: 'tests/t.py', status: 'added', patch: '@@ -0,0 +1 @@\n+a' }], 'success'], ['unchanged', [{ filename: 'other.py', status: 'added', patch: '@@ -0,0 +1 @@\n+a' }], 'pending']]) {
    assert.deepEqual(await outcome({ ...options, diffs: { abc: added, old: diff, 'mb...mb2': base } }), [[expected], []], name);
  }
});

test('an owner approved comment holds over a push that adds a hunk to an existing file only where the base branch changed it, and a voided approval names the files', async () => {
  const old = [{ filename: 'README.md', status: 'modified', patch: '@@ -1 +1 @@\n+b' }, { filename: 'tests/t.py', status: 'modified', patch: '@@ -10,2 +10,2 @@\n-a\n+b' }];
  const patched = (hunk) => [old[0], { ...old[1], patch: `${old[1].patch}\n${hunk}` }];
  const base = (header) => [{ filename: 'tests/t.py', status: 'modified', patch: `${header}\n+x` }];
  const options = { author: OWNER, labels: ['review:human'], comments: [[OWNER, 'approved', BEFORE]], activities: [['abc', PUSHED, 'force_push', 'old']], ...COPILOT_CHANGES };
  for (const [name, abc, baseDiff, expected] of [
    ['hunk the base changed', patched('@@ -20,1 +20,1 @@\n-c\n+d'), base('@@ -19,2 +19,3 @@'), 'success'],
    ['hunk the base changed, before the approved hunk', [old[0], { ...old[1], patch: `@@ -2,1 +2,1 @@\n-c\n+d\n${old[1].patch}` }], base('@@ -1,2 +1,3 @@'), 'success'],
    ['approved line repeated in a hunk the base changed', patched('@@ -20,1 +20,1 @@\n-c\n+b'), base('@@ -19,2 +19,3 @@'), 'pending'],
    ['hunk the base did not change', patched('@@ -50,1 +50,1 @@\n-c\n+d'), base('@@ -19,2 +19,3 @@'), 'pending'],
    ['hunk just after the base hunk', patched('@@ -22,1 +22,1 @@\n-c\n+d'), base('@@ -19,2 +20,2 @@'), 'pending'],
    ['file the base did not change', [{ ...old[0], patch: '@@ -1 +1 @@\n+b\n+c' }, old[1]], base('@@ -1 +1 @@'), 'pending'],
  ]) {
    const f = tiered({ ...options, diffs: { abc, old, 'mb...mb2': baseDiff } });
    f.github.rest.repos.createCommitStatus = async ({ state, description }) => f.calls.push([null, null, state, description]);
    await gate(f);
    const [[, , state, description]] = f.calls;
    assert.equal(state, expected, name);
    if (expected === 'pending') assert.match(description, /^Needs the owner to comment "approved"\. Changed since: /, name);
  }
  const f = tiered({ ...options, diffs: { abc: patched('@@ -50,1 +50,1 @@\n-c\n+d'), old, 'mb...mb2': base('@@ -19,2 +19,3 @@') } });
  f.github.rest.repos.createCommitStatus = async ({ state, description }) => f.calls.push([null, null, state, description]);
  await gate(f);
  assert.match(f.calls[0][3], /Changed since: tests\/t\.py$/);
});

test('an owner approved comment does not hold over a merge into the head or a gap in the branch moves', async () => {
  const [EARLY, MERGED] = ['2019-12-31T00:00:00Z', '2020-01-01T12:00:00Z'];
  const changed = [{ ...KEPT_DIFF[0], patch: '@@ -1 +1 @@\n+c' }];
  const options = { author: OWNER, labels: ['review:human'], comments: [[OWNER, 'approved', BEFORE]], diffs: { old: KEPT_DIFF, mid: changed, abc: changed }, ...COPILOT_CHANGES };
  for (const [name, activities] of [
    ['a merge', [['old', EARLY, 'push', 'x'], ['mid', MERGED, 'pr_merge', 'old'], ['abc', PUSHED, 'push', 'mid']]],
    ['a gap', [['old', EARLY, 'push', 'x'], ['abc', PUSHED, 'push', 'mid']]],
  ]) assert.deepEqual(await outcome({ ...options, activities }), [['pending'], []], name);
});

test('a review on an older head does not hold when the push moved the same edit elsewhere in the file or changed its final newline', async () => {
  const at = (header, before, after) => [{ filename: 'README.md', status: 'modified', patch: `${header}\n ${before}\n+x\n ${after}` }];
  for (const [name, abc, expected] of [
    ['moved', at('@@ -7,2 +7,3 @@', 'c', 'd'), 'pending'],
    ['shifted', at('@@ -9,2 +9,3 @@', 'a', 'b'), 'success'],
    ['new section heading', at('@@ -9,2 +9,3 @@ function added()', 'a', 'b'), 'success'],
    ['final newline', [{ ...at('@@ -1,2 +1,3 @@', 'a', 'b')[0], patch: `${at('@@ -1,2 +1,3 @@', 'a', 'b')[0].patch}\n\\ No newline at end of file` }], 'pending'],
  ]) {
    const f = tiered({ labels: ['review:human'], activities: [['abc', PUSHED]], reviews: [[OWNER, 'APPROVED', false, 'old', '', AFTER]], diffs: { old: at('@@ -1,2 +1,3 @@', 'a', 'b'), abc } });
    await gate(f);
    assert.deepEqual(f.calls.map(([, , state]) => state), [expected], name);
  }
});

test('review:agent falls back to review:human when an earlier-head lookup fails', async () => {
  const activities = [['old', BEFORE, 'branch_creation', '0'.repeat(40)], ['abc', PUSHED, 'force_push', 'old']];
  const notFound = () => Object.assign(new Error('Not Found'), { status: 404 });
  for (const [name, fail] of [
    ['activities', (repos) => (repos.listActivities = async () => Promise.reject(notFound()))],
    ['statuses', ({ listCommitStatusesForRef: list }) => {
      const { items } = list;
      list.items = (args) => {
        if (args.ref === 'old') throw notFound();
        return items(args);
      };
    }],
  ]) {
    const f = tiered({ labels: ['review:agent'], activities, localReview: { old: 'success' }, diffs: { abc: KEPT_DIFF, old: KEPT_DIFF } });
    fail(f.github.rest.repos);
    await gate(f);
    assert.deepEqual(f.calls, [['abc', 'codeowner-review', 'pending']], name);
  }
});

test('the gate reads the branch moves and each earlier head once, up to a bound, and the head anew for each check', async () => {
  for (const [name, sha, most] of [['repeated heads', (index) => `h${index % 2}`, 3], ['many heads', (index) => `h${index}`, 10]]) {
    const activities = Array.from({ length: 40 }, (_, index) => [index === 39 ? 'abc' : sha(index), new Date(Date.UTC(2020, 0, 2, index)).toISOString(), 'push', index ? sha(index - 1) : 'x']);
    const f = tiered({ labels: ['review:agent'], activities, localReview: {} });
    const refs = [];
    const { listCommitStatusesForRef: statuses, listActivities } = f.github.rest.repos;
    const { items } = statuses;
    statuses.items = (args) => {
      refs.push(args.ref);
      return items(args);
    };
    let moves = 0;
    f.github.rest.repos.listActivities = (args) => {
      moves += 1;
      return listActivities(args);
    };
    await gate(f);
    const earlier = refs.filter((ref) => ref !== 'abc');
    assert.equal(new Set(earlier).size, earlier.length, `${name}: ${refs}`);
    assert.ok(earlier.length > 0 && earlier.length <= most, `${name}: ${refs}`);
    assert.ok(refs.length - earlier.length > 1, `${name}: ${refs}`);
    assert.equal(moves, 1, name);
  }
});

test('review:maintainers needs an approval from a write collaborator other than the author, and asks the review owners', async () => {
  const approved = [OWNER, 'APPROVED'];
  const friend = ['friend', 'APPROVED'];
  const [all, others] = [[[7, ['alice', 'bob', OWNER]]], [[7, ['alice', 'bob']]]];
  for (const [name, options, expected] of [
    ['nothing', {}, [['pending'], all]],
    ['owner review', { reviews: [approved] }, [['success'], []]],
    ['collaborator review', { reviews: [friend], permission: 'write' }, [['success'], []]],
    ['approved comment', { comments: [['friend', 'Approved', AFTER]], permission: 'admin' }, [['success'], []]],
    ['a read-only approver', { reviews: [friend], permission: 'read' }, [['pending'], all]],
    ['a later change request', { reviews: [friend, ['friend', 'CHANGES_REQUESTED']], permission: 'write' }, [['pending'], all]],
    ['the author approving', { author: 'friend', reviews: [friend], comments: [['friend', 'approved', AFTER]], permission: 'write' }, [['pending'], all]],
    ['the owner commenting instead of reviewing', { comments: [[OWNER, 'approved', AFTER]] }, [['pending'], all]],
    ['the owner PR with only the owner comment', { author: OWNER, comments: [[OWNER, 'approved', AFTER]] }, [['pending'], others]],
    ['the owner PR with a collaborator review', { author: OWNER, reviews: [friend], permission: 'write' }, [['success'], []]],
    ['files without review owners', { files: ['README.md'] }, [['pending'], [[7, [OWNER]]]]],
  ]) {
    assert.deepEqual(await outcome({ labels: ['review:maintainers'], ...options }), expected, name);
  }
});

test('review:maintainers asks the review team with the team client while it waits, and drops the request once the tier stops asking', async () => {
  process.env.REVIEW_TEAM = 'maintainers';
  const team = [[7, [], ['maintainers']]];
  const friend = ['friend', 'APPROVED'];
  try {
    for (const [name, options, expected] of [
      ['a waiting PR', { labels: ['review:maintainers'] }, [team, []]],
      ['a PR already asking the team', { labels: ['review:maintainers'], requestedTeams: ['maintainers'] }, [[], []]],
      ['a PR someone already reviewed', { labels: ['review:maintainers'], reviews: [['friend', 'CHANGES_REQUESTED']], permission: 'write' }, [[], []]],
      ['a draft PR', { labels: ['review:maintainers'], draft: true }, [[], []]],
      ['a PR turned to draft', { labels: ['review:maintainers'], draft: true, requestedTeams: ['maintainers'] }, [[], team]],
      ['an approved PR', { labels: ['review:maintainers'], reviews: [friend], permission: 'write', requestedTeams: ['maintainers'] }, [[], team]],
      ['a review:human owner PR', { author: OWNER, labels: ['review:human'], requestedTeams: ['maintainers'] }, [[], team]],
      ['a review:agent PR', { labels: ['review:agent'], requestedTeams: ['maintainers'] }, [[], team]],
    ]) {
      const f = tiered({ copilotApproved: false, ...options });
      const teamClient = { rest: { pulls: { requestReviewers: f.github.rest.pulls.requestReviewers, removeRequestedReviewers: f.github.rest.pulls.removeRequestedReviewers }, teams: members(['friend']) } };
      f.github.rest.pulls.requestReviewers = async ({ team_reviewers }) => assert.equal(team_reviewers, undefined, name);
      await gate({ ...f, teamClient });
      assert.deepEqual([f.requests, f.removals.filter((removal) => removal[2])], expected, name);
    }
    const f = tiered({ labels: ['review:maintainers'] });
    await gate({ ...f, teamClient: { rest: { pulls: { requestReviewers: async () => { throw new Error('no access'); } } } } });
    assert.deepEqual(f.warnings, ['Failed to update the maintainers review request on #7: no access']);
  } finally {
    delete process.env.REVIEW_TEAM;
  }
});

test('with a review team, a ready PR still asks the team while a contributor wait or the Copilot hold is on', async () => {
  process.env.REVIEW_TEAM = 'maintainers';
  try {
    for (const [name, options] of [
      ['a contributor wait', { author: 'friend', labels: ['review:maintainers'], copilotApproved: false, reviews: [['copilot-pull-request-reviewer[bot]', 'COMMENTED', true, 'old']], suites: [minutesAgo(5)] }],
      ['the Copilot hold', { labels: ['review:maintainers'], copilotApproved: false, requested: ['Copilot'], createdAt: new Date().toISOString() }],
    ]) {
      const f = described(tiered(options));
      await gate(f);
      assert.deepEqual(f.requests.filter((request) => request[2]), [[7, [], ['maintainers']]], name);
    }
  } finally {
    delete process.env.REVIEW_TEAM;
  }
});

test('with a review team, an owner PR moved to review:human drops the team request before the review owner requests', async () => {
  process.env.REVIEW_TEAM = 'maintainers';
  try {
    const f = tiered({ author: OWNER, labels: ['review:human'], requested: ['alice'], requestedTeams: ['maintainers'], comments: [[OWNER, 'approved', AFTER]] });
    const removeUsers = f.github.rest.pulls.removeRequestedReviewers;
    f.github.rest.pulls.removeRequestedReviewers = async (params) => {
      if (f.removals.some((removal) => removal[2])) return removeUsers(params);
      throw Object.assign(new Error('Could not resolve to a node'), { status: 422 });
    };
    await gate({ ...f, teamClient: { rest: { pulls: { removeRequestedReviewers: removeUsers } } } });
    assert.deepEqual(f.removals, [[7, [], ['maintainers']], [7, ['alice']]]);
    assert.equal(f.calls.at(-1)[2], 'success');
    f.live.requested_teams = [];
    f.github.rest.pulls.removeRequestedReviewers = async () => { throw new Error('gone'); };
    await gate({ ...f, teamClient: f.github });
    assert.equal(f.calls.at(-1)[2], 'success');
    assert.match(f.warnings.at(-1), /Failed to drop the review requests on #7: gone/);
  } finally {
    delete process.env.REVIEW_TEAM;
  }
});

test('with a review team, review:maintainers asks only the team, not the review owners or the repo owner', async () => {
  process.env.REVIEW_TEAM = 'maintainers';
  try {
    const f = tiered({ labels: ['review:maintainers'], copilotApproved: false });
    await gate({ ...f, teamClient: { rest: { pulls: f.github.rest.pulls, teams: members(['friend']) } } });
    assert.deepEqual(f.requests, [[7, [], ['maintainers']]]);
  } finally {
    delete process.env.REVIEW_TEAM;
  }
});

test('with a review team, review:human on another author PR asks the team in place of the repo owner', async () => {
  process.env.REVIEW_TEAM = 'maintainers';
  try {
    const f = tiered({ labels: ['review:human'], copilotApproved: false });
    await gate({ ...f, teamClient: { rest: { pulls: f.github.rest.pulls, teams: members(['friend']) } } });
    assert.deepEqual(f.requests, [[7, [], ['maintainers']]]);
  } finally {
    delete process.env.REVIEW_TEAM;
  }
});

test('with a review team, review:maintainers counts only a team member approval, not Copilot or another write collaborator', async () => {
  process.env.REVIEW_TEAM = 'maintainers';
  try {
    for (const [name, options, expected] of [
      ['a team member review', { reviews: [['friend', 'APPROVED']] }, 'success'],
      ['a team member comment', { comments: [['friend', 'approved', AFTER]] }, 'success'],
      ['a write collaborator outside the team', { reviews: [['outsider', 'APPROVED']], permission: 'write' }, 'pending'],
      ['the author in the team', { author: 'friend', reviews: [['friend', 'APPROVED']] }, 'pending'],
      ['a Copilot approval', { copilotApproved: true, reviews: [['copilot-pull-request-reviewer[bot]', 'APPROVED', true]] }, 'pending'],
    ]) {
      const f = tiered({ labels: ['review:maintainers'], copilotApproved: false, ...options });
      await gate({ ...f, teamClient: { rest: { pulls: f.github.rest.pulls, teams: members(['friend']) } } });
      assert.equal(f.calls.at(-1)[2], expected, name);
    }
    const f = tiered({ labels: ['review:maintainers'], copilotApproved: false, reviews: [['friend', 'APPROVED']] });
    await gate({ ...f, teamClient: { rest: { pulls: f.github.rest.pulls, teams: { getMembershipForUserInOrg: async () => { throw Object.assign(new Error('Forbidden'), { status: 403 }); } } } } }).catch(() => {});
    assert.equal(f.calls.at(-1)[2], 'error');
  } finally {
    delete process.env.REVIEW_TEAM;
  }
});

test('a Copilot approval that still holds meets review:maintainers on a contributor PR, and review:human on the owner PR by moving it to review:agent', async () => {
  const copilot = (state, commit) => ({ reviews: [['copilot-pull-request-reviewer[bot]', state, true, commit]] });
  for (const labels of [['review:human'], ['review:maintainers']]) {
    for (const [name, options, expected] of [
      ['a Copilot approval', copilot('APPROVED'), labels[0] === 'review:human' ? 'pending' : 'success'],
      ['a Copilot comment-only review', copilot('COMMENTED'), 'pending'],
      ['a dismissed Copilot approval', { reviews: [...copilot('APPROVED').reviews, ['copilot-pull-request-reviewer[bot]', 'DISMISSED', true]] }, 'pending'],
      ['a Copilot approval a push voided', copilot('APPROVED', 'old'), 'pending'],
      ['a Copilot approval on the owner PR', { author: OWNER, ...copilot('APPROVED') }, labels[0] === 'review:human' ? 'success' : 'pending'],
      ['a Copilot approval on a bot PR', { author: 'Copilot', authorType: 'Bot', ...copilot('APPROVED') }, 'pending'],
    ]) {
      const [states] = await outcome({ labels, copilotApproved: false, ...options });
      assert.deepEqual(states, [expected], `${name} on ${labels}`);
    }
  }
});

const minutesAgo = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
const [NEEDS, FIX, REVIEW, REQUESTED] = ['Needs an approval from a collaborator other than the author', 'Waiting for the author to address the Copilot review', 'Waiting for a Copilot review of the head', 'Waiting for the requested Copilot review'];
const described = (f) => {
  f.github.rest.repos.createCommitStatus = async ({ state, description }) => f.calls.push([state, description]);
  return f;
};

test('a contributor PR waits for a fix and a Copilot review of the head before asking a human, until Copilot is silent for 30 minutes', async () => {
  const copilot = (body, commit) => ({ reviews: [['copilot-pull-request-reviewer[bot]', 'COMMENTED', true, commit, body]] });
  const asked = [[7, ['alice', 'bob', OWNER]]];
  for (const [name, options, expected] of [
    ['a Copilot review of the head without approval', copilot(''), [[['pending', FIX]], []]],
    ['an unanswered Copilot review of the head from long ago', { ...copilot(''), suites: [minutesAgo(60)] }, [[['pending', FIX]], []]],
    ['a Copilot review of the head recommending approval', copilot('### Approval recommended'), [[['pending', NEEDS]], asked]],
    ['an older Copilot review after a recent push', { ...copilot('', 'old'), suites: [minutesAgo(5)] }, [[['pending', REVIEW]], []]],
    ['an older Copilot review after a push 31 minutes ago', { ...copilot('', 'old'), suites: [minutesAgo(31)] }, [[['pending', NEEDS]], asked]],
    ['a recent Copilot review request', { events: [['review_requested', 'Copilot', minutesAgo(5)]] }, [[['pending', REQUESTED]], []]],
    ['a Copilot review request 31 minutes ago', { events: [['review_requested', 'Copilot', minutesAgo(31)]] }, [[['pending', NEEDS]], asked]],
    ['the owner PR', { author: OWNER, ...copilot('') }, [[['pending', NEEDS]], [[7, ['alice', 'bob']]]]],
  ]) {
    const f = described(tiered({ labels: ['review:maintainers'], copilotApproved: false, ...options }));
    await gate(f);
    assert.deepEqual([f.calls, f.requests], expected, name);
  }
});

test('a contributor PR waiting for a Copilot review of a new head requests it once', async () => {
  for (const [name, options, expected] of [
    ['an older Copilot review after a recent push', { reviews: [['copilot-pull-request-reviewer[bot]', 'COMMENTED', true, 'old']], suites: [minutesAgo(5)] }, [['POST /repos/{owner}/{repo}/pulls/{pull_number}/copilot-code-review', 7]]],
    ['a Copilot review already requested', { reviews: [['copilot-pull-request-reviewer[bot]', 'COMMENTED', true, 'old']], requested: ['Copilot'], suites: [minutesAgo(5)] }, []],
  ]) {
    const f = described(tiered({ labels: ['review:maintainers'], copilotApproved: false, ...options }));
    const posts = [];
    f.github.request = async (route, { pull_number }) => posts.push([route, pull_number]);
    await gate(f);
    assert.deepEqual(posts, expected, name);
  }
});

test('scheduled recovery asks a human once Copilot is silent for 30 minutes on a contributor PR', async () => {
  for (const [name, description, events, expected] of [
    ['a requested review', REQUESTED, [['review_requested', 'Copilot', minutesAgo(31)]], true],
    ['a review of the head', REVIEW, [['review_requested', 'Copilot', minutesAgo(31)], ['reviewed', 'Copilot']], true],
    ['a recent request', REQUESTED, [['review_requested', 'Copilot', minutesAgo(5)]], false],
    ['a recent review request for the head', REVIEW, [['review_requested', 'Copilot', minutesAgo(5)], ['reviewed', 'Copilot']], false],
  ]) {
    const f = described(scheduled({ author: 'stranger', files: [OWNED_FILE], labels: ['review:maintainers'], copilotApproved: false, reviews: [['copilot-pull-request-reviewer[bot]', 'COMMENTED', true, 'old']], events }));
    f.github.rest.repos.getCombinedStatusForRef = async () => ({ data: { statuses: [{ context: 'codeowner-review', state: 'pending', description }] } });
    await recover(f);
    assert.deepEqual([f.calls, f.requests], expected ? [[['pending', NEEDS]], [[7, ['alice', 'bob', OWNER]]]] : [[], []], name);
  }
});

test('review:agent counts only when the repo owner added it last or approved after it, or on the owner PR Copilot approved last, and otherwise adds review:maintainers', async () => {
  const [all, other] = [[[7, ['alice', 'bob', OWNER]]], [['addLabels', ['review:maintainers']]]];
  for (const [name, options, expected] of [
    ...[['approved', [[OWNER, 'APPROVED']], [['success'], [], []]], ['dismissed', [[OWNER, 'APPROVED'], [OWNER, 'DISMISSED']], [['pending'], all, other]], ['voided by a push', [[OWNER, 'APPROVED', false, 'old', '', AFTER]], [['pending'], all, other]]].map(([how, reviews, expected]) => [`review:agent added by another user, then the owner approval ${how}`, { labelEvents: [['review:agent', 'friend', BEFORE]], reviews }, expected]),
    ['review:agent added by another user after the owner approved', { labelEvents: [['review:agent', 'friend', '2020-01-04T00:00:00Z']], reviews: [[OWNER, 'APPROVED']] }, [['success'], [], other]],
    ['review:agent added by a contributor to their own PR', { author: 'friend', labelEvents: [['review:agent', 'friend', BEFORE]] }, [['pending'], all, other]],
    ['review:agent added by another user to the owner PR', { author: OWNER, labelEvents: [['review:agent', 'friend', BEFORE]] }, [['pending'], [[7, ['alice', 'bob']]], other]],
    ['review:agent last added by the owner', { labelEvents: [['review:agent', 'friend', BEFORE], ['review:agent', OWNER.toUpperCase(), AFTER]] }, [['success'], [], []]],
    ['review:agent re-added by the owner after automation', { labels: ['review:agent', 'review:maintainers'], labelEvents: [['review:agent', 'friend', BEFORE], ['review:maintainers', 'github-actions[bot]', BEFORE], ['review:agent', OWNER, AFTER]] }, [['success'], [], [['removeLabel', 'review:maintainers']]]],
    ['review:agent added by automation to the approved owner PR', { author: OWNER, labelEvents: [['review:agent', 'github-actions[bot]', BEFORE]], reviews: [['copilot-pull-request-reviewer[bot]', 'APPROVED', true]] }, [['success'], [], []]],
    ['no tier label on the approved owner PR', { author: OWNER, labels: ['bug'], reviews: [['copilot-pull-request-reviewer[bot]', 'APPROVED', true]] }, [['success'], [], [['addLabels', ['review:agent']]]]],
    ['no tier label on the owner PR Copilot approved on an older commit', { author: OWNER, labels: ['bug'], reviews: [['copilot-pull-request-reviewer[bot]', 'APPROVED', true, 'old']] }, [['pending'], [], [['addLabels', ['review:human']]]]],
    ['no tier label on another author approved PR', { labels: ['bug'], reviews: [['copilot-pull-request-reviewer[bot]', 'APPROVED', true]] }, [['pending'], [[7, ['alice', 'bob', OWNER]]], [['addLabels', ['review:human']]]]],
  ]) {
    const f = tiered({ labels: ['review:agent'], copilotApproved: false, ...options }); await gate(f);
    assert.deepEqual([f.calls.map(([, , state]) => state), f.requests, f.labelCalls.filter(([call, label]) => ['addLabels', 'removeLabel'].includes(call) && String(label).startsWith('review:'))], expected, name);
  }
});

test('a Copilot approval of the head moves the owner review:human PR to review:agent once, posts the verdict and counts the over-escalation', async () => {
  const verdict = '### \u{1F7E2} Approval recommended';
  const relabels = (f) => f.labelCalls.filter(([call, label]) => ['addLabels', 'removeLabel'].includes(call) && String(label).startsWith('review:'));
  for (const reviews of [[['copilot-pull-request-reviewer[bot]', 'COMMENTED', true, 'abc', `${verdict}\nLooks fine.`]], [['copilot-pull-request-reviewer[bot]', 'APPROVED', true, 'abc', verdict]]]) {
    const f = tiered({ author: OWNER, labels: ['review:human'], copilotApproved: false, reviews });
    await gate(f);
    assert.deepEqual([f.calls.map(([, , state]) => state), relabels(f)], [['success'], [['addLabels', ['review:agent']], ['removeLabel', 'review:human']]], reviews[0][1]);
    assert.match(f.posted[0], /copilot-tier-verdict:0/);
    assert.ok(f.posted[0].includes(verdict));
    assert.match(f.summaries.join(''), /Over-escalation: #7/);
  }
  for (const [name, options, setup, expected = []] of [
    ['owner put review:human back', { comments: [['github-actions[bot]', '<!-- copilot-tier-verdict:0 -->', AFTER, 'Bot']] }],
    ['older head', { reviews: [['copilot-pull-request-reviewer[bot]', 'COMMENTED', true, 'old', verdict]] }],
    ['changes recommended', { reviews: [['copilot-pull-request-reviewer[bot]', 'COMMENTED', true, 'abc', '### \u{1F7E1} Changes recommended']] }],
    ['another author PR', { author: 'stranger', reviews: [['copilot-pull-request-reviewer[bot]', 'COMMENTED', true, 'abc', verdict]] }],
    ['dismissed review', { reviews: [['copilot-pull-request-reviewer[bot]', 'DISMISSED', true, 'abc', verdict]] }],
    ['no Copilot review', { reviews: [] }],
    ['no local-review success on the head', { localReview: null, reviews: [['copilot-pull-request-reviewer[bot]', 'COMMENTED', true, 'abc', verdict]] }],
    ['an ADR change', { files: ['docs/adr/0001-x.md'], reviews: [['copilot-pull-request-reviewer[bot]', 'APPROVED', true, 'abc', verdict]] }],
    ['label add failed', { reviews: [['copilot-pull-request-reviewer[bot]', 'COMMENTED', true, 'abc', verdict]] }, (g) => { g.github.rest.issues.addLabels = async () => { throw new Error('gone'); }; }],
    ['label removal failed', { reviews: [['copilot-pull-request-reviewer[bot]', 'COMMENTED', true, 'abc', verdict]] }, (g) => { g.github.rest.issues.removeLabel = async () => { throw new Error('gone'); }; }, [['addLabels', ['review:agent']]]],
  ]) {
    const g = tiered({ author: OWNER, labels: ['review:human'], copilotApproved: false, ...options });
    setup?.(g);
    await gate(g);
    assert.deepEqual([relabels(g), g.posted, g.summaries], [expected, [], []], name);
  }
});

test('another collaborator approval before a push that changed the diff no longer holds', async () => {
  const options = { labels: ['review:maintainers'], permission: 'write', activities: [['abc', PUSHED, 'push', 'old']] };
  assert.deepEqual((await outcome({ ...options, reviews: [['friend', 'APPROVED', false, 'old', '', BEFORE]] }))[0], ['pending']);
  assert.deepEqual((await outcome({ ...options, comments: [['friend', 'approved', BEFORE]] }))[0], ['pending']);
});

test('an approved comment from a bot does not count as another approval', async () => {
  const options = { labels: ['review:maintainers'], comments: [['some-bot', 'approved', AFTER, 'Bot']], permission: 'write' };
  assert.deepEqual((await outcome(options))[0], ['pending']);
});

test('a PR with an unresolved review thread does not wait on approval, and waits again once the thread is resolved', async () => {
  for (const [unresolvedThreads, expected] of [[true, []], [false, [['createLabel', 'pending:approval'], ['addLabels', ['pending:approval']]]]]) {
    const f = tiered({ labels: ['review:human'], unresolvedThreads });
    await gate(f);
    assert.deepEqual(f.labelCalls.filter(([, name]) => String(name).includes('pending:approval')), expected, String(unresolvedThreads));
  }
});

test('a PR with no review label gets review:human and waits for the owner approval', async () => {
  const f = tiered({ labels: ['bug'] });
  await gate(f);
  assert.deepEqual(f.calls, [['abc', 'codeowner-review', 'pending']]);
  assert.deepEqual(tierLabelCalls(f), [['addLabels', ['review:human']]]);
  const approved = tiered({ labels: ['bug'], reviews: [[OWNER, 'APPROVED']] });
  await gate(approved);
  assert.deepEqual(approved.calls, [['abc', 'codeowner-review', 'success']]);
});

test('a review:human that automation added gives way to a tier label a person adds', async () => {
  const f = tiered({ labels: ['review:human', 'review:agent'], labelEvents: [['review:human', 'fayers-ai-bot[bot]', BEFORE], ['review:agent', OWNER, AFTER]] });
  await gate(f);
  assert.deepEqual([f.calls.map(([, , state]) => state), tierLabelCalls(f)], [['success'], [['removeLabel', 'review:human']]]);
  const kept = tiered({ labels: ['review:human', 'review:agent'], labelEvents: [['review:human', 'friend', BEFORE], ['review:agent', OWNER, AFTER]] });
  await gate(kept);
  assert.deepEqual(kept.calls.map(([, , state]) => state), ['pending']);
  const failed = tiered({ labels: ['review:human', 'review:agent'], labelEvents: [['review:human', 'fayers-ai-bot[bot]', BEFORE], ['review:agent', OWNER, AFTER]] });
  failed.github.rest.issues.removeLabel = async () => {
    throw Object.assign(new Error('Server Error'), { status: 500 });
  };
  await gate(failed);
  assert.deepEqual(failed.calls.map(([, , state]) => state), ['pending']);
});

test('review:human counts only the owner approval, and a Copilot approval moves the owner PR to review:agent', async () => {
  const copilot = [['copilot-pull-request-reviewer[bot]', 'APPROVED', true]];
  const base = { labels: ['review:human'], permission: 'write' };
  assert.deepEqual((await outcome({ ...base, reviews: [['friend', 'APPROVED']] }))[0], ['pending']);
  assert.deepEqual((await outcome({ ...base, comments: [['friend', 'approved', AFTER]] }))[0], ['pending']);
  assert.deepEqual((await outcome({ ...base, reviews: copilot }))[0], ['pending']);
  assert.deepEqual((await outcome({ ...base, author: OWNER, reviews: copilot }))[0], ['success']);
  assert.deepEqual((await outcome({ ...base, reviews: [[OWNER, 'APPROVED']] }))[0], ['success']);
  assert.deepEqual((await outcome({ ...base, author: OWNER, comments: [[OWNER, 'approved', AFTER]], ...COPILOT_CHANGES }))[0], ['success']);
});

test('a PR that changes a file in a docs adr folder moves from review:agent to review:human', async () => {
  for (const file of ['docs/adr/0001-x.md', 'docs/design/fai/adr/0002-y.md']) {
    const f = tiered({ author: OWNER, files: [file], labels: ['review:agent'], copilotApproved: true });
    await gate(f);
    assert.deepEqual([f.calls.map(([, , state]) => state), f.labelCalls.filter(([call, arg]) => (call === 'addLabels' || call === 'removeLabel') && String(arg).startsWith('review:'))], [['pending'], [['addLabels', ['review:human']], ['removeLabel', 'review:agent']]], file);
  }
});

const tierLabelCalls = (f) => f.labelCalls.filter(([call, arg]) => (call === 'addLabels' || call === 'removeLabel') && String(arg).startsWith('review:'));

test('a review-tier status from the repo owner or a CI app sets the tier and its label, and one from anyone else does not', async () => {
  for (const [name, statuses, expected, labels] of [
    ['owner agent', [['agent', OWNER]], 'success', [['addLabels', ['review:agent']]]],
    ['app agent', [['agent', `${apps[0]}[bot]`]], 'success', [['addLabels', ['review:agent']]]],
    ['owner human', [['human', OWNER]], 'pending', [['addLabels', ['review:human']]]],
    ['newest trusted status wins', [['human', OWNER], ['agent', OWNER]], 'pending', [['addLabels', ['review:human']]]],
    ['collaborator agent', [['agent', 'friend']], 'pending', [['addLabels', ['review:human']]]],
    ['failed owner status', [['agent', OWNER, 'failure']], 'pending', [['addLabels', ['review:human']]]],
  ]) {
    const f = tiered({ labels: [], tierStatuses: { abc: statuses } });
    await gate(f);
    assert.deepEqual([f.calls.map(([, , state]) => state), tierLabelCalls(f)], [[expected], labels], name);
  }
});

test('a review-tier status on an earlier head holds while the diff since is kept, and else its bot-mirrored review:agent label counts as review:maintainers', async () => {
  const activities = [['old', BEFORE, 'branch_creation', '0'.repeat(40)], ['abc', PUSHED, 'force_push', 'old']];
  for (const [name, head, expected, labels] of [
    ['kept', KEPT_DIFF, 'success', []],
    ['changed', [{ ...KEPT_DIFF[0], patch: '@@ -1 +1 @@\n+c' }], 'pending', [['addLabels', ['review:maintainers']]]],
  ]) {
    const f = tiered({ labels: ['review:agent'], labelEvents: [['review:agent', 'github-actions[bot]', PUSHED]], activities, diffs: { abc: head, old: KEPT_DIFF }, tierStatuses: { old: [['agent', OWNER]] } });
    await gate(f);
    assert.deepEqual([f.calls.map(([, , state]) => state), tierLabelCalls(f)], [[expected], labels], name);
  }
});

test('a review-tier status of agent counts as review:human on a PR that changes a file in a docs adr folder', async () => {
  const f = tiered({ labels: [], files: ['docs/adr/0001-x.md'], tierStatuses: { abc: [['agent', OWNER]] } });
  await gate(f);
  assert.deepEqual([f.calls.map(([, , state]) => state), tierLabelCalls(f)], [['pending'], [['addLabels', ['review:human']]]]);
});

test('a review-tier status of agent leaves the review:human that automation added to an ADR change, so the label does not flap', async () => {
  const options = { files: ['docs/adr/0001-x.md'], labels: ['review:agent', 'review:human'], labelEvents: [['review:agent', OWNER, BEFORE], ['review:human', 'fayers-ai-bot[bot]', BEFORE]], tierStatuses: { abc: [['agent', OWNER]] } };
  const f = tiered(options);
  await gate(f);
  assert.deepEqual(f.labelCalls.filter((call) => [call[1]].flat().some((name) => name.startsWith('review:'))), []);
  assert.deepEqual(f.calls.map(([, , state]) => state), ['pending']);
  const plain = tiered({ ...options, files: [OWNED_FILE] });
  await gate(plain);
  assert.deepEqual(plain.labelCalls.filter(([, name]) => name === 'review:human'), [['removeLabel', 'review:human']]);
});

test('a PR that changes no file in an adr folder keeps review:agent', async () => {
  const f = tiered({ author: OWNER, files: ['docs/adr-notes.md', 'src/adr/x.js'], labels: ['review:agent'], copilotApproved: true });
  await gate(f);
  assert.deepEqual(f.labelCalls.filter(([call, arg]) => (call === 'addLabels' || call === 'removeLabel') && String(arg).startsWith('review:')), []);
});

const approvedAgentCalls = (f) => f.labelCalls.filter((call) => [call[1]].flat().includes('approved:agent'));

test('approved:agent is added once review:agent has a local-review success on the head', async () => {
  const f = tiered({ labels: ['review:agent'] });
  await gate(f);
  assert.deepEqual(approvedAgentCalls(f), [['createLabel', 'approved:agent'], ['addLabels', ['approved:agent']]]);
});

test('approved:agent is added when Copilot approves an owner PR with a local-review success and review:agent is added', async () => {
  const f = tiered({ author: OWNER, labels: ['bug'], reviews: [], copilotApproved: true });
  await gate(f);
  assert.deepEqual(approvedAgentCalls(f), [['createLabel', 'approved:agent'], ['addLabels', ['approved:agent']]]);
});

test('approved:agent is not added when adding the review:agent tier failed', async () => {
  const f = tiered({ author: OWNER, labels: ['bug'], reviews: [], copilotApproved: true });
  const add = f.github.rest.issues.addLabels;
  f.github.rest.issues.addLabels = async (args) => (args.labels.includes('review:agent') ? undefined : add(args));
  await gate(f);
  assert.deepEqual(approvedAgentCalls(f), []);
});

test('approved:agent is not added without a local-review success, a review:agent tier or on a human tier', async () => {
  for (const options of [{ labels: ['review:agent'], localReview: null }, { labels: ['review:human'] }, { labels: ['review:maintainers'] }]) {
    const f = tiered(options);
    await gate(f);
    assert.deepEqual(approvedAgentCalls(f), [], JSON.stringify(options));
  }
});

test('approved:agent is removed when automation added it and the local-review success is gone, and kept when a person added it with the tier', async () => {
  const bot = tiered({ labels: ['review:agent', 'approved:agent'], localReview: null, labelEvents: [['review:agent', OWNER, '2020-01-01T00:00:00Z'], ['approved:agent', 'github-actions[bot]', '2020-01-01T00:00:00Z']] });
  await gate(bot);
  assert.deepEqual(approvedAgentCalls(bot), [['removeLabel', 'approved:agent']]);
  const held = tiered({ labels: ['review:agent', 'approved:agent'] });
  await gate(held);
  assert.deepEqual(approvedAgentCalls(held), []);
});

test('approved:agent is removed when a person added it while no agent approval holds', async () => {
  const f = tiered({ labels: ['review:human', 'approved:agent'], labelEvents: [['approved:agent', 'friend', '2020-01-01T00:00:00Z']] });
  await gate(f);
  assert.deepEqual(approvedAgentCalls(f), [['removeLabel', 'approved:agent']]);
});

test('approved:agent is not added when the head moved or review:agent was removed after the gate read the PR', async () => {
  for (const change of [
    (data) => {
      data.head.sha = 'def';
    },
    (data) => {
      data.labels = [];
    },
  ]) {
    const f = tiered({ labels: ['review:agent'] });
    const read = f.github.rest.pulls.get;
    let n = 0;
    f.github.rest.pulls.get = async (args) => {
      const result = await read(args);
      if (++n === 1) change(result.data);
      return result;
    };
    await gate(f);
    assert.deepEqual(approvedAgentCalls(f), []);
  }
});

test('approved:agent stays on a PR that closed after the gate read it', async () => {
  const f = tiered({ labels: ['review:human', 'approved:agent'], labelEvents: [['approved:agent', 'friend', '2020-01-01T00:00:00Z']] });
  const read = f.github.rest.pulls.get;
  let n = 0;
  f.github.rest.pulls.get = async (args) => {
    const result = await read(args);
    if (++n > 1) result.data.state = 'closed';
    return result;
  };
  await gate(f);
  assert.deepEqual(approvedAgentCalls(f), []);
});

test('moving a review:human PR to review:agent creates the label only when the PR lacks it', async () => {
  const reviews = [['copilot-pull-request-reviewer[bot]', 'APPROVED', true, 'abc', '### \u{1F7E2} Approval recommended']];
  const creates = async (labels) => {
    const f = tiered({ author: OWNER, labels, copilotApproved: false, reviews });
    await gate(f);
    return f.labelCalls.filter(([call, label]) => call === 'createLabel' && label === 'review:agent');
  };
  assert.deepEqual(await creates(['review:human']), [['createLabel', 'review:agent']]);
  assert.deepEqual(await creates(['review:human', 'review:agent']), []);
});
