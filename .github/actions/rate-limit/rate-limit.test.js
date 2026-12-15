const test = require('node:test');
const assert = require('node:assert/strict');
const { retryRateLimits } = require('./rate-limit.js');

const limited = (headers) => Object.assign(new Error('API rate limit exceeded for installation'), { status: 403, response: { headers } });
const resetIn = (seconds) => ({ 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + seconds) });

function fakeOctokit(failures) {
  const octokit = { hook: { wrap: (name, wrap) => Object.assign(octokit, { name, wrap }) } };
  const request = async () => {
    const failure = failures.shift();
    if (failure) throw failure;
    return { data: 'ok' };
  };
  octokit.request = (options) => octokit.wrap(request, options);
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
