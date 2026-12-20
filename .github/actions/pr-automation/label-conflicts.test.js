const test = require('node:test');
const assert = require('node:assert/strict');
const { labelConflicts, clearStateLabels } = require('./label-conflicts.js');

async function run({ mergeable, labels = [], reviewDecision = null, reviews = [], actor = 'github-actions[bot]', open = [], rules = [], runs = [], commitStatuses = [], statuses = [], reads = [], payload = { pull_request: { number: 7, head: { sha: 'abc' }, base: { ref: 'main' } } }, eventName, syncStatus }) {
  const changes = [];
  const states = [].concat(mergeable);
  const record = (kind) => async (args) => changes.push([kind, args.issue_number, args.labels ?? args.name]);
  const labelEvent = (login, name = 'blocked') => ({ event: 'labeled', label: { name }, actor: { login } });
  const github = {
    graphql: async () => ({ repository: { pullRequest: { reviewDecision, latestOpinionatedReviews: { nodes: reviews }, mergeable: states.shift() ?? 'UNKNOWN', labels: { nodes: labels.map((name) => ({ name })) } } } }),
    paginate: async (method) => {
      reads.push(method);
      return ({ pulls: open, rules, checks: runs })[method] ?? [...labels.flatMap((name) => [labelEvent('someone', name), labelEvent(actor, name)]), labelEvent('someone', 'other')];
    },
    rest: { pulls: { list: 'pulls', get: async ({ pull_number }) => ({ data: { head: { sha: `head${pull_number}` }, labels: labels.map((name) => ({ name })) } }) }, repos: { getCombinedStatusForRef: async () => ({ data: { statuses: commitStatuses } }), getBranchRules: 'rules', createCommitStatus: async ({ sha, context: name, state }) => statuses.push([name, sha, state]) }, checks: { listForRef: 'checks' }, issues: { createLabel: record('createLabel'), addLabels: record('addLabels'), removeLabel: () => assert.fail('removal must use the token client') } },
  };
  const removeClient = { graphql: async () => ({ repository: { pullRequest: { id: 'PR', isInMergeQueue: false } } }), rest: { issues: { removeLabel: record('removeLabel') } } };
  const context = { repo: { owner: 'o', repo: 'r' }, ref: 'refs/heads/main', eventName, payload };
  await labelConflicts({ github, removeClient, context, core: { warning() {} }, syncStatus, delay: async () => {} });
  return syncStatus === false ? statuses : changes;
}

const conflicts = [['createLabel', undefined, 'blocked:conflicts'], ['addLabels', 7, ['blocked:conflicts']]];

test('conflicts label follows merge conflicts and the legacy blocked label clears, retrying unknown mergeability', async () => {
  const cases = [
    [{ mergeable: 'CONFLICTING' }, conflicts],
    [{ mergeable: 'CONFLICTING', labels: ['blocked:conflicts'] }, []],
    [{ mergeable: 'CONFLICTING', labels: ['blocked'] }, conflicts],
    [{ mergeable: 'MERGEABLE' }, []],
    [{ mergeable: 'MERGEABLE', labels: ['blocked'] }, [['removeLabel', 7, 'blocked']]],
    [{ mergeable: 'MERGEABLE', labels: ['blocked'], actor: 'alex' }, []],
    [{ mergeable: 'MERGEABLE', labels: ['blocked:conflicts'] }, [['removeLabel', 7, 'blocked:conflicts']]],
    [{ mergeable: 'MERGEABLE', labels: ['blocked:conflicts'], actor: 'someone' }, []],
    [{ mergeable: 'UNKNOWN', labels: ['blocked:conflicts'] }, []],
    [{ mergeable: 'MERGEABLE', labels: ['blocked'], reviewDecision: 'CHANGES_REQUESTED' }, []],
    [{ mergeable: 'MERGEABLE', labels: ['blocked'], reviews: [{ state: 'CHANGES_REQUESTED', authorCanPushToRepository: true }] }, []],
    [{ mergeable: 'MERGEABLE', labels: ['blocked', 'blocked:dependencies'] }, []],
    [{ mergeable: 'UNKNOWN', labels: ['blocked'] }, []],
    [{ mergeable: ['UNKNOWN', 'UNKNOWN', 'MERGEABLE'], labels: ['blocked'] }, [['removeLabel', 7, 'blocked']]],
  ];
  for (const [options, expected] of cases) {
    assert.deepEqual(await run(options), expected, JSON.stringify(options));
  }
});

test('every checked PR gets its unblocked status from its live labels', async () => {
  const statuses = [];
  await run({ mergeable: ['MERGEABLE', 'MERGEABLE'], labels: ['blocked:checks'], statuses, open: [{ number: 3, head: { sha: 'a' }, base: { ref: 'main' } }, { number: 4, head: { sha: 'b' }, base: { ref: 'main' } }], payload: {} });
  assert.deepEqual(statuses, [['unblocked', 'head3', 'pending'], ['unblocked', 'head4', 'pending']]);
});

test('a push checks every open PR on the pushed branch', async () => {
  const changes = await run({ mergeable: ['CONFLICTING', 'CONFLICTING'], open: [{ number: 3, head: { sha: 'a' }, base: { ref: 'main' } }, { number: 4, head: { sha: 'b' }, base: { ref: 'main' } }], payload: {} });
  assert.deepEqual(changes.filter(([kind]) => kind === 'addLabels').map(([, number]) => number), [3, 4]);
});

const required = [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'test' }] } }];
const added = [['createLabel', undefined, 'blocked:checks'], ['addLabels', 7, ['blocked:checks']]];

test('checks label follows failing required checks on the head commit', async () => {
  const cases = [
    [{ runs: [{ name: 'test', conclusion: 'failure' }] }, added],
    [{ runs: [{ name: 'size-report', conclusion: 'failure' }] }, []],
    [{ runs: [{ name: 'test', conclusion: 'cancelled' }] }, []],
    [{ runs: [{ name: 'test', conclusion: 'failure' }], labels: ['blocked:checks'] }, []],
    [{ runs: [{ name: 'test', conclusion: 'failure' }], labels: ['blocked'] }, added],
    [{ runs: [{ name: 'test', conclusion: 'success' }], labels: ['blocked'] }, [['removeLabel', 7, 'blocked']]],
    [{ runs: [{ name: 'test', conclusion: 'success' }], labels: ['blocked:checks'] }, [['removeLabel', 7, 'blocked:checks']]],
  ];
  for (const [options, expected] of cases) {
    assert.deepEqual(await run({ mergeable: 'MERGEABLE', rules: required, ...options }), expected, JSON.stringify(options));
  }
});

test('checks label follows failing required commit statuses, except unblocked', async () => {
  const rules = [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'pr-template-check' }, { context: 'unblocked' }] } }];
  const cases = [
    [{ commitStatuses: [{ context: 'pr-template-check', state: 'failure' }] }, added],
    [{ commitStatuses: [{ context: 'pr-template-check', state: 'error' }] }, added],
    [{ commitStatuses: [{ context: 'pr-template-check', state: 'pending' }] }, []],
    [{ commitStatuses: [{ context: 'unblocked', state: 'failure' }] }, []],
    [{ commitStatuses: [{ context: 'pr-template-check', state: 'success' }], labels: ['blocked:checks'] }, [['removeLabel', 7, 'blocked:checks']]],
  ];
  for (const [options, expected] of cases) {
    assert.deepEqual(await run({ mergeable: 'MERGEABLE', rules, ...options }), expected, JSON.stringify(options));
  }
});

test('only the newest run of each required check counts', async () => {
  const old = { name: 'test', started_at: '2026-01-01T00:00:00Z' };
  const recent = { name: 'test', started_at: '2026-01-02T00:00:00Z' };
  const cases = [
    [{ runs: [{ ...recent, conclusion: 'success' }, { ...old, conclusion: 'failure' }], labels: ['blocked'] }, [['removeLabel', 7, 'blocked']]],
    [{ runs: [{ ...old, conclusion: 'success' }, { ...recent, conclusion: 'failure' }] }, added],
  ];
  for (const [options, expected] of cases) {
    assert.deepEqual(await run({ mergeable: 'MERGEABLE', rules: required, ...options }), expected, JSON.stringify(options));
  }
});

test('a finished CI run checks only the PR with that head commit', async () => {
  const open = [3, 7].map((number) => ({ number, head: { sha: `sha${number}` }, base: { ref: 'main' } }));
  const options = { mergeable: 'MERGEABLE', rules: required, runs: [{ name: 'test', conclusion: 'failure' }], open, payload: { workflow_run: { head_sha: 'sha7' } } };
  assert.deepEqual(await run(options), added);
});

test('a failed check run checks only the PR with that head commit', async () => {
  const open = [3, 7].map((number) => ({ number, head: { sha: `sha${number}` }, base: { ref: 'main' } }));
  const options = { mergeable: 'MERGEABLE', rules: required, runs: [{ name: 'test', conclusion: 'failure' }], open, payload: { check_run: { head_sha: 'sha7' } } };
  assert.deepEqual(await run(options), added);
});

test('a scheduled run rechecks only the open PRs labelled with merge conflicts', async () => {
  const open = [{ number: 3, head: { sha: 'a' }, base: { ref: 'main' }, labels: [{ name: 'blocked:conflicts' }] }, { number: 4, head: { sha: 'b' }, base: { ref: 'main' }, labels: [] }];
  const changes = await run({ mergeable: ['MERGEABLE', 'MERGEABLE'], labels: ['blocked:conflicts'], open, payload: {}, eventName: 'schedule' });
  assert.deepEqual(changes, [['removeLabel', 3, 'blocked:conflicts']]);
});

test('a scheduled run reads the branch rules once and skips a PR whose mergeable state stays unknown', async () => {
  const open = [3, 4, 5].map((number) => ({ number, head: { sha: `sha${number}` }, base: { ref: 'main' }, labels: [{ name: 'blocked:conflicts' }] }));
  const reads = [];
  const changes = await run({ mergeable: ['MERGEABLE', 'UNKNOWN', 'UNKNOWN', 'UNKNOWN', 'UNKNOWN', 'UNKNOWN', 'MERGEABLE'], labels: ['blocked:conflicts'], rules: required, open, reads, payload: {}, eventName: 'schedule' });
  assert.deepEqual(changes, [['removeLabel', 3, 'blocked:conflicts'], ['removeLabel', 5, 'blocked:conflicts']]);
  assert.equal(reads.filter((method) => method === 'rules').length, 1);
});

test('a PR has its label events read once per run', async () => {
  const reads = [];
  await run({ mergeable: 'MERGEABLE', labels: ['blocked:conflicts', 'blocked'], reads });
  assert.equal(reads.filter((method) => method === undefined).length, 1);
});

test('a closed PR loses every state and pending label it has and keeps approved:agent', async () => {
  const changes = [];
  const github = { rest: { issues: { removeLabel: () => assert.fail('removal must use the token client') } } };
  const removeClient = { rest: { issues: { removeLabel: async (args) => changes.push([args.issue_number, args.name]) } } };
  const names = ['blocked:checks', 'blocked:conflicts', 'blocked:changes-requested', 'pending:approval', 'pending:merge-queue', 'pending:other', 'approved:agent', 'area:ci', 'breaking', 'review:human', 'blocked'];
  const context = { repo: { owner: 'o', repo: 'r' }, payload: { pull_request: { number: 7, labels: names.map((name) => ({ name })) } } };
  await clearStateLabels({ github, removeClient, context, core: { warning() {} } });
  assert.deepEqual(changes, names.slice(0, 6).map((name) => [7, name]));
});

test('labelConflicts leaves the unblocked status to the caller with syncStatus off', async () => {
  assert.deepEqual(await run({ mergeable: 'MERGEABLE', labels: ['blocked'], actor: 'alex', syncStatus: false }), []);
});
