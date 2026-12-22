const { retryRateLimits } = require('../../.github/actions/rate-limit/rate-limit.js');
const { tokenOfScope } = require('./token.js');

/** GitHub resets a spent limit within the hour, so a job waits for it in place of failing. */
const MAX_WAIT_MS = 2 * 3_600_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** An Octokit auth strategy that asks for the token before each try, as one can expire while a request waits for the rate limit. */
const freshToken = (tokenOf, onReply) => () => ({
  hook: async (request, route, parameters) => {
    const endpoint = request.endpoint.merge(route, parameters);
    endpoint.headers.authorization = `bearer ${await tokenOf()}`;
    try {
      const response = await request(endpoint);
      onReply(response.headers);
      return response;
    } catch (error) {
      if (error.response) onReply(error.response.headers);
      throw error;
    }
  },
});

/**
 * Gives `getOctokit(scope)`, whose clients take a fresh token of the scope for each try, wait out a rate limit and log the
 * wait. `create` makes an Octokit from a token and options. `onReply` gets the headers of each reply.
 */
const createClients = ({ create, tokenSource, log, onReply = () => {}, delay = sleep }) => (scope) =>
  retryRateLimits(create(scope, { authStrategy: freshToken(() => tokenOfScope(tokenSource, scope), onReply) }), {
    maxWaitMs: MAX_WAIT_MS,
    delay: (ms) => {
      log(`rate limited: waiting until ${new Date(Date.now() + ms).toISOString()}`);
      return delay(ms);
    },
  });

/** Counts the API calls of one job by step and rate limit resource. Calls before the first step count as `relay`. */
const createUsage = () => {
  let step = 'relay';
  const calls = new Map();
  const left = {};
  return {
    onReply(headers) {
      const resource = headers['x-ratelimit-resource'];
      if (!resource) return;
      const counts = calls.get(step) ?? {};
      calls.set(step, { ...counts, [resource]: (counts[resource] ?? 0) + 1 });
      left[resource] = headers['x-ratelimit-remaining'];
    },
    /** The steps, each noting its name when it runs. */
    track: (steps) =>
      steps.map((each) => ({
        ...each,
        run: (args) => {
          step = each.name;
          return each.run(args);
        },
      })),
    /** One line of JSON, or undefined for a job that called nothing. */
    summary: () => (calls.size ? `api calls: ${JSON.stringify({ calls: Object.fromEntries(calls), left })}` : undefined),
  };
};

module.exports = { createClients, createUsage };
