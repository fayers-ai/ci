const pipeline = require('../pipeline.js');
const { createReceiver } = require('./server.js');
const { readConfig, applyProcessEnv, withJobEnv, jobArgs, jobTokens, relayJob } = require('../job/shim.js');
const { createTokenSource } = require('../job/token.js');
const { createSwitch, readVariable } = require('../job/switch.js');
const { missedEvents, createMark } = require('./recover.js');

const log = (line) => console.log(line);

/** The retries of the `actions/github-script` step that runs `pr-automation`. */
const RETRY = { retries: 3, doNotRetry: [400, 401, 403, 404, 409, 422] };

const main = async () => {
  const config = readConfig(process.env);
  applyProcessEnv(config);
  const { getOctokit: octokit } = await import('@actions/github');
  const getOctokit = (token) => octokit(token, { retry: RETRY });
  const tokenSource = config.dryRun ? undefined : createTokenSource({ appId: config.appId, privateKey: config.privateKey });

  const runJob = async (job) => {
    const tokens = await jobTokens(tokenSource, job);
    const jobLog = (line) => log(`[${job.deliveryId}] ${line}`);
    await withJobEnv(async () => {
      const inputs = await relayJob(job, { github: getOctokit(tokens.githubToken), log: jobLog });
      if (inputs) await pipeline.run({ ...jobArgs({ ...job, inputs }, { tokens, config, getOctokit, log: jobLog }), steps: pipeline.withExtraSteps(job.extraSteps) });
    });
  };

  const isLive = config.dryRun ? async () => false : createSwitch({ read: readVariable(async (fullName) => getOctokit(await tokenSource.forRepo(fullName))) });
  const receiver = createReceiver({ config, runJob, isLive, log });
  const startedAt = Date.now();
  await new Promise((resolve) => receiver.server.listen(config.port, resolve));
  log(`listening on ${config.port}${config.dryRun ? ' (dry run)' : ''}, repos: ${config.repos.join(', ') || 'none'}`);
  const stop = async (signal) => {
    log(`${signal}: draining`);
    const timeout = new Promise((resolve) => setTimeout(resolve, config.shutdownMs, 'timeout').unref());
    const result = await Promise.race([receiver.shutdown().then(() => 'drained'), timeout]);
    log(`shutdown ${result}`);
    process.exit(result === 'drained' ? 0 : 1);
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  if (!config.dryRun) {
    const mark = createMark({ stateFile: config.stateFile, lookbackMs: config.recoverLookbackMs, startedAt });
    const since = mark.since();
    const { ok, replayed, held } = await receiver.recover(() => missedEvents(tokenSource.appGet, since));
    try {
      // A failed recovery keeps the old mark, so the next start reads the same deliveries again.
      if (ok) mark.save();
    } catch (error) {
      log(`could not save the recovery mark: ${error.message}`);
    }
    log(`recovered ${replayed} missed deliveries since ${new Date(since).toISOString()}, then ${held} held`);
  }
};

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
