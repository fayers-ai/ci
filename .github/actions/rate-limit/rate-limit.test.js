const test = require('node:test');
const assert = require('node:assert/strict');
const { retryRateLimits } = require('./rate-limit.js');

const limited = (headers) => Object.assign(new Error('API rate limit exceeded for installation'), { status: 403, response: { headers } });
const resetIn = (seconds) => ({ 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + seconds) });

function fakeOctokit(failures, graphqlFailures = []) {
  const octokit = { hook: { wrap: (name, wrap) => Object.assign(octokit, { name, wrap }) } };
  const request = async () => {
    const failure = failures.shift();
    if (failure) throw failure;
    return { data: 'ok' };
  };
  octokit.request = (options) => octokit.wrap(request, options);
  // Like @octokit/graphql: the request resolves, then the response's errors are thrown outside the request hook.
  octokit.graphql = Object.assign(
    async () => {
      const { data } = await octokit.request({});
      const failure = graphqlFailures.shift();
      if (failure) throw failure;
      return data;
    },
    { paginate: 'kept' },
  );
  return octokit;
}

test('a client waits out each rate-limited request until the cap, and fails other errors at once', async () => {
  const waits = [];
  const delay = async (ms) => waits.push(ms);
  const github = retryRateLimits(fakeOctokit([limited({ 'retry-after': '7' }), limited(resetIn(100)), null, limited(resetIn(100)), new Error('Resource not accessible')]), { delay, maxWaitMs: 200000 });
  assert.deepEqual(await github.request({}), { data: 'ok' });
  assert.equal(waits[0], 7000);
  assert.ok(waits[1] > 95000 && waits[1] <= 101000, String(waits[1]));
  await assert.rejects(github.request({}), /rate limit/);
  await assert.rejects(github.request({}), /not accessible/);
  assert.equal(waits.length, 2);
});

const graphqlLimited = (headers) => Object.assign(new Error('Request failed due to following response errors:\n - API rate limit already exceeded for installation ID 1.'), { name: 'GraphqlResponseError', headers, errors: [{ type: 'RATE_LIMIT', code: 'graphql_rate_limit' }] });

test('a GraphQL call waits out a RATE_LIMIT error until the reset, and keeps its helpers', async () => {
  const waits = [];
  const delay = async (ms) => waits.push(ms);
  const failures = [graphqlLimited(resetIn(100)), null, graphqlLimited(resetIn(300)), Object.assign(new Error('Field missing'), { errors: [{ type: 'INVALID' }] })];
  const github = retryRateLimits(fakeOctokit([], failures), { delay, maxWaitMs: 200000 });
  assert.equal(await github.graphql('query {}'), 'ok');
  assert.ok(waits[0] > 95000 && waits[0] <= 101000, String(waits[0]));
  await assert.rejects(github.graphql('query {}'), /rate limit already exceeded/);
  await assert.rejects(github.graphql('query {}'), /Field missing/);
  assert.equal(waits.length, 1);
  assert.equal(github.graphql.paginate, 'kept');
});
