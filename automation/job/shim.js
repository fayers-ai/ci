const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { usesDependenciesToken } = require('../pipeline.js');
const prEvent = require('../../.github/actions/pr-event/pr-event.js');

const JOB_ENV = ['RUNNER_TEMP', 'PR_DATA_CACHE', 'REVIEW_TEAM', 'REVIEW_OWNERS'];

const number = (env, name, fallback) => {
  const value = env[name] ?? String(fallback);
  if (!/^\d+$/.test(value)) throw new Error(`${name} must be a whole number, not "${value}"`);
  return Number(value);
};

const FLAGS = { '': false, 0: false, false: false, 1: true, true: true };

const flag = (env, name) => {
  const value = (env[name] ?? '').toLowerCase();
  if (!Object.hasOwn(FLAGS, value)) throw new Error(`${name} must be 1, true, 0, false or empty, not "${env[name]}"`);
  return FLAGS[value];
};

/** The receiver settings from the environment. The app settings are needed only when DRY_RUN is off. */
const readConfig = (env, readFile = fs.readFileSync) => {
  const dryRun = flag(env, 'DRY_RUN');
  const privateKey = env.APP_PRIVATE_KEY_FILE ? readFile(env.APP_PRIVATE_KEY_FILE, 'utf8') : (env.APP_PRIVATE_KEY ?? '');
  const required = { WEBHOOK_SECRET: env.WEBHOOK_SECRET, ...(dryRun ? {} : { APP_ID: env.APP_ID, APP_PRIVATE_KEY: privateKey }) };
  const missing = Object.keys(required).filter((name) => !required[name]);
  if (missing.length) throw new Error(`Missing settings: ${missing.join(', ')}`);
  return Object.freeze({
    webhookSecret: env.WEBHOOK_SECRET,
    appId: env.APP_ID ?? '',
    privateKey,
    port: number(env, 'PORT', 3000),
    repos: (env.AUTOMATION_REPOS ?? '')
      .split(',')
      .map((repo) => repo.trim().toLowerCase())
      .filter(Boolean),
    coalesceMs: number(env, 'COALESCE_MS', 5000),
    project: env.PROJECT ?? 'true',
    reviewTeam: env.REVIEW_TEAM ?? '',
    reviewOwners: env.REVIEW_OWNERS ?? '',
    dryRun,
    shutdownMs: number(env, 'SHUTDOWN_MS', 25000),
  });
};

/** Runs one job with its own RUNNER_TEMP folder and the review settings, then puts back the environment and exit code it found. */
const withJobEnv = async ({ reviewTeam, reviewOwners }, fn) => {
  const saved = Object.fromEntries(JOB_ENV.map((name) => [name, process.env[name]]));
  const exitCode = process.exitCode;
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-job-'));
  Object.assign(process.env, { RUNNER_TEMP: folder, PR_DATA_CACHE: '1', REVIEW_TEAM: reviewTeam, REVIEW_OWNERS: reviewOwners });
  try {
    return await fn();
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    process.exitCode = exitCode;
    fs.rmSync(folder, { recursive: true, force: true });
  }
};

const getExecOutput = (command, args, { input } = {}) =>
  new Promise((resolve, reject) => {
    const child = execFile(command, args, { env: { PATH: process.env.PATH } }, (error, stdout, stderr) => (error ? reject(error) : resolve({ exitCode: 0, stdout, stderr })));
    child.stdin.end(input ?? '');
  });

const createCore = (log) => ({
  info: (message) => log(message),
  debug: () => {},
  warning: (message) => log(`warning: ${message}`),
  error: (message) => log(`error: ${message}`),
  startGroup: (name) => log(`> ${name}`),
  endGroup: () => {},
  setOutput: () => {},
  setFailed: (message) => {
    process.exitCode = 1;
    log(`error: ${message}`);
  },
  summary: {
    addRaw(text) {
      log(text);
      return this;
    },
    write: async () => {},
  },
});

/** The tokens of one delivery: the event repo's token, and the owner's token only for a dependency check that searches the other repos. */
const jobTokens = async (tokens, { payload, inputs }) => {
  const fullName = payload.repository.full_name;
  const token = await tokens.forRepo(fullName);
  return { githubToken: token, automationToken: token, dependenciesToken: usesDependenciesToken(inputs) ? await tokens.forOwner(fullName) : '' };
};

/** The `actions/github-script` arguments that `pipeline.run` takes, for one webhook delivery. */
const jobArgs = ({ deliveryId, eventName, payload, inputs }, { tokens, config, getOctokit, log }) => {
  const [owner, repo] = payload.repository.full_name.split('/');
  return {
    context: { eventName, payload, runId: deliveryId, ref: `refs/heads/${payload.repository.default_branch}`, repo: { owner, repo }, issue: { owner, repo, number: (payload.issue ?? payload.pull_request)?.number ?? (Number(inputs.prNumber) || undefined) } },
    core: createCore(log),
    exec: { getExecOutput },
    getOctokit,
    inputs: { ...inputs, ...tokens, project: config.project, closedPrs: '' },
  };
};

/**
 * The inputs of one delivery after the pr-event relay. A CI run becomes its PR's reconcile event, fetched live, and gives
 * undefined when the run's head has no open PR, as the pr-event action skips it. Other events keep their inputs. The relay
 * saves the event to RUNNER_TEMP for `apply`, so it runs inside `withJobEnv`.
 */
const relayJob = async ({ eventName, payload, inputs }, { github, log }) => {
  if (eventName !== 'workflow_run') return inputs;
  const outputs = {};
  const core = { ...createCore(log), setOutput: (name, value) => Object.assign(outputs, { [name]: value }) };
  const [owner, repo] = payload.repository.full_name.split('/');
  await prEvent.load({ github, context: { eventName, payload, repo: { owner, repo } }, core });
  if (outputs.name !== 'pull_request') return undefined;
  return { ...inputs, eventName: outputs.name, eventAction: outputs.action, prNumber: outputs.number };
};

module.exports = { readConfig, withJobEnv, jobArgs, jobTokens, relayJob };
