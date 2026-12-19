const { AsyncLocalStorage } = require('node:async_hooks');

const scope = new AsyncLocalStorage();

/** Runs `fn` as one job of the fayers-ai-bot receiver, with its own temp folder, so jobs can run side by side. */
const runInJob = (store, fn) => scope.run(store, fn);

/** The current job's temp folder: the receiver's folder for the job inside `runInJob`, else RUNNER_TEMP as Actions sets it. */
const runnerTemp = () => scope.getStore()?.runnerTemp ?? process.env.RUNNER_TEMP;

module.exports = { runInJob, runnerTemp };
