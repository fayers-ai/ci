const pipeline = require('../pipeline.js');
const { createReceiver } = require('./server.js');
const { readConfig, applyProcessEnv, withJobEnv, jobArgs, jobTokens, relayJob } = require('../job/shim.js');
const { createTokenSource, repoScope } = require('../job/token.js');
const { createClients, createUsage } = require('../job/client.js');
const { createSwitch, readVariable } = require('../job/switch.js');
const { missedEvents, createMark } = require('./recover.js');

const log = (line) => console.log(line);

/** The retries of the `actions/github-script` step that runs `pr-automation`, but a 429 is left to the rate limit wait. */
const RETRY = { retries: 3, doNotRetry: [400, 401, 403, 404, 409, 422, 429] };

const main = async () => {
  const config = readConfig(process.env);
  applyProcessEnv(config);
  const { getOctokit: octokit } = await import('@actions/github');
  const { retry } = await import('@octokit/plugin-retry');
  const create = (token, options) => octokit(token, { ...options, retry: RETRY }, retry);
  const tokenSource = config.dryRun ? undefined : createTokenSource({ appId: config.appId, privateKey: config.privateKey });

  const runJob = async (job) => {
    const tokens = jobTokens(job);
    const jobLog = (line) => log(`[${job.deliveryId}] ${line}`);
    const usage = createUsage();
    const getOctokit = createClients({ create, tokenSource, log: jobLog, onReply: usage.onReply });
    try {
      await withJobEnv(async () => {
        const inputs = await relayJob(job, { github: getOctokit(tokens.githubToken), log: jobLog });
        if (inputs) await pipeline.run({ ...jobArgs({ ...job, inputs }, { tokens, config, getOctokit, log: jobLog }), steps: usage.track(pipeline.withExtraSteps(job.extraSteps)) });
      });
    } finally {
      const summary = usage.summary();
      if (summary) jobLog(summary);
    }
  };

  const switchClient = createClients({ create, tokenSource, log });
  const isLive = config.dryRun ? async () => false : createSwitch({ read: readVariable(async (fullName) => switchClient(repoScope(fullName))) });
  const receiver = createReceiver({ config, runJob, isLive, log });
  const mark = createMark({ stateFile: config.stateFile, lookbackMs: config.recoverLookbackMs, startedAt: Date.now() });
  const saveMark = (save) => {
    try {
      save();
    } catch (error) {
      log(`could not save the recovery mark: ${error.message}`);
    }
  };
  await new Promise((resolve) => receiver.server.listen(config.port, resolve));
  log(`listening on ${config.port}${config.dryRun ? ' (dry run)' : ''}, repos: ${config.repos.join(', ') || 'none'}`);
  const stop = async (signal) => {
    log(`${signal}: draining`);
    const timeout = new Promise((resolve) => setTimeout(resolve, config.shutdownMs, 'timeout').unref());
    const result = await Promise.race([receiver.shutdown().then(() => 'drained'), timeout]);
    log(`shutdown ${result}`);
    if (result === 'timeout' && !config.dryRun) saveMark(() => mark.saveUnfinished(receiver.unfinished()));
    process.exit(result === 'drained' ? 0 : 1);
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  if (!config.dryRun) {
    const { ok, replayed, held } = await receiver.recover(() => missedEvents(tokenSource.appGet, mark.since, mark.unfinished));
    // A failed recovery keeps the old mark, so the next start reads the same deliveries again.
    if (ok) saveMark(mark.save);
    log(`recovered ${replayed} missed deliveries since ${new Date(mark.since).toISOString()}, then ${held} held`);
  }
};

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
