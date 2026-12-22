const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { usesDependenciesToken } = require('../pipeline.js');
const { repoScope, ownerScope } = require('./token.js');
const prEvent = require('../../.github/actions/pr-event/pr-event.js');
const { runInJob } = require('../../.github/actions/job-scope/job-scope.js');

const number = (env, name, fallback) => {
  const value = env[name] ?? String(fallback);
  if (!/^\d+$/.test(value)) throw new Error(`${name} must be a whole number, not "${value}"`);
  return Number(value);
};

const positive = (env, name, fallback) => {
  const value = number(env, name, fallback);
  if (value < 1) throw new Error(`${name} must be at least 1, not "${env[name]}"`);
  return value;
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
    jobs: positive(env, 'JOBS', 4),
    stateFile: env.STATE_FILE ?? '',
    recoverLookbackMs: number(env, 'RECOVER_LOOKBACK_MS', 15 * 60_000),
    recoverIntervalMs: positive(env, 'RECOVER_INTERVAL_MS', 10 * 60_000),
  });
};

/** Sets the process-wide settings every job shares: the PR data cache and the review settings. */
const applyProcessEnv = ({ reviewTeam, reviewOwners }, env = process.env) => Object.assign(env, { PR_DATA_CACHE: '1', REVIEW_TEAM: reviewTeam, REVIEW_OWNERS: reviewOwners });

/** Runs one job in its own temp folder, which `runnerTemp` gives inside it, then removes the folder. Jobs may run side by side. */
const withJobEnv = async (fn) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-job-'));
  try {
    return await runInJob({ runnerTemp: folder }, fn);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
};

const getExecOutput = (command, args, { input } = {}) =>
  new Promise((resolve, reject) => {
    const child = execFile(command, args, { env: { PATH: process.env.PATH } }, (error, stdout, stderr) => (error ? reject(error) : resolve({ exitCode: 0, stdout, stderr })));
    child.stdin.end(input ?? '');
  });

/** A job's own exit code, which its `core.setFailed` sets in place of `process.exitCode`. */
const createExit = () => {
  let code;
  return { get: () => code, set: (value) => (code = value) };
};

const createCore = (log, exit = createExit()) => ({
  info: (message) => log(message),
  debug: () => {},
  warning: (message) => log(`warning: ${message}`),
  error: (message) => log(`error: ${message}`),
  startGroup: (name) => log(`> ${name}`),
  endGroup: () => {},
  setOutput: () => {},
  setFailed: (message) => {
    exit.set(1);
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

/** The token scopes of one delivery: the event repo, and its owner only for a dependency check that searches the other repos. `getOctokit` takes a scope as its token. */
const jobTokens = ({ payload, inputs }) => {
  const fullName = payload.repository.full_name;
  const token = repoScope(fullName);
  return { githubToken: token, automationToken: token, dependenciesToken: usesDependenciesToken(inputs) ? ownerScope(fullName) : '' };
};

/** The `actions/github-script` arguments that `pipeline.run` takes, for one webhook delivery. */
const jobArgs = ({ deliveryId, eventName, payload, inputs }, { tokens, config, getOctokit, log }) => {
  const [owner, repo] = payload.repository.full_name.split('/');
  const exit = createExit();
  return {
    exit,
    context: { eventName, payload, runId: deliveryId, ref: `refs/heads/${payload.repository.default_branch}`, repo: { owner, repo }, issue: { owner, repo, number: (payload.issue ?? payload.pull_request)?.number ?? (Number(inputs.prNumber) || undefined) } },
    core: createCore(log, exit),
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
  if (eventName !== 'workflow_run' || inputs.eventAction !== 'reconcile') return inputs;
  const outputs = {};
  const core = { ...createCore(log), setOutput: (name, value) => Object.assign(outputs, { [name]: value }) };
  const [owner, repo] = payload.repository.full_name.split('/');
  await prEvent.load({ github, context: { eventName, payload, repo: { owner, repo } }, core });
  if (outputs.name !== 'pull_request') return undefined;
  return { ...inputs, eventName: outputs.name, eventAction: outputs.action, prNumber: outputs.number };
};

module.exports = { readConfig, applyProcessEnv, withJobEnv, jobArgs, jobTokens, relayJob };
