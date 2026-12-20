const test = require('node:test');
const assert = require('node:assert/strict');
const { syncQueueLabel, PENDING_MERGE_QUEUE_LABEL } = require('./queue-label.js');

function run(action, labels = [], state = 'open', liveState = state) {
  const calls = [];
  const github = {
    rest: {
      pulls: { get: async () => ({ data: { state: liveState } }) },
      issues: {
        createLabel: async ({ name }) => calls.push(['create', name]),
        addLabels: async ({ issue_number: number, labels: added }) => calls.push(['add', number, ...added]),
        removeLabel: async ({ issue_number: number, name }) => calls.push(['remove', number, name]),
      },
    },
  };
  const context = { repo: { owner: 'o', repo: 'r' }, payload: { action, pull_request: { number: 7, state, labels: labels.map((name) => ({ name })) } } };
  return syncQueueLabel({ github, context, core: { warning() {} } }).then(() => calls);
}

test('the label is pending:merge-queue', () => {
  assert.equal(PENDING_MERGE_QUEUE_LABEL.name, 'pending:merge-queue');
});

test('a dequeued PR gets the label', async () => {
  assert.deepEqual(await run('dequeued'), [['create', 'pending:merge-queue'], ['add', 7, 'pending:merge-queue']]);
});

test('a dequeued PR that has the label gets no second one', async () => {
  assert.deepEqual(await run('dequeued', ['pending:merge-queue']), []);
});

test('an enqueued PR loses the label', async () => {
  assert.deepEqual(await run('enqueued', ['pending:merge-queue']), [['remove', 7, 'pending:merge-queue']]);
});

test('an enqueued PR without the label changes nothing', async () => {
  assert.deepEqual(await run('enqueued'), []);
});

test('a dequeued PR that the merge closed gets no label', async () => {
  assert.deepEqual(await run('dequeued', [], 'closed'), []);
});

test('a dequeued PR whose payload says open but live state is closed gets no label', async () => {
  assert.deepEqual(await run('dequeued', [], 'open', 'closed'), []);
});
