const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createTokenSource, repoScope, ownerScope, tokenOfScope } = require('./token.js');

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const HOUR = 3_600_000;

const reply = (status, body) => ({ ok: status < 300, status, json: async () => body });

const fakeGitHub = (mintReplies = []) => {
  const calls = [];
  let minted = 0;
  const fetch = async (url, { method, headers, body }) => {
    calls.push({ url, method, authorization: headers.authorization, body });
    if (url.endsWith('/installation')) return reply(200, { id: 9 });
    const next = mintReplies.shift();
    if (next instanceof Error) throw next;
    if (next) return next;
    minted += 1;
    return reply(201, { token: `t${minted}`, expires_at: new Date(HOUR * minted).toISOString() });
  };
  return { calls, fetch };
};

const source = (github, clock) => createTokenSource({ appId: '42', privateKey, fetch: github.fetch, now: () => clock.now, delay: async () => {} });

test('forRepo mints a token for one repo with a signed app JWT, shares it and reuses it until five minutes before it expires', async () => {
  const github = fakeGitHub();
  const clock = { now: 0 };
  const tokens = source(github, clock);
  assert.deepEqual(await Promise.all([tokens.forRepo('O/a'), tokens.forRepo('o/A')]), ['t1', 't1']);
  clock.now = HOUR - 300_001;
  assert.equal(await tokens.forRepo('o/a'), 't1');
  clock.now = HOUR - 300_000;
  assert.equal(await tokens.forRepo('o/a'), 't2');
  assert.deepEqual(
    github.calls.map(({ method, url, body }) => `${method} ${url} ${body ?? ''}`),
    ['GET https://api.github.com/repos/O/a/installation ', 'POST https://api.github.com/app/installations/9/access_tokens {"repositories":["a"]}', 'POST https://api.github.com/app/installations/9/access_tokens {"repositories":["a"]}'],
  );
  const [header, claims, signature] = github.calls[0].authorization.replace('Bearer ', '').split('.');
  assert.equal(crypto.verify('sha256', Buffer.from(`${header}.${claims}`), publicKey, Buffer.from(signature, 'base64url')), true);
  assert.deepEqual(JSON.parse(Buffer.from(claims, 'base64url')), { iat: -60, exp: 540, iss: '42' });
});

test('forOwner mints one token for every repo of the owner, apart from the repo tokens', async () => {
  const github = fakeGitHub();
  const tokens = source(github, { now: 0 });
  assert.equal(await tokens.forRepo('o/a'), 't1');
  assert.equal(await tokens.forRepo('o/b'), 't2');
  assert.deepEqual([await tokens.forOwner('O/a'), await tokens.forOwner('o/b')], ['t3', 't3']);
  assert.deepEqual([await tokenOfScope(tokens, repoScope('o/b')), await tokenOfScope(tokens, ownerScope('o/b'))], ['t2', 't3']);
  assert.deepEqual(
    github.calls.map(({ body }) => body),
    [undefined, '{"repositories":["a"]}', '{"repositories":["b"]}', undefined],
  );
});

test('forRepo retries a server or network error twice, fails at once on a client error, and keeps no failed mint', async () => {
  const github = fakeGitHub([reply(502, {}), new Error('reset'), reply(401, { message: 'Bad credentials' }), reply(503, {}), reply(503, {}), reply(503, {})]);
  const tokens = source(github, { now: 0 });
  await assert.rejects(tokens.forRepo('o/a'), /access_tokens 401: Bad credentials/);
  await assert.rejects(tokens.forRepo('o/a'), /access_tokens 503/);
  assert.equal(await tokens.forRepo('o/a'), 't1');
});

test('appGet keeps an id past 2^53 exact, leaves one inside a string alone, and gives the next page path', async () => {
  const text = '[{"id":3860698010482638999,"guid":"g","body":"{\\"id\\": 3860698010482638999}","repository_id":42}]';
  const headers = { get: (name) => (name === 'link' ? '<https://api.github.com/app/hook/deliveries?per_page=100&cursor=abc>; rel="next"' : null) };
  const fetch = async () => ({ ok: true, status: 200, text: async () => text, headers });
  const tokens = createTokenSource({ appId: '42', privateKey, fetch, delay: async () => {} });
  const { data, next } = await tokens.appGet('/app/hook/deliveries?per_page=100');
  assert.equal(data[0].id, '3860698010482638999');
  assert.equal(data[0].body, '{"id": 3860698010482638999}');
  assert.equal(data[0].repository_id, 42);
  assert.equal(next, '/app/hook/deliveries?per_page=100&cursor=abc');
});
