const test = require('node:test');
const assert = require('node:assert/strict');
const { createClients, createUsage } = require('./client.js');

/** An Octokit with only the request hooks: the auth strategy innermost, then each wrap around it. */
const fakeOctokit = (replies, sent) => (scope, { authStrategy }) => {
  const { hook } = authStrategy();
  const send = async ({ headers }) => {
    sent.push(headers.authorization);
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    return reply;
  };
  send.endpoint = { merge: (route) => ({ route, headers: {} }) };
  let request = (options) => hook(send, options);
  const octokit = {
    scope,
    request: (options) => request(options),
    hook: {
      wrap: (_, wrap) => {
        const inner = request;
        request = (options) => wrap(inner, options);
      },
    },
  };
  return octokit;
};

const headers = (resource, remaining) => ({ 'x-ratelimit-resource': resource, 'x-ratelimit-remaining': remaining });
const limited = (seconds) => Object.assign(new Error('API rate limit exceeded'), { status: 403, response: { headers: { ...headers('core', '0'), 'retry-after': String(seconds) } } });

test('a client waits out a rate limit past 30 minutes, logs it and tries again with a fresh token', async () => {
  const sent = [];
  const waits = [];
  const logs = [];
  let minted = 0;
  const getOctokit = createClients({
    create: fakeOctokit([limited(3500), { data: 'ok', headers: headers('core', '4999') }], sent),
    tokenSource: { forRepo: async (name) => `${name}-${++minted}` },
    log: (line) => logs.push(line),
    delay: async (ms) => waits.push(ms),
  });
  assert.equal((await getOctokit('repo:o/r').request('GET /x')).data, 'ok');
  assert.deepEqual(sent, ['bearer o/r-1', 'bearer o/r-2']);
  assert.deepEqual(waits, [3_500_000]);
  assert.match(logs.join(), /^rate limited: waiting until \d{4}-\S+Z$/);
});

test('createUsage counts the replies of each step by resource, failed ones too', async () => {
  const usage = createUsage();
  const client = createClients({
    create: fakeOctokit([{ headers: headers('core', '9') }, { headers: headers('core', '8') }, Object.assign(new Error('Not Found'), { status: 404, response: { headers: headers('core', '7') } }), { headers: headers('graphql', '50') }, { headers: {} }], []),
    tokenSource: { forRepo: async () => 't' },
    log: () => {},
    onReply: usage.onReply,
  })('repo:o/r');
  assert.equal(usage.summary(), undefined);
  await client.request('GET /relay');
  const [gate, label] = usage.track([
    {
      name: 'Gate',
      run: async (times) => {
        await client.request('GET /a');
        await assert.rejects(client.request('GET /b'), /Not Found/);
        return times;
      },
    },
    {
      name: 'Label',
      run: async () => {
        await client.request('POST /graphql');
        await client.request('GET /no-limit');
      },
    },
  ]);
  assert.equal(await gate.run(2), 2);
  await label.run();
  assert.equal(usage.summary(), 'api calls: {"calls":{"relay":{"core":1},"Gate":{"core":2},"Label":{"graphql":1}},"left":{"core":"7","graphql":"50"}}');
});
