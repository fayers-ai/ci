const HOST = 'https://eu.posthog.com';
const PROJECT_URL = `${HOST}/api/projects/314035`;
const URL = `${PROJECT_URL}/endpoints/issue-sightings/run`;
const LIMIT = 10000;
const DEFAULT_WAIT_SECONDS = 5;
const MAX_WAIT_SECONDS = 60;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function retryDelay(response) {
  const seconds = Number(response.headers.get('retry-after'));
  return Math.min(Number.isFinite(seconds) && seconds > 0 ? seconds : DEFAULT_WAIT_SECONDS, MAX_WAIT_SECONDS) * 1000;
}

// Trades the OIDC token of the GitHub Actions job for a PostHog token. The trusted workload on the PostHog project sets its scopes.
async function accessToken(env, { fetch: request = fetch } = {}) {
  const { ACTIONS_ID_TOKEN_REQUEST_URL: url, ACTIONS_ID_TOKEN_REQUEST_TOKEN: bearer } = env;
  if (!url || !bearer) throw new Error('The job has no OIDC token, it needs the id-token: write permission');
  const issued = await request(`${url}${url.includes('?') ? '&' : '?'}audience=${encodeURIComponent(HOST)}`, { headers: { Authorization: `Bearer ${bearer}` } });
  if (!issued.ok) throw new Error(`GitHub answered ${issued.status} to the OIDC token request`);
  const body = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
    subject_token_type: 'urn:ietf:params:oauth:token-type:id_token',
    subject_token: (await issued.json()).value,
    resource: PROJECT_URL,
  });
  const exchange = await request(`${HOST}/oauth/token/`, { method: 'POST', body });
  const answer = await exchange.json();
  if (!exchange.ok) throw new Error(`PostHog refused the token exchange: ${answer.error_code ?? answer.error ?? exchange.status}`);
  return answer.access_token;
}

// Reads the issue-sightings endpoint with a PostHog token, and retries once after a 429.
async function fetchSightings(key, { fetch: request = fetch, wait = sleep } = {}) {
  const init = { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ limit: LIMIT }) };
  let response = await request(URL, init);
  if (response.status === 429) {
    await wait(retryDelay(response));
    response = await request(URL, init);
  }
  if (!response.ok) throw new Error(`PostHog endpoint answered ${response.status}`);
  const { results, columns, hasMore } = await response.json();
  if (hasMore || results.length >= LIMIT) throw new Error(`PostHog endpoint reached its limit of ${LIMIT} rows`);
  return results.map((row) => Object.fromEntries(columns.map((name, i) => [name, row[i]])));
}

module.exports = { LIMIT, URL, accessToken, fetchSightings };
