const test = require('node:test');
const assert = require('node:assert/strict');
const { STEPS, plan, run, dependencyToken } = require('./pipeline.js');
const { planArgs } = require('./plan-args.js');

const checkRun = (conclusion) => ({ payload: { check_run: { conclusion } } });
const workflowRun = (name) => ({ payload: { workflow_run: { name } } });
const prComment = { payload: { issue: { pull_request: {} } } };

const PLANS = [
  [
    'pull_request labeled',
    planArgs('pull_request', 'labeled'),
    ['Request a Copilot review', 'Codeowner review gate', 'Check the PR template', 'Label blocked PR', 'Remove a blocked PR from the merge queue', 'Check dependencies', 'Sync project status', 'Label PR by area'],
  ],
  [
    'pull_request_review submitted',
    planArgs('pull_request_review', 'submitted'),
    ['Codeowner review gate', 'Resume auto-merge after an owner approval', 'Label blocked PR', 'Remove a blocked PR from the merge queue', 'Hold auto-merge on a Copilot review without approval', 'Sync project status'],
  ],
  ['issues closed', planArgs('issues', 'closed', { prNumber: '' }), ['Check dependencies', 'Sync project status', 'Ask for a check of a parent when all its sub-issues are closed']],
  ['issues opened', planArgs('issues', 'opened', { prNumber: '' }), ['Sync project status']],
  [
    'issues reopened',
    planArgs('issues', 'reopened', { prNumber: '' }),
    ['Check dependencies', 'Sync project status', 'Reopen the parent of a reopened issue and parents with an open sub-issue'],
  ],
  ['issue_comment on a PR', planArgs('issue_comment', 'created', { ...prComment, prNumber: '' }), ['Codeowner review gate', 'Resume auto-merge after an owner approval', 'Sync project status']],
  ['issue_comment on an issue', planArgs('issue_comment', 'created', { payload: { issue: {} }, prNumber: '' }), []],
  ['check_run completed with a failure', planArgs('check_run', 'completed', checkRun('failure')), ['Remove a blocked PR from the merge queue', 'Label conflicting PR', 'Cancel the other runs of a PR whose required check failed']],
  ['check_run completed cancelled', planArgs('check_run', 'completed', checkRun('cancelled')), ['Remove a blocked PR from the merge queue']],
  [
    'workflow_run CI completed',
    planArgs('workflow_run', 'completed', workflowRun('CI')),
    ['Codeowner review gate', 'Label blocked PR', 'Remove a blocked PR from the merge queue', 'Label conflicting PR', 'Check dependencies', 'Sync project status'],
  ],
  [
    'schedule',
    planArgs('schedule', '', { prNumber: '' }),
    [
      'Refresh answered Copilot review waits',
      'Label PRs with unresolved review threads',
      'Alert on auto-merge PRs missing a required status',
      'Label conflicting PR',
      'Sync project status',
      'Reopen the parent of a reopened issue and parents with an open sub-issue',
    ],
  ],
];

for (const [name, args, steps] of PLANS) {
  test(`plan for ${name} lists the steps that run`, () => {
    assert.deepEqual(plan(args), steps);
  });
}

test('plan skips the steps that need the automation token when it is empty', () => {
  assert.deepEqual(plan(planArgs('pull_request', 'labeled', { automationToken: '' })), ['Codeowner review gate', 'Check the PR template', 'Label blocked PR', 'Check dependencies', 'Label PR by area']);
});

test('plan skips the project sync for a private repo or when the project input is off', () => {
  const sync = (args) => plan(args).includes('Sync project status');
  assert.equal(sync(planArgs('schedule', '', { payload: { repository: { private: true } } })), false);
  assert.equal(sync(planArgs('schedule', '', { project: 'false' })), false);
  assert.equal(sync(planArgs('schedule', '', { payload: { repository: { private: false } } })), true);
});

test('plan replays closed events only for a non-empty list', () => {
  const replay = (closedPrs) => plan(planArgs('schedule', '', { closedPrs })).includes('Replay missed closed events');
  assert.deepEqual([replay(''), replay('[]'), replay('[1]')], [false, false, true]);
});

test('plan labels the threads on a threads-recheck dispatch only', () => {
  assert.ok(plan(planArgs('repository_dispatch', 'threads-recheck')).includes('Label PRs with unresolved review threads'));
  assert.ok(!plan(planArgs('repository_dispatch', 'dependencies-recheck')).includes('Label PRs with unresolved review threads'));
});

test('plan holds auto-merge for a Copilot review run, not for a relayed pull_request event', () => {
  const hold = (args) => plan(args).includes('Hold auto-merge on a Copilot review without approval');
  assert.equal(hold(planArgs('pull_request', 'reconcile', { realEventName: 'workflow_run', ...workflowRun('Running Copilot Code Review') })), true);
  assert.equal(hold(planArgs('pull_request', 'reconcile', { realEventName: 'workflow_run', ...workflowRun('CI') })), false);
  assert.equal(hold(planArgs('pull_request', 'labeled', { realEventName: 'pull_request' })), false);
});

test('plan labels blocked only for a reconcile that a completed CI run started', () => {
  const blocked = (action) => plan(planArgs('pull_request', 'reconcile', { payload: { action } })).includes('Label blocked PR');
  assert.deepEqual([blocked('completed'), blocked('requested')], [true, false]);
});

test('plan ends a closed PR with its cleanup and no template check', () => {
  const steps = plan(planArgs('pull_request', 'closed'));
  assert.ok(steps.includes('Clear state labels on a closed PR'));
  assert.ok(steps.includes('Delete the branch of a PR closed unmerged'));
  assert.ok(!steps.includes('Check the PR template'));
  assert.ok(!steps.includes('Remove a blocked PR from the merge queue'));
});

test('the dependency check uses the dependencies token on a close or reopen, else the automation token', () => {
  const token = (eventAction, dependenciesToken) => dependencyToken({ eventAction, dependenciesToken, automationToken: 'automation' });
  assert.deepEqual([token('closed', 'org'), token('reopened', 'org'), token('closed', ''), token('opened', 'org')], ['org', 'org', 'automation', 'automation']);
});

test('every step has a unique name and a run function', () => {
  assert.equal(new Set(STEPS.map(({ name }) => name)).size, STEPS.length);
  for (const step of STEPS) {
    assert.equal(typeof step.run, 'function', step.name);
    assert.ok(['github', 'automation'].includes(step.client), step.name);
  }
});

/** A fake core that records its calls, and fake clients that name the token they were made for. */
function fakes() {
  const calls = [];
  const core = {
    startGroup: (name) => calls.push(`start ${name}`),
    endGroup: () => calls.push('end'),
    error: (message) => calls.push(`error ${message}`),
  };
  const getOctokit = (token) => ({ token, hook: { wrap() {} } });
  return { calls, core, getOctokit };
}

const inputs = { githubToken: 'github-token', automationToken: 'automation-token', eventName: 'pull_request', eventAction: 'labeled' };

const runWith = (steps, { context = { eventName: 'pull_request', payload: {} }, apply = () => {} } = {}) => {
  const { calls, core, getOctokit } = fakes();
  return { calls, promise: run({ context, core, exec: {}, getOctokit, inputs, steps, apply }) };
};

const step = (name, extra = {}) => ({ name, client: 'github', when: () => true, run: async () => {}, ...extra });

test('run gives each step a client for its token and the automation client as removeClient', async () => {
  const seen = {};
  const record = (name) => async ({ github, removeClient, teamClient }) => {
    seen[name] = { github: github.token, removeClient: removeClient.token, teamClient: teamClient.token };
  };
  const { promise } = runWith([step('plain', { run: record('plain') }), step('token', { client: 'automation', run: record('token') })]);
  await promise;
  assert.deepEqual(seen, {
    plain: { github: 'github-token', removeClient: 'automation-token', teamClient: 'automation-token' },
    token: { github: 'automation-token', removeClient: 'automation-token', teamClient: 'automation-token' },
  });
});

test('run falls back to the github client for removeClient when the automation token is empty', async () => {
  let seen;
  const { calls, core, getOctokit } = fakes();
  await run({ context: { eventName: 'schedule', payload: {} }, core, exec: {}, getOctokit, inputs: { ...inputs, automationToken: '' }, apply: () => {}, steps: [step('plain', { run: async ({ github, removeClient }) => (seen = [github.token, removeClient === github]) })] });
  assert.deepEqual(seen, ['github-token', true]);
  assert.deepEqual(calls, ['start plain', 'end']);
});

test('run evaluates each predicate on the event GitHub gave and relays the event only to the steps that read it', async () => {
  const context = { eventName: 'workflow_run', payload: { id: 'raw' } };
  const relay = (target) => Object.assign(target, { eventName: 'pull_request', payload: { id: 'relayed' } });
  const seen = {};
  const read = (name) => async ({ context: stepContext }) => {
    seen[name] = stepContext.payload.id;
  };
  const steps = [
    step('relayed', { relay: true, run: read('relayed') }),
    step('raw', { relay: false, run: read('raw') }),
    step('predicate', { when: ({ eventName, payload }) => eventName === 'workflow_run' && payload.id === 'raw', run: read('predicate') }),
  ];
  const { promise } = runWith(steps, { context, apply: relay });
  await promise;
  assert.deepEqual(seen, { relayed: 'relayed', raw: 'raw', predicate: 'relayed' });
  assert.deepEqual(context, { eventName: 'workflow_run', payload: { id: 'raw' } });
});

test('run skips a step that does not fit the event', async () => {
  const { calls, promise } = runWith([step('no', { when: () => false }), step('yes')]);
  await promise;
  assert.deepEqual(calls, ['start yes', 'end']);
});

test('run logs the failure of a continue-on-error step and goes on', async () => {
  const exitCode = process.exitCode;
  const { calls, promise } = runWith([
    step('soft', {
      continueOnError: true,
      run: async () => {
        process.exitCode = 1;
        throw new Error('boom');
      },
    }),
    step('after'),
  ]);
  try {
    await promise;
    assert.equal(process.exitCode, exitCode);
  } finally {
    process.exitCode = exitCode;
  }
  assert.deepEqual(calls, ['start soft', 'end', 'error soft: boom', 'start after', 'end']);
});

test('run runs only the always steps after a failure and throws the first failure', async () => {
  const { calls, promise } = runWith([
    step('first', {
      run: async () => {
        throw new Error('first failed');
      },
    }),
    step('skipped'),
    step('always', { always: true }),
    step('second', {
      always: true,
      run: async () => {
        throw new Error('second failed');
      },
    }),
  ]);
  await assert.rejects(promise, { message: 'first failed' });
  assert.deepEqual(calls, ['start first', 'end', 'start always', 'end', 'start second', 'end']);
});

test('run fails a step that sets the exit code through core.setFailed', async () => {
  const exitCode = process.exitCode;
  const { promise } = runWith([step('failing', { run: async () => (process.exitCode = 1) })]);
  try {
    await assert.rejects(promise, { message: 'failing failed' });
  } finally {
    process.exitCode = exitCode;
  }
});

test('plan rechecks the review gate, blocked labels and project status of the PR on a thread event only the receiver gets', () => {
  const steps = ['Codeowner review gate', 'Label blocked PR', 'Remove a blocked PR from the merge queue', 'Sync project status'];
  for (const [event, action] of [['pull_request_review_thread', 'resolved'], ['pull_request_review_thread', 'unresolved'], ['pull_request_review_comment', 'created']]) assert.deepEqual(plan(planArgs(event, action)), steps, `${event} ${action}`);
});

test('run tracks a step failure on the job exit it is given, not on process.exitCode', async () => {
  let code;
  const exit = { get: () => code, set: (value) => (code = value) };
  const core = { startGroup: () => {}, endGroup: () => {}, error: () => {} };
  const steps = [{ name: 'fails', client: 'github', when: () => true, run: () => exit.set(1) }];
  const before = process.exitCode;
  await assert.rejects(run({ context: { eventName: 'push', payload: {} }, core, inputs: { githubToken: 't', automationToken: '' }, getOctokit: () => ({ hook: { wrap: () => {} } }), steps, apply: (c) => c, exit }), /fails failed/);
  assert.equal(process.exitCode, before);
});
