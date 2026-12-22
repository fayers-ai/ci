const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const { createReceiver } = require('./server.js');

const SECRET = 'test-secret';
const sign = (body) => `sha256=${crypto.createHmac('sha256', SECRET).update(body).digest('hex')}`;
const payload = { action: 'opened', number: 7, pull_request: { number: 7 }, repository: { full_name: 'o/r' } };

const start = async (settings = {}, options = {}) => {
  const logs = [];
  const jobs = [];
  const config = { webhookSecret: SECRET, repos: [], coalesceMs: 0, dryRun: true, project: 'true', ...settings };
  const receiver = createReceiver({ config, runJob: async (job) => jobs.push(job), log: (line) => logs.push(line), ...options });
  await new Promise((resolve) => receiver.server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${receiver.server.address().port}`;
  return { receiver, url, logs, jobs };
};

const post = (url, body, headers = {}) =>
  fetch(`${url}/`, {
    method: 'POST',
    body,
    headers: { 'x-github-event': 'pull_request', 'x-github-delivery': 'd-1', 'x-hub-signature-256': sign(body), ...headers },
  });

test('a signed event for a repo not in AUTOMATION_REPOS is accepted and runs nothing', async () => {
  const { receiver, url, logs, jobs } = await start();
  const res = await post(url, JSON.stringify(payload));
  assert.equal(res.status, 202);
  assert.equal(await res.text(), 'not enabled');
  await receiver.shutdown();
  assert.deepEqual(jobs, []);
  assert.deepEqual(logs, []);
});

test('in dry run a signed event for an enabled repo logs its plan and runs no job', async () => {
  const { receiver, url, logs, jobs } = await start({ repos: ['o/r'] });
  const res = await post(url, JSON.stringify(payload));
  assert.equal(res.status, 202);
  assert.equal(await res.text(), 'queued');
  await receiver.shutdown();
  assert.deepEqual(jobs, []);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /^dry run d-1 o\/r#pr-7 pull_request\|opened\|\|\|\|\|: .*Label PR by area/);
});

test('an enabled event runs one job with its delivery, and a repeat before the run is coalesced', async () => {
  const { receiver, url, jobs } = await start({ repos: ['o/r'], dryRun: false, coalesceMs: 50 });
  assert.equal(await (await post(url, JSON.stringify(payload))).text(), 'queued');
  assert.equal(await (await post(url, JSON.stringify(payload), { 'x-github-delivery': 'd-2' })).text(), 'coalesced');
  await receiver.shutdown();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].deliveryId, 'd-2');
  assert.equal(jobs[0].eventName, 'pull_request');
  assert.equal(jobs[0].inputs.prNumber, '7');
});

test('the receiver rejects bad requests', async () => {
  const { receiver, url } = await start({ repos: ['o/r'] }, { maxBytes: 200 });
  const body = JSON.stringify(payload);
  assert.equal((await post(url, body, { 'x-hub-signature-256': sign('other') })).status, 401);
  assert.equal((await post(url, 'x'.repeat(201))).status, 413);
  assert.equal((await post(url, '{')).status, 400);
  assert.equal((await post(url, body, { 'x-github-delivery': '' })).status, 400);
  assert.equal(await (await post(url, '{}', { 'x-github-event': 'push' })).text(), 'ignored');
  assert.equal((await fetch(`${url}/`)).status, 405);
  assert.equal((await fetch(`${url}/other`, { method: 'POST' })).status, 404);
  const health = await fetch(`${url}/healthz`);
  assert.equal(health.status, 200);
  assert.equal(await health.text(), 'ok');
  await receiver.shutdown();
});

test('the receiver answers 503 while every body slot is in use, and an aborted body frees its slot', async () => {
  const { receiver, url } = await start({}, { maxReading: 1 });
  const arrived = new Promise((resolve) => receiver.server.once('request', resolve));
  const slow = http.request(`${url}/`, { method: 'POST', headers: { 'content-length': 100 } });
  slow.on('error', () => {});
  slow.write('{');
  const held = await arrived;
  const busy = await post(url, JSON.stringify(payload));
  assert.equal(busy.status, 503);
  const closed = new Promise((resolve) => held.once('close', resolve));
  slow.destroy();
  await closed;
  assert.equal((await post(url, JSON.stringify(payload))).status, 202);
  await receiver.shutdown();
});

test('shutdown marks the receiver draining and waits for queued jobs', async () => {
  let finish;
  let started;
  const running = new Promise((resolve) => (started = resolve));
  const { receiver, url, jobs } = await start(
    { repos: ['o/r'], dryRun: false },
    {
      runJob: (job) =>
        new Promise((resolve) => {
          finish = () => resolve(jobs.push(job));
          started();
        }),
    },
  );
  await post(url, JSON.stringify(payload));
  await running;
  const done = receiver.shutdown();
  assert.equal(receiver.draining(), true);
  finish();
  await done;
  assert.equal(jobs.length, 1);
});

test('unfinished names the running, coalesced and held deliveries until their jobs end', async () => {
  let finish;
  let begin;
  const finished = new Promise((resolve) => (finish = resolve));
  const begun = new Promise((resolve) => (begin = resolve));
  // Every job waits on one promise, so the test ends whether or not the second delivery arrives in time to coalesce.
  const runJob = () => {
    begin();
    return finished;
  };
  const { receiver, url } = await start({ repos: ['o/r'], dryRun: false, coalesceMs: 20 }, { runJob });
  await post(url, JSON.stringify(payload));
  await post(url, JSON.stringify(payload), { 'x-github-delivery': 'd-2' });
  await begun;
  let load;
  const recovering = receiver.recover(() => new Promise((resolve) => (load = resolve)));
  await post(url, '{"action":"other"}', { 'x-github-delivery': 'd-3' });
  assert.deepEqual([...receiver.unfinished().keys()], ['d-1', 'd-2', 'd-3']);
  load([]);
  await recovering;
  finish();
  await receiver.shutdown();
  assert.equal(receiver.unfinished().size, 0);
});

test('shutdown waits for the job of a request still sending its body', async () => {
  const jobs = [];
  const runJob = async (job) => {
    await new Promise((resolve) => setTimeout(resolve, 100));
    jobs.push(job);
  };
  const { receiver, url } = await start({ repos: ['o/r'], dryRun: false }, { runJob });
  const body = JSON.stringify(payload);
  const arrived = new Promise((resolve) => receiver.server.once('request', resolve));
  const req = http.request(`${url}/`, { method: 'POST', headers: { connection: 'close', 'content-length': Buffer.byteLength(body), 'x-github-event': 'pull_request', 'x-github-delivery': 'd-1', 'x-hub-signature-256': sign(body) } });
  const res = new Promise((resolve) => req.on('response', resolve));
  req.write(body.slice(0, 10));
  await arrived;
  const done = receiver.shutdown();
  req.end(body.slice(10));
  assert.equal((await res).statusCode, 202);
  await done;
  assert.equal(jobs.length, 1);
});

test('a failed job is logged and later jobs still run', async () => {
  const logs = [];
  let calls = 0;
  const { receiver, url } = await start(
    { repos: ['o/r'], dryRun: false },
    {
      log: (line) => logs.push(line),
      runJob: async () => {
        calls += 1;
        if (calls === 1) throw new Error('boom');
      },
    },
  );
  await post(url, JSON.stringify(payload));
  await post(url, JSON.stringify({ ...payload, action: 'edited' }), { 'x-github-delivery': 'd-2' });
  await receiver.shutdown();
  assert.equal(calls, 2);
  assert.deepEqual(logs, ['job d-1 o/r#pr-7 failed: boom']);
});

test('a repo that has not cut over logs its plan even with DRY_RUN off, and a cut-over repo runs its job', async () => {
  const live = new Set(['o/live']);
  const { receiver, url, logs, jobs } = await start({ repos: ['o/r', 'o/live'], dryRun: false }, { isLive: async (name) => live.has(name) });
  await post(url, JSON.stringify(payload));
  await post(url, JSON.stringify({ ...payload, repository: { full_name: 'o/live' } }), { 'x-github-delivery': 'd-2' });
  await receiver.shutdown();
  assert.equal(logs.length, 1);
  assert.match(logs[0], /^dry run d-1 o\/r#pr-7 /);
  assert.deepEqual(
    jobs.map((job) => job.deliveryId),
    ['d-2'],
  );
});

test('jobs of different PRs run side by side up to config.jobs, and one PR runs in order', async () => {
  const running = new Set();
  let peak = 0;
  const order = [];
  const runJob = async (job) => {
    running.add(job.deliveryId);
    peak = Math.max(peak, running.size);
    await new Promise((resolve) => setTimeout(resolve, 30));
    order.push(job.deliveryId);
    running.delete(job.deliveryId);
  };
  const { receiver, url } = await start({ repos: ['o/r'], dryRun: false, jobs: 2 }, { runJob });
  const pr = (number, delivery, action = 'opened') => post(url, JSON.stringify({ ...payload, action, number, pull_request: { number } }), { 'x-github-delivery': delivery });
  await Promise.all([pr(1, 'a'), pr(2, 'b'), pr(3, 'c')]);
  await pr(1, 'a2', 'edited');
  await receiver.shutdown();
  assert.equal(peak, 2);
  assert.ok(order.indexOf('a') < order.indexOf('a2'));
  assert.equal(order.length, 4);
});

test('a burst of mergeable events on one PR runs once, with the steps of every event in it', async () => {
  const { receiver, url, logs } = await start({ repos: ['o/r'], coalesceMs: 50 });
  await post(url, JSON.stringify({ ...payload, action: 'edited' }), { 'x-github-delivery': 'a' });
  await post(url, JSON.stringify({ ...payload, action: 'synchronize' }), { 'x-github-delivery': 'b' });
  await receiver.shutdown();
  assert.equal(logs.length, 1);
  assert.match(logs[0], /^dry run b o\/r#pr-7 pull_request\|live: .*Label breaking PR.*Label conflicting PR/);
});

test('recover holds live events while it loads the missed ones, then queues the missed ones first and a live repeat of one once', async () => {
  const { receiver, url, jobs } = await start({ repos: ['o/r'], dryRun: false });
  const event = (deliveryId, number) => ({ eventName: 'pull_request', deliveryId, payload: { ...payload, number, pull_request: { number } } });
  let release;
  const loaded = new Promise((resolve) => (release = resolve));
  const recovering = receiver.recover(() => loaded);
  assert.equal(await (await post(url, JSON.stringify({ ...payload, number: 9, pull_request: { number: 9 } }), { 'x-github-delivery': 'live' })).text(), 'held');
  assert.equal(await (await post(url, JSON.stringify(payload), { 'x-github-delivery': 'missed-b' })).text(), 'held');
  assert.deepEqual(jobs, []);
  release([event('missed-a', 8), event('missed-b', 7)]);
  assert.deepEqual(await recovering, { ok: true, replayed: 1, held: 2 });
  await receiver.shutdown();
  assert.deepEqual(jobs.map((job) => job.deliveryId), ['missed-a', 'live', 'missed-b']);
});

test('replay queues missed events beside live ones but not one that also arrived live, keeps their arrival time, and queues none once it drains', async () => {
  let finish;
  const finished = new Promise((resolve) => (finish = resolve));
  const { receiver, url } = await start({ repos: ['o/r'], dryRun: false }, { runJob: () => finished });
  let load;
  const replaying = receiver.replay(() => new Promise((resolve) => (load = resolve)));
  assert.equal(await (await post(url, JSON.stringify(payload))).text(), 'queued');
  load(['missed', 'd-1'].map((deliveryId) => ({ eventName: 'pull_request', deliveryId, payload, arrivedAt: 5 })));
  assert.deepEqual(await replaying, { ok: true, replayed: 1 });
  assert.equal(receiver.unfinished().get('missed'), 5);
  const stopped = receiver.shutdown();
  assert.deepEqual(await receiver.replay(async () => [{ eventName: 'pull_request', deliveryId: 'late', payload }]), { ok: false, replayed: 0 });
  finish();
  await stopped;
});

test('a failed recovery is logged and the held events still run', async () => {
  const { receiver, url, jobs, logs } = await start({ repos: ['o/r'], dryRun: false });
  let fail;
  const recovering = receiver.recover(() => new Promise((_, reject) => (fail = reject)));
  assert.equal(await (await post(url, JSON.stringify(payload))).text(), 'held');
  fail(new Error('GET /app/hook/deliveries 401: Bad credentials'));
  assert.deepEqual(await recovering, { ok: false, replayed: 0, held: 1 });
  await receiver.shutdown();
  assert.deepEqual(jobs.map((job) => job.deliveryId), ['d-1']);
  assert.deepEqual(logs, ['recovery failed: GET /app/hook/deliveries 401: Bad credentials']);
});
