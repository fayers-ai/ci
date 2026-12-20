const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { readConfig, applyProcessEnv, withJobEnv, jobArgs, jobTokens } = require('./shim.js');
const { labelConflicts } = require('../../.github/actions/pr-automation/label-conflicts.js');

test('readConfig reads the settings with their defaults and fails on a missing required one', () => {
  const files = { '/run/key.pem': 'file-key' };
  const config = readConfig({ WEBHOOK_SECRET: 's', APP_ID: '1', APP_PRIVATE_KEY: 'env-key', APP_PRIVATE_KEY_FILE: '/run/key.pem', AUTOMATION_REPOS: ' O/A, o/b ,' }, (file) => files[file]);
  assert.deepEqual(config, {
    webhookSecret: 's',
    appId: '1',
    privateKey: 'file-key',
    port: 3000,
    repos: ['o/a', 'o/b'],
    coalesceMs: 5000,
    project: 'true',
    reviewTeam: '',
    reviewOwners: '',
    dryRun: false,
    shutdownMs: 25000,
    jobs: 4,
    stateFile: '',
    recoverLookbackMs: 900000,
  });
  assert.equal(Object.isFrozen(config), true);
  assert.deepEqual(readConfig({ WEBHOOK_SECRET: 's', DRY_RUN: 'True' }).repos, []);
  assert.equal(readConfig({ WEBHOOK_SECRET: 's', APP_ID: '1', APP_PRIVATE_KEY: 'k', DRY_RUN: 'FALSE' }).dryRun, false);
  assert.throws(() => readConfig({ WEBHOOK_SECRET: 's', DRY_RUN: 'yes' }), /DRY_RUN/);
  assert.throws(() => readConfig({ WEBHOOK_SECRET: 's' }), /APP_ID, APP_PRIVATE_KEY/);
  assert.throws(() => readConfig({ APP_ID: '1', APP_PRIVATE_KEY: 'k' }), /WEBHOOK_SECRET/);
  assert.throws(() => readConfig({ WEBHOOK_SECRET: 's', DRY_RUN: '1', PORT: 'x' }), /PORT/);
  assert.throws(() => readConfig({ WEBHOOK_SECRET: 's', DRY_RUN: '1', JOBS: '0' }), /JOBS must be at least 1/);
  assert.equal(readConfig({ WEBHOOK_SECRET: 's', DRY_RUN: '1', JOBS: '2' }).jobs, 2);
  assert.equal(readConfig({ WEBHOOK_SECRET: 's', DRY_RUN: '1', STATE_FILE: '/data/mark' }).stateFile, '/data/mark');
  assert.throws(() => readConfig({ WEBHOOK_SECRET: 's', DRY_RUN: '1', RECOVER_LOOKBACK_MS: '15m' }), /RECOVER_LOOKBACK_MS/);
});

test('withJobEnv gives each job its own temp folder, even when jobs overlap, and removes it after', async () => {
  const { runnerTemp } = require('../../.github/actions/job-scope/job-scope.js');
  const before = { ...process.env };
  const job = (fail, ms) =>
    withJobEnv(async () => {
      const folder = runnerTemp();
      fs.writeFileSync(`${folder}/pr-event.json`, '{}');
      await new Promise((resolve) => setTimeout(resolve, ms));
      assert.equal(runnerTemp(), folder);
      if (fail) throw new Error('boom');
      return folder;
    });
  const [first, second] = await Promise.allSettled([job(false, 20), job(true, 5)]);
  assert.equal(second.reason.message, 'boom');
  assert.equal(fs.existsSync(first.value), false);
  assert.deepEqual({ ...process.env }, before);
});

test('applyProcessEnv sets the settings every job shares', () => {
  const env = {};
  applyProcessEnv({ reviewTeam: 'team', reviewOwners: '' }, env);
  assert.deepEqual(env, { PR_DATA_CACHE: '1', REVIEW_TEAM: 'team', REVIEW_OWNERS: '' });
});

test('jobArgs builds the github-script arguments of one delivery', async () => {
  const payload = { action: 'opened', repository: { full_name: 'o/r', default_branch: 'main' }, pull_request: { number: 7 } };
  const args = jobArgs({ deliveryId: 'd-1', eventName: 'pull_request', payload, inputs: { eventName: 'pull_request', eventAction: 'opened', prNumber: '7' } }, { tokens: { githubToken: 'tok', automationToken: 'tok', dependenciesToken: '' }, config: { project: 'true' }, getOctokit: () => ({}), log: () => {} });
  assert.deepEqual({ ...args.context }, { eventName: 'pull_request', payload, runId: 'd-1', ref: 'refs/heads/main', repo: { owner: 'o', repo: 'r' }, issue: { owner: 'o', repo: 'r', number: 7 } });
  assert.equal(typeof args.exit.get, 'function');
  assert.deepEqual(args.inputs, { eventName: 'pull_request', eventAction: 'opened', prNumber: '7', githubToken: 'tok', automationToken: 'tok', dependenciesToken: '', project: 'true', closedPrs: '' });
  const exitCode = process.exitCode;
  args.core.setFailed('bad');
  assert.equal(args.exit.get(), 1);
  assert.equal(process.exitCode, exitCode);
  const script = 'process.stdin.pipe(process.stdout)';
  assert.deepEqual(await args.exec.getExecOutput(process.execPath, ['-e', script], { input: 'a: 1', silent: true }), { exitCode: 0, stdout: 'a: 1', stderr: '' });
  await assert.rejects(args.exec.getExecOutput(process.execPath, ['-e', 'process.exit(3)']));
  process.env.WEBHOOK_SECRET = 'secret';
  try {
    const { stdout } = await args.exec.getExecOutput(process.execPath, ['-e', 'process.stdout.write(Object.keys(process.env).join())']);
    assert.equal(stdout, 'PATH');
  } finally {
    delete process.env.WEBHOOK_SECRET;
  }
});

test('jobTokens gives a token of the event repo, and the owner token only to a dependency check that searches the other repos', async () => {
  const tokens = { forRepo: async (name) => `repo ${name}`, forOwner: async (name) => `owner ${name}` };
  const job = (eventAction) => ({ payload: { repository: { full_name: 'o/r' } }, inputs: { eventName: 'pull_request', eventAction } });
  assert.deepEqual(await jobTokens(tokens, job('opened')), { githubToken: 'repo o/r', automationToken: 'repo o/r', dependenciesToken: '' });
  assert.equal((await jobTokens(tokens, job('closed'))).dependenciesToken, 'owner o/r');
});

test('a check_run delivery lists the open PRs of the default branch to label conflicts', async () => {
  const payload = { action: 'completed', repository: { full_name: 'o/r', default_branch: 'trunk' }, check_run: { head_sha: 'abc', conclusion: 'failure', pull_requests: [] } };
  const { context } = jobArgs({ deliveryId: 'd-1', eventName: 'check_run', payload, inputs: {} }, { tokens: {}, config: { project: 'true' }, getOctokit: () => ({}), log: () => {} });
  const calls = [];
  const github = { rest: { pulls: { list: 'list' } }, paginate: async (_, params) => calls.push(params) && [] };
  await labelConflicts({ github, context, core: { info: () => {} }, syncStatus: false });
  assert.deepEqual(calls, [{ owner: 'o', repo: 'r', state: 'open', base: 'trunk', per_page: 100 }]);
});

test('relayJob turns a CI run into the live reconcile event of its PR and skips a run with no open PR', async () => {
  const { relayJob } = require('./shim.js');
  const repository = { full_name: 'o/r' };
  const run = { id: 1, name: 'CI', path: '.github/workflows/ci.yml', event: 'pull_request', head_sha: 'abc', created_at: 't', pull_requests: [] };
  const pr = { number: 9, state: 'open', draft: false, title: 't', body: 'b', head: { sha: 'abc', repo: { full_name: 'o/r' } } };
  const github = (prs) => ({
    rest: {
      repos: {
        listPullRequestsAssociatedWithCommit: async () => ({ data: prs }),
        listCommitStatusesForRef: async () => ({ data: [] }),
        createCommitStatus: async () => ({}),
      },
      pulls: { get: async () => ({ data: pr }) },
    },
  });
  const job = { eventName: 'workflow_run', payload: { action: 'completed', workflow_run: { ...run, head_repository: repository }, repository }, inputs: { eventName: 'pull_request', eventAction: 'reconcile', prNumber: '' } };
  await withJobEnv(async () => {
    assert.deepEqual(await relayJob(job, { github: github([pr]), log: () => {} }), { eventName: 'pull_request', eventAction: 'reconcile', prNumber: '9' });
    const saved = JSON.parse(fs.readFileSync(`${require('../../.github/actions/job-scope/job-scope.js').runnerTemp()}/pr-event.json`, 'utf8'));
    assert.equal(saved.payload.action, 'reconcile');
    assert.equal(saved.payload.pull_request.number, 9);
  });
  await withJobEnv(async () => {
    assert.equal(await relayJob(job, { github: github([]), log: () => {} }), undefined);
  });
  const other = { eventName: 'issues', payload: {}, inputs: { prNumber: '' } };
  assert.equal(await relayJob(other, { github: github([]), log: () => {} }), other.inputs);
});

test('relayJob passes a Copilot review run through without a relay', async () => {
  const { relayJob } = require('./shim.js');
  const job = { eventName: 'workflow_run', payload: { workflow_run: { name: 'Running Copilot Code Review' } }, inputs: { eventName: 'workflow_run', eventAction: 'completed', prNumber: '5' } };
  assert.equal(await relayJob(job, { github: {}, log: () => {} }), job.inputs);
});
