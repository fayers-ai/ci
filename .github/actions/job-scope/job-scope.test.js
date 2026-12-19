const test = require('node:test');
const assert = require('node:assert/strict');
const { runInJob, runnerTemp } = require('./job-scope.js');

test('runnerTemp is the job folder inside runInJob, kept apart across concurrent jobs, and RUNNER_TEMP outside', async () => {
  const saved = process.env.RUNNER_TEMP;
  process.env.RUNNER_TEMP = '/actions';
  try {
    const job = (folder, ms) => runInJob({ runnerTemp: folder }, async () => {
      await new Promise((resolve) => setTimeout(resolve, ms));
      return runnerTemp();
    });
    assert.deepEqual(await Promise.all([job('/a', 20), job('/b', 5)]), ['/a', '/b']);
    assert.equal(runnerTemp(), '/actions');
  } finally {
    if (saved === undefined) delete process.env.RUNNER_TEMP;
    else process.env.RUNNER_TEMP = saved;
  }
});
