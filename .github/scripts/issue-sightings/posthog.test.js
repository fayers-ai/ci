const test = require('node:test');
const assert = require('node:assert');
const { LIMIT, URL, accessToken, fetchSightings } = require('./posthog.js');

const COLUMNS = ['hash', 'installs', 'first_seen', 'seen', 'package', 'component', 'flags', 'title'];
const ROW = ['0123456789abcdef', 2, '2026-12-01T00:00:00Z', ['2026-12-02T00:00:00Z', '2026-12-03T00:00:00Z'], 'llm-prompts', 'update', '["crash","slow"]', 'It broke'];

const respond = (body, status = 200, headers = {}) => ({ ok: status < 300, status, headers: new Headers(headers), json: async () => body });

test('fetchSightings calls the endpoint with the key and returns each row by column name', async () => {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    return respond({ results: [ROW], columns: COLUMNS, hasMore: false });
  };
  const rows = await fetchSightings('secret', { fetch });
  assert.equal(calls[0].url, URL);
  assert.equal(calls[0].init.headers.Authorization, 'Bearer secret');
  assert.deepEqual(JSON.parse(calls[0].init.body), { limit: LIMIT });
  assert.deepEqual(rows, [Object.fromEntries(COLUMNS.map((name, i) => [name, ROW[i]]))]);
});

test('fetchSightings retries once after a 429 and then fails', async () => {
  const waits = [];
  const wait = async (ms) => waits.push(ms);
  const answers = [respond({}, 429, { 'retry-after': '2' }), respond({ results: [], columns: COLUMNS })];
  assert.deepEqual(await fetchSightings('k', { fetch: async () => answers.shift(), wait }), []);
  assert.deepEqual(waits, [2000]);
  const limited = async () => respond({}, 429);
  await assert.rejects(fetchSightings('k', { fetch: limited, wait }), /429/);
});

test('fetchSightings fails when the row limit is reached, since rows may be missing', async () => {
  const results = Array.from({ length: LIMIT }, () => ROW);
  const fetch = async () => respond({ results, columns: COLUMNS, hasMore: false });
  await assert.rejects(fetchSightings('k', { fetch }), /limit/);
});

test('accessToken trades the job OIDC token for a PostHog token, and says why PostHog refused it', async () => {
  const env = { ACTIONS_ID_TOKEN_REQUEST_URL: 'https://gh.test/token?api=1', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'bearer' };
  const calls = [];
  const fetch = (exchange) => async (url, init) => {
    calls.push({ url, init });
    return url.startsWith('https://gh.test') ? respond({ value: 'oidc' }) : exchange;
  };
  assert.equal(await accessToken(env, { fetch: fetch(respond({ access_token: 'ph' })) }), 'ph');
  assert.equal(calls[0].url, 'https://gh.test/token?api=1&audience=https%3A%2F%2Feu.posthog.com');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer bearer');
  const form = Object.fromEntries(calls[1].init.body);
  assert.deepEqual([calls[1].url, form.subject_token, form.resource], ['https://eu.posthog.com/oauth/token/', 'oidc', 'https://eu.posthog.com/api/projects/314035']);
  await assert.rejects(accessToken(env, { fetch: fetch(respond({ error_code: 'workload_no_matching_policy' }, 400)) }), /workload_no_matching_policy/);
  await assert.rejects(accessToken({}), /id-token: write/);
});
