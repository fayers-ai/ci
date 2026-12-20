const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { plan, dependencyToken } = require('../../../automation/pipeline.js');
const { planArgs } = require('../../../automation/plan-args.js');
const { findMissedClosed, replayClosed, SWEEP_WINDOW_MS } = require('./closed-sweep.js');
const { PROJECT_ID, STATUS_OPTION } = require('./sync-project-status.js');

const NOW = Date.parse('2026-01-01T12:00:00Z');
const ago = (ms) => new Date(NOW - ms).toISOString();
const read = (...parts) => fs.readFileSync(path.join(__dirname, '..', '..', '..', ...parts), 'utf8');

function closedPr(number, { labels = [], updated = ago(60_000), closed = updated, ref = 'feature', state = 'closed' } = {}) {
  return { number, state, updated_at: updated, closed_at: closed, head: { ref, sha: `sha${number}` }, labels: labels.map((name) => ({ name })) };
}

async function find({ prs, boards = {}, project = true }) {
  const outputs = {};
  const github = {
    rest: { pulls: { list: async () => ({ data: prs }) } },
    graphql: async (_query, { number }) => ({ repository: { pullRequest: { number, projectItems: { nodes: boards[number] ? [{ project: { id: PROJECT_ID }, fieldValueByName: { optionId: STATUS_OPTION[boards[number]] } }] : [] } } } }),
  };
  await findMissedClosed({ github, context: { repo: { owner: 'o', repo: 'r' } }, core: { info() {}, setOutput: (key, value) => (outputs[key] = value) }, project, now: NOW });
  return { numbers: JSON.parse(outputs.numbers), recheck: outputs.recheck };
}

async function replay({ prs, numbers = prs.map(({ number }) => number), project = true }) {
  const calls = [];
  const replayed = (kind) => async ({ context, github, removeClient, client, token }) => calls.push([kind, context.payload.pull_request.number, context.payload.action, context.eventName, context.repo.repo, github?.name ?? removeClient?.name ?? client?.name, token]);
  const github = { name: 'github', rest: { pulls: { get: async ({ pull_number }) => ({ data: prs.find(({ number }) => number === pull_number) }) } } };
  await replayClosed({
    github,
    context: { repo: { owner: 'o', repo: 'r' }, payload: { repository: { name: 'r' } } },
    core: { info() {}, warning: (message) => calls.push(['warning', message]) },
    getOctokit: (token) => ({ name: `octokit:${token}` }),
    automationToken: 'app',
    dependenciesToken: 'org',
    numbers: JSON.stringify(numbers),
    project,
    handlers: { clearStateLabels: replayed('labels'), checkDependencies: replayed('dependencies'), sync: replayed('sync'), deleteClosedBranch: replayed('branch') },
  });
  return calls;
}

const labels = (number) => ['labels', number, 'closed', 'pull_request', 'r', 'octokit:app', undefined];
const dependencies = (number) => ['dependencies', number, 'closed', 'pull_request', 'r', 'github', 'org'];
const sync = (number) => ['sync', number, 'closed', 'pull_request', 'r', 'octokit:app', undefined];
const branch = (number) => ['branch', number, 'closed', 'pull_request', 'r', 'octokit:app', undefined];

test('finds recently closed PRs that kept a state label or are not done on the board, and rechecks dependents only for a state label', async () => {
  const prs = [closedPr(1, { labels: ['blocked:conflicts'] }), closedPr(2), closedPr(3), closedPr(4, { labels: ['review:agent'] })];
  assert.deepEqual(await find({ prs, boards: { 2: 'REVIEW', 3: 'DONE', 4: 'DONE' } }), { numbers: [1, 2], recheck: 'true' });
  assert.deepEqual(await find({ prs: prs.slice(1), boards: { 2: 'REVIEW', 3: 'DONE', 4: 'DONE' } }), { numbers: [2], recheck: 'false' });
});

test('finds a closed PR that kept only a pending label, without rechecking dependents', async () => {
  assert.deepEqual(await find({ prs: [closedPr(1, { labels: ['pending:other'] })], project: false }), { numbers: [1], recheck: 'false' });
});

test('skips PRs closed before the sweep window and release PRs', async () => {
  const prs = [
    closedPr(1, { labels: ['blocked:checks'], updated: ago(SWEEP_WINDOW_MS + 1) }),
    closedPr(2, { labels: ['pending:approval'], ref: 'release-please--branches--main' }),
  ];
  assert.deepEqual(await find({ prs }), { numbers: [], recheck: 'false' });
});

test('without the project board only state labels count', async () => {
  assert.deepEqual(await find({ prs: [closedPr(1, { labels: ['blocked:changes-requested'] }), closedPr(2)], boards: { 2: 'REVIEW' }, project: false }), { numbers: [1], recheck: 'true' });
});

test('a failed lookup warns and finds no PRs, so the job goes on', async () => {
  const outputs = {};
  const warnings = [];
  await findMissedClosed({ github: { rest: { pulls: { list: async () => { throw new Error('boom'); } } } }, context: { repo: { owner: 'o', repo: 'r' } }, core: { info() {}, warning: (message) => warnings.push(message), setOutput: (key, value) => (outputs[key] = value) }, project: true, now: NOW });
  assert.deepEqual(outputs, { numbers: '[]', recheck: 'false' });
  assert.deepEqual(warnings, ['Could not find missed closed events: boom']);
});

test('replays the closed event: clears labels first, rechecks dependents only when state labels were present, then syncs the board', async () => {
  const calls = await replay({ prs: [closedPr(1, { labels: ['blocked:conflicts'] }), closedPr(2)] });
  assert.deepEqual(calls, [labels(1), dependencies(1), sync(1), branch(1), labels(2), sync(2), branch(2)]);
});

test('without the project board the replay leaves the board alone', async () => {
  assert.deepEqual(await replay({ prs: [closedPr(1, { labels: ['blocked:checks'] })], project: false }), [labels(1), dependencies(1), branch(1)]);
});

test('a PR reopened since it was found is not replayed', async () => {
  assert.deepEqual(await replay({ prs: [closedPr(1, { labels: ['blocked:checks'], state: 'open' })] }), []);
});

test('a failed replay warns and the sweep goes on', async () => {
  const calls = [];
  await replayClosed({
    github: { rest: { pulls: { get: async ({ pull_number }) => ({ data: closedPr(pull_number, { labels: ['blocked:checks'] }) }) } } },
    context: { repo: { owner: 'o', repo: 'r' }, payload: {} },
    core: { info() {}, warning: (message) => calls.push(message) },
    getOctokit: () => ({}),
    automationToken: 'app',
    numbers: '[1,2]',
    project: false,
    handlers: { clearStateLabels: async ({ context }) => { if (context.payload.number === 1) throw new Error('boom'); calls.push(context.payload.number); }, checkDependencies: async () => {}, sync: async () => {}, deleteClosedBranch: async () => {} },
  });
  assert.deepEqual(calls, ['Could not replay the closed event of PR #1: boom', 2]);
});

test('the org token is minted only for a closed or reopened event, or a sweep that found a PR whose dependents need a recheck', () => {
  const workflow = read('.github', 'workflows', 'pr-automation.yml');
  const org = workflow.match(/- id: ci-bot-org\n {8}if: (.*)\n/)[1];
  assert.equal(org, `(contains(fromJSON('["issues", "pull_request"]'), steps.event.outputs.name) && contains(fromJSON('["closed", "reopened"]'), steps.event.outputs.action)) || steps.event.outputs.reopened == 'true' || steps.missed.outputs.recheck == 'true'`);
  assert.match(workflow, /- id: missed\n {8}if: steps.ci-bot.outputs.token != '' && contains\(fromJSON\('\["push", "schedule"\]'\), steps.event.outputs.name\)\n {8}uses: fayers-ai\/ci\/.github\/actions\/closed-sweep@main\n {8}with:\n {10}github-token: \$\{\{ steps.ci-bot.outputs.token \}\}\n/);
  assert.ok(workflow.indexOf('- id: ci-bot\n') < workflow.indexOf('- id: missed'));
  assert.match(read('.github', 'actions', 'closed-sweep', 'action.yml'), /- name: Find missed closed events\n {6}id: find\n {6}continue-on-error: true\n/);
  assert.ok(workflow.indexOf('- id: missed') < workflow.indexOf('- id: ci-bot-org'));
  assert.match(workflow, /closed-prs: \$\{\{ steps.missed.outputs.numbers \}\}/);
  const replays = (automationToken, closedPrs) => plan(planArgs('push', '', { automationToken, closedPrs })).includes('Replay missed closed events');
  assert.equal(replays('token', ''), false);
  assert.equal(replays('token', '[]'), false);
  assert.equal(replays('token', '[1]'), true);
  assert.equal(replays('', '[1]'), false);
  const inputs = { automationToken: 'automation', dependenciesToken: 'org' };
  assert.equal(dependencyToken({ ...inputs, eventAction: 'closed' }), 'org');
  assert.equal(dependencyToken({ ...inputs, eventAction: 'reopened' }), 'org');
  assert.equal(dependencyToken({ ...inputs, eventAction: 'opened' }), 'automation');
  assert.equal(dependencyToken({ ...inputs, dependenciesToken: '', eventAction: 'closed' }), 'automation');
});

test('a closed PR that kept only approved:agent is done', async () => {
  assert.deepEqual(await find({ prs: [closedPr(1, { labels: ['approved:agent'] })], project: false }), { numbers: [], recheck: 'false' });
});
