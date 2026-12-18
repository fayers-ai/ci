const test = require('node:test');
const assert = require('node:assert/strict');
const { createQueue } = require('./queue.js');

const gate = () => {
  let open;
  const promise = new Promise((resolve) => {
    open = resolve;
  });
  return { promise, open };
};

test('jobs with one key run one at a time in order', async () => {
  const queue = createQueue();
  const order = [];
  const first = gate();
  const a = queue.add('k', async () => {
    order.push('a start');
    await first.promise;
    order.push('a end');
  });
  const b = queue.add('k', async () => order.push('b'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(order, ['a start']);
  first.open();
  await Promise.all([a, b]);
  assert.deepEqual(order, ['a start', 'a end', 'b']);
});

test('jobs with different keys run together', async () => {
  const queue = createQueue();
  const hold = gate();
  const started = [];
  const a = queue.add('x', async () => {
    started.push('x');
    await hold.promise;
  });
  const b = queue.add('y', async () => started.push('y'));
  await b;
  assert.deepEqual(started, ['x', 'y']);
  hold.open();
  await a;
});

test('a failed job does not stop the next one and its error is returned', async () => {
  const queue = createQueue();
  const a = queue.add('k', async () => {
    throw new Error('boom');
  });
  const b = queue.add('k', async () => 'ok');
  await assert.rejects(a, /boom/);
  assert.equal(await b, 'ok');
});

test('an idle key is forgotten', async () => {
  const queue = createQueue();
  await queue.add('k', async () => {});
  assert.equal(queue.size(), 0);
});
