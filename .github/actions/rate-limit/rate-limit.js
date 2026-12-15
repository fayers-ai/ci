const MAX_WAIT_MS = 1800000;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const isRateLimited = (error) => !error.rateLimitSpent && (error.status === 429 || (error.status === 403 && /rate limit/i.test(error.message)));

function rateLimitWaitMs(error) {
  const headers = error.response?.headers ?? {};
  const after = Number(headers['retry-after']);
  const reset = Number(headers['x-ratelimit-reset']) - Date.now() / 1000 + 1;
  return (after > 0 ? after : reset > 0 ? reset : 60) * 1000;
}

function spent(error, ms) {
  if (ms !== Infinity) error.rateLimitSpent = true;
  return error;
}

/** Retries a call that hits a rate limit after the wait it names, and fails once the waits would pass the cap. An outer retry rethrows the error this one gave up on. */
function rateLimitRetry(delay = wait, maxWaitMs = MAX_WAIT_MS) {
  let waited = 0;
  return async (read) => {
    for (;;) {
      try {
        return await read();
      } catch (error) {
        const ms = isRateLimited(error) ? rateLimitWaitMs(error) : Infinity;
        if (waited + ms > maxWaitMs) throw spent(error, ms);
        waited += ms;
        await delay(ms);
      }
    }
  };
}

/** Makes every request of an Octokit client retry a rate limit, with one cap for the client. */
function retryRateLimits(octokit, { delay, maxWaitMs } = {}) {
  const retry = rateLimitRetry(delay, maxWaitMs);
  octokit.hook.wrap('request', (request, options) => retry(() => request(options)));
  return octokit;
}

module.exports = { rateLimitRetry, retryRateLimits };
