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

test('jobs with one key and coalesce token run once, as the newest job, after the delay', async () => {
  const timers = [];
  const queue = createQueue({ delayMs: 50, setTimer: (fn) => timers.push(fn), clearTimer: () => {} });
  const ran = [];
  const first = queue.add('k', async () => ran.push('first'), { coalesce: 't' });
  const second = queue.add('k', async () => ran.push('second') && 'second', { coalesce: 't' });
  const other = queue.add('k', async () => ran.push('other'), { coalesce: 'u' });
  assert.equal(queue.isPending('k', 't'), true);
  assert.deepEqual(ran, []);
  for (const fire of timers.slice(1)) fire();
  assert.equal(await first, 'second');
  assert.equal(await second, 'second');
  await other;
  assert.deepEqual(ran, ['second', 'other']);
  assert.equal(queue.isPending('k', 't'), false);
});

test('drain runs the waiting jobs at once and resolves when every job is done', async () => {
  const queue = createQueue({ delayMs: 60_000 });
  const ran = [];
  queue.add('a', async () => ran.push('a'), { coalesce: 't' });
  queue.add('b', async () => ran.push('b'));
  await queue.drain();
  assert.deepEqual(ran.sort(), ['a', 'b']);
  assert.equal(queue.size(), 0);
});
