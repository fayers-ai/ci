const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { plan } = require('../../../automation/pipeline.js');
const { planArgs } = require('../../../automation/plan-args.js');
const { load, apply, PR_EVENT_WORKFLOW, PR_EVENT_PATH } = require('./pr-event.js');
const { tempDir } = require('../../scripts/temp-dir.js');

const read = (...parts) => fs.readFileSync(path.join(__dirname, '..', '..', '..', ...parts), 'utf8');
const repo = { owner: 'fayers-ai', repo: 'prompts' };
const HEAD = { sha: 'abc', repo: { full_name: 'someone/prompts' } };

function setup({ event, pr = {}, run = {} } = {}) {
  const dir = tempDir('pr-event-');
  const artifact = path.join(dir, 'artifact');
  fs.mkdirSync(artifact);
  if (event !== undefined) fs.writeFileSync(path.join(artifact, 'event.json'), typeof event === 'string' ? event : JSON.stringify(event));
  const outputs = {};
  const messages = [];
  const fetched = { number: 7, state: 'open', draft: false, head: HEAD, labels: [{ name: 'review:agent' }], ...pr };
  const calls = [];
  const get = async (args) => {
    calls.push(args);
    if (pr === null) throw Object.assign(new Error('Not Found'), { status: 404 });
    return { data: fetched };
  };
  const github = { rest: { pulls: { get } } };
  const core = {
    setOutput: (key, value) => (outputs[key] = value),
    info: (message) => messages.push(message),
    setFailed: (message) => messages.push(`failed: ${message}`),
  };
  const context = {
    eventName: 'workflow_run',
    repo,
    payload: { repository: { full_name: 'fayers-ai/prompts' }, workflow_run: { name: '42', path: PR_EVENT_PATH, conclusion: 'success', event: 'pull_request', head_sha: HEAD.sha, head_repository: HEAD.repo, ...run } },
  };
  const file = path.join(dir, 'pr-event.json');
  return { github, core, context, outputs, messages, calls, file, run: () => load({ github, context, core, artifact, file }) };
}

const saved = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

test('a recorded PR event becomes a pull_request event with the PR fetched from the API', async () => {
  const s = setup({ event: { number: 7, action: 'labeled', label: { name: 'review:agent' }, requested_reviewer: null, requested_team: null }, run: { id: 99, created_at: '2026-12-07T18:53:53Z' } });
  await s.run();
  assert.deepEqual(s.calls, [{ ...repo, pull_number: 7 }]);
  assert.deepEqual(s.outputs, { name: 'pull_request', action: 'labeled', number: '7' });
  const { eventName, payload } = saved(s.file);
  assert.equal(eventName, 'pull_request');
  assert.equal(payload.pull_request.labels[0].name, 'review:agent');
  assert.deepEqual(payload.label, { name: 'review:agent' });
  assert.deepEqual(payload.repository, { full_name: 'fayers-ai/prompts' });
  assert.equal(payload.run_id, 99);
  assert.equal(payload.event_at, '2026-12-07T18:53:53Z');
});

test('only the allowed fields of the record reach the payload', async () => {
  const s = setup({ event: { number: 7, action: 'review_requested', requested_reviewer: { login: 'Copilot', type: 'Bot', extra: 1 }, pull_request: { head: { ref: 'evil' } } } });
  await s.run();
  const { payload } = saved(s.file);
  assert.deepEqual(payload.requested_reviewer, { login: 'Copilot', type: 'Bot' });
  assert.deepEqual(payload.pull_request.head, HEAD);
  assert.equal(payload.label, undefined);
});

test('a dequeued record keeps its reason', async () => {
  const s = setup({ event: { number: 7, action: 'dequeued', reason: 'failed_checks', label: null } });
  await s.run();
  assert.equal(saved(s.file).payload.reason, 'failed_checks');
});

for (const [name, event] of [
  ['a number that is not a positive integer', { number: '7', action: 'opened' }],
  ['an unknown action', { number: 7, action: 'deleted' }],
  ['a label without a string name', { number: 7, action: 'labeled', label: { name: 3 } }],
  ['a reviewer without a string login', { number: 7, action: 'review_requested', requested_reviewer: { login: {} } }],
  ['a reason that is not a word', { number: 7, action: 'dequeued', reason: 'manual; rm' }],
  ['broken JSON', '{'],
]) {
  test(`a record with ${name} fails the step`, async () => {
    const s = setup({ event });
    await s.run();
    assert.equal(s.outputs.name, 'skipped');
    assert.ok(s.messages.some((message) => message.startsWith('failed: Invalid')), s.messages.join('\n'));
    assert.ok(!fs.existsSync(s.file));
  });
}

for (const [name, pr, event] of [
  ['another head commit', { head: { ...HEAD, sha: 'other' } }, { number: 7, action: 'synchronize' }],
  ['another head repo', { head: { ...HEAD, repo: { full_name: 'other/prompts' } } }, { number: 7, action: 'synchronize' }],
  ['an open PR on a closed event', {}, { number: 7, action: 'closed' }],
  ['a closed PR on an open event', { state: 'closed' }, { number: 7, action: 'labeled', label: { name: 'review:agent' } }],
  ['a draft PR on ready_for_review', { draft: true }, { number: 7, action: 'ready_for_review' }],
  ['a ready PR on converted_to_draft', {}, { number: 7, action: 'converted_to_draft' }],
  ['a label the PR does not have', {}, { number: 7, action: 'labeled', label: { name: 'blocked:checks' } }],
  ['a deleted head repo on an open event', { head: { sha: HEAD.sha, repo: null } }, { number: 7, action: 'synchronize' }],
  ['a PR that does not exist', null, { number: 7, action: 'opened' }],
]) {
  test(`a record that disagrees with the live PR (${name}) is skipped`, async () => {
    const s = setup({ event, pr });
    await s.run();
    assert.deepEqual(s.outputs, { name: 'skipped', action: '', number: '' });
    assert.ok(!fs.existsSync(s.file));
    assert.ok(!s.messages.some((message) => message.startsWith('failed: ')));
  });
}

test('a closed PR whose head repo was deleted still matches on the head commit', async () => {
  const s = setup({ event: { number: 7, action: 'closed' }, pr: { state: 'closed', head: { sha: HEAD.sha, repo: null } } });
  await s.run();
  assert.equal(s.outputs.name, 'pull_request');
});

test('a missing record fails the step as not downloaded', async () => {
  const s = setup();
  await s.run();
  assert.equal(s.outputs.name, 'skipped');
  assert.ok(s.messages.some((message) => message.startsWith('failed: ') && message.includes('record not downloaded')), s.messages.join('\n'));
});

test('a PR event run from another trigger than pull_request is skipped', async () => {
  const s = setup({ event: { number: 7, action: 'opened' }, run: { event: 'workflow_dispatch' } });
  await s.run();
  assert.equal(s.outputs.name, 'skipped');
  assert.deepEqual(s.calls, []);
});

test('a PR event run that did not succeed is skipped', async () => {
  const s = setup({ event: { number: 7, action: 'opened' }, run: { conclusion: 'failure' } });
  await s.run();
  assert.equal(s.outputs.name, 'skipped');
  assert.deepEqual(s.calls, []);
});

test('other events pass through unchanged', async () => {
  const s = setup();
  s.context.eventName = 'issue_comment';
  s.context.payload = { action: 'created', issue: { number: 4 } };
  await s.run();
  assert.deepEqual(s.outputs, { name: 'issue_comment', action: 'created', number: '4' });
  assert.ok(!fs.existsSync(s.file));
  s.context.eventName = 'workflow_run';
  s.context.payload = { action: 'completed', workflow_run: { name: 'CI' } };
  await s.run();
  assert.deepEqual(s.outputs, { name: 'workflow_run', action: 'completed', number: '' });
});

test('a native pull_request or review event is saved with the time of its run', async () => {
  for (const eventName of ['pull_request', 'pull_request_review']) {
    const s = setup();
    s.context.eventName = eventName;
    s.context.runId = 99;
    s.context.payload = { action: 'labeled', pull_request: { number: 4 } };
    const runs = [];
    s.github.rest.actions = { getWorkflowRun: async (args) => { runs.push(args); return { data: { created_at: '2026-12-07T18:53:53Z' } }; } };
    await s.run();
    assert.deepEqual(s.outputs, { name: eventName, action: 'labeled', number: '4' });
    assert.deepEqual(runs, [{ ...s.context.repo, run_id: 99 }]);
    const { eventName: savedName, payload } = saved(s.file);
    assert.equal(savedName, eventName);
    assert.equal(payload.event_at, '2026-12-07T18:53:53Z');
    assert.equal(payload.pull_request.number, 4);
  }
});

test('apply swaps in the saved event and leaves the context alone without one', () => {
  const dir = tempDir('pr-event-');
  const file = path.join(dir, 'pr-event.json');
  const context = { eventName: 'workflow_run', payload: { workflow_run: {} } };
  apply(context, file);
  assert.equal(context.eventName, 'workflow_run');
  fs.writeFileSync(file, JSON.stringify({ eventName: 'pull_request', payload: { action: 'opened' } }));
  assert.equal(apply(context, file), context);
  assert.deepEqual(context, { eventName: 'pull_request', payload: { action: 'opened' } });
});

test('the PR event workflow records a fork run with no secrets and runs a same-repo run inline', () => {
  const workflow = read('.github', 'workflows', 'pr-event.yml');
  assert.ok(workflow.startsWith(`name: ${PR_EVENT_WORKFLOW}\n`));
  assert.ok(workflow.includes('    types: [ready_for_review, converted_to_draft, edited, labeled, unlabeled, enqueued, dequeued, closed]\n'));
  assert.ok(workflow.includes('\n  pull_request_review:\n    types: [submitted, dismissed]\n'));
  assert.match(workflow, /\npermissions: \{\}\n/);
  assert.doesNotMatch(workflow, /pull_request_target|checkout/);
  const jobIf = workflow.match(/\n {4}if: (.*)/g);
  assert.equal(jobIf.length, 2);
  assert.match(jobIf[0], /^\n {4}if: github\.event\.action == 'closed' && github\.event\.pull_request\.merged && github\.event\.pull_request\.base\.ref == 'main' && github\.event\.pull_request\.head\.ref == 'release-please--branches--main'$/);
  assert.ok(workflow.includes('    uses: ./.github/workflows/release-please.yml\n'));
  jobIf.shift();
  assert.match(jobIf[0], /^\n {4}if: \$\{\{ vars\.BOT_AUTOMATION != 'true' && github\.event\.action != 'closed' && !\(\(github\.event\.action == 'labeled' \|\| github\.event\.action == 'unlabeled'\) && github\.event\.sender\.type == 'Bot' && contains\(/);
  assert.ok(!jobIf[0].includes('blocked:conflicts') && !jobIf[0].includes('review:'), 'the tier and conflicts label events stay');
  const steps = workflow.split('\n      - ').slice(1);
  const same = 'github.event.pull_request.head.repo.full_name == github.repository';
  const fork = 'github.event.pull_request.head.repo.full_name != github.repository';
  assert.ok(steps.length > 3);
  for (const step of steps) {
    assert.ok(step.includes(`if: ${same}`) || step.includes(`if: ${fork}`), step);
    if (step.includes(fork)) assert.doesNotMatch(step, /secrets\.|\$\{\{ (?!github\.event\.pull_request\.head)/, step);
  }
  const record = steps.find((step) => step.includes('jq '));
  assert.ok(record.includes('GITHUB_EVENT_NAME'));
  assert.match(read('.github', 'actions', 'pr-event', 'action.yml'), /if: [^\n]*github\.event\.workflow_run\.event\b/);
  const automation = read('.github', 'workflows', 'project-automation.yml');
  assert.match(automation, new RegExp(`workflows: \\[[^\\]]*${PR_EVENT_WORKFLOW}[^\\]]*\\]`));
  assert.ok(JSON.parse(read('.github', 'shared-files.json')).some(({ from }) => from === '.github/workflows/pr-event.yml'));
});

test('a recorded review becomes a pull_request_review event, and a review record needs a review action', async () => {
  const s = setup({ event: { event: 'pull_request_review', number: 7, action: 'submitted' }, run: { event: 'pull_request_review' } });
  await s.run();
  assert.deepEqual(s.outputs, { name: 'pull_request_review', action: 'submitted', number: '7' });
  assert.equal(saved(s.file).eventName, 'pull_request_review');
  const bad = setup({ event: { event: 'pull_request_review', number: 7, action: 'labeled' }, run: { event: 'pull_request_review' } });
  await bad.run();
  assert.equal(bad.outputs.name, 'skipped');
  const mixed = setup({ event: { number: 7, action: 'opened' }, run: { event: 'pull_request_review' } });
  await mixed.run();
  assert.equal(mixed.outputs.name, 'skipped');
});

test('pr-automation hears a recorded or inline review as the PR review relay did', () => {
  for (const name of ['Hold auto-merge on a Copilot review without approval', 'Sync project status']) assert.ok(plan(planArgs('pull_request_review', 'submitted')).includes(name), name);
});

test('a PR event run gets its own group, and a same-repo one is skipped', () => {
  const group = read('.github', 'workflows', 'project-automation.yml').match(/^ {2}group: (.*)$/m)[1];
  const title = 'github.event.workflow_run.display_title';
  const prEvent = `github.event.workflow_run.path == '${PR_EVENT_PATH}'`;
  const sameRepo = `${prEvent} && github.event.workflow_run.head_repository.full_name == github.repository && !startsWith(${title}, 'review-requested-') && !startsWith(${title}, 'dequeued-') && ${title} ||`;
  assert.ok(!group.includes(sameRepo), group);
  assert.ok(group.includes(`${prEvent} && format('pr-event-{0}-{1}', github.event.workflow_run.head_repository.full_name, ${title}) ||`), group);
  assert.doesNotMatch(group.split("format('run-")[0], /pull_requests\[0\]/);
  assert.ok(read('.github', 'workflows', 'pr-event.yml').includes("format('dequeued-{0}-{1}', github.event.pull_request.number, github.run_id)"));
  const cancel = read('.github', 'workflows', 'project-automation.yml').match(/^ {2}cancel-in-progress: (.*)$/m)[1];
  assert.doesNotMatch(cancel, /dequeued-/);
});

test('a PR event run is matched by its workflow path, since its name is its run-name', () => {
  for (const file of [['.github', 'workflows', 'project-automation.yml'], ['.github', 'actions', 'pr-event', 'action.yml']]) {
    const text = read(...file);
    assert.doesNotMatch(text, /workflow_run\.name == 'PR event'/, file.join('/'));
    assert.ok(text.includes(`github.event.workflow_run.path == '${PR_EVENT_PATH}'`), file.join('/'));
  }
  assert.ok(read('.github', 'workflows', 'pr-event.yml').includes('\nrun-name: '));
});

test('a run of another workflow named PR event passes through', async () => {
  const { outputs, run } = setup({ run: { name: PR_EVENT_WORKFLOW, path: '.github/workflows/other.yml' } });
  await run();
  assert.equal(outputs.name, 'workflow_run');
});

test('no workflow or action uses pull_request_target', () => {
  for (const dir of [path.join('.github', 'workflows'), path.join('.github', 'actions', 'pr-automation')]) {
    for (const name of fs.readdirSync(path.join(__dirname, '..', '..', '..', dir)).filter((name) => name.endsWith('.yml'))) {
      assert.doesNotMatch(read(dir, name), /pull_request_target/, name);
    }
  }
});

function reconcileSetup({ statuses = [], pr = {}, name = 'CI', pulls = [{ number: 7 }], associated = [] } = {}) {
  const s = setup({ pr: { title: 'T', body: 'B', ...pr }, run: { name, path: '.github/workflows/ci.yml', event: 'pull_request', pull_requests: pulls } });
  const written = [];
  s.github.rest.repos = {
    listCommitStatusesForRef: async () => ({ data: statuses }),
    createCommitStatus: async (args) => written.push(args),
    listPullRequestsAssociatedWithCommit: async () => ({ data: associated }),
  };
  s.written = written;
  return s;
}
const fingerprint = (s) => s.written[0].description;

test('a CI run of a head with no automation status reconciles it and records the fingerprint', async () => {
  const s = reconcileSetup();
  await s.run();
  assert.deepEqual(s.outputs, { name: 'pull_request', action: 'reconcile', number: '7', reopened: 'false' });
  assert.equal(saved(s.file).payload.action, 'reconcile');
  assert.equal(saved(s.file).payload.pull_request.number, 7);
  assert.equal(s.written.length, 1);
  assert.equal(s.written[0].context, 'automation');
  assert.equal(s.written[0].sha, 'abc');
  assert.ok(fingerprint(s).length < 140);
  assert.match(fingerprint(s), /^open ready /);
});

test('a Copilot run reconciles too, finding the PR from the head commit when the run lists none', async () => {
  const s = reconcileSetup({ name: 'Running Copilot Code Review', pulls: [], associated: [{ number: 7, state: 'open', head: HEAD }, { number: 8, state: 'open', head: { sha: 'abc', repo: { full_name: 'other/x' } } }] });
  await s.run();
  assert.equal(s.outputs.action, 'reconcile');
  assert.equal(s.outputs.number, '7');
});

test('a run whose head has no open PR is skipped', async () => {
  const s = reconcileSetup({ pulls: [], associated: [] });
  await s.run();
  assert.deepEqual(s.outputs, { name: 'skipped', action: '', number: '' });
});

test('an unchanged fingerprint is not written again, and an edit or a reopen is told apart', async () => {
  const first = reconcileSetup();
  await first.run();
  const same = reconcileSetup({ statuses: [{ context: 'automation', description: fingerprint(first) }] });
  await same.run();
  assert.equal(same.written.length, 0);
  assert.equal(same.outputs.reopened, 'false');
  const edited = reconcileSetup({ statuses: [{ context: 'automation', description: fingerprint(first) }], pr: { body: 'changed' } });
  await edited.run();
  assert.equal(edited.written.length, 1);
  assert.equal(edited.outputs.action, 'reconcile');
  const reopened = reconcileSetup({ statuses: [{ context: 'automation', description: fingerprint(first).replace('open', 'closed') }] });
  await reopened.run();
  assert.equal(reopened.outputs.reopened, 'true');
});

test('a closed PR is recorded as closed and skipped', async () => {
  const s = reconcileSetup({ pr: { state: 'closed' } });
  await s.run();
  assert.match(fingerprint(s), /^closed /);
  assert.equal(s.outputs.name, 'skipped');
});

test('a run for an older head than the PR is skipped and records nothing', async () => {
  const s = reconcileSetup({ pr: { head: { sha: 'new', repo: HEAD.repo } } });
  await s.run();
  assert.equal(s.outputs.name, 'skipped');
  assert.equal(s.written.length, 0);
});

test('a requested CI run starts only the CI requested workflow, which no other run cancels', () => {
  assert.match(read('.github', 'workflows', 'project-automation.yml'), /workflows: \[CI, PR event\]\n {4}types: \[completed\]\n/);
  const requested = read('.github', 'workflows', 'ci-requested.yml');
  assert.match(requested, /workflows: \[CI\]\n {4}types: \[requested\]\n/);
  assert.doesNotMatch(requested, /concurrency:/);
});

test('pr-automation runs its PR steps on a reconcile event and reads CI results only when CI completed', () => {
  for (const name of ['Request a Copilot review', 'Label breaking PR']) assert.ok(plan(planArgs('pull_request', 'reconcile')).includes(name), name);
  assert.ok(!plan(planArgs('pull_request', 'reconcile', { payload: { action: 'requested' } })).includes('Label blocked PR'));
  assert.ok(plan(planArgs('pull_request', 'reconcile', { payload: { action: 'completed' } })).includes('Label blocked PR'));
});
