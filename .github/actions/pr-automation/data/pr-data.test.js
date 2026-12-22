const { test } = require('node:test');
const assert = require('node:assert/strict');
const { tempDir } = require('../../../scripts/temp-dir.js');
const { load, listFiles, listReviews, isSet, markSet } = require('./pr-data.js');
const { syncUnblocked } = require('../../blocked/blocked.js');

const named = (name) => Object.defineProperty(() => {}, 'name', { value: name });
const repo = { owner: 'o', repo: 'r' };

function client(calls) {
  return {
    paginate: async (fn) => { calls.push(fn.name); return [{ filename: 'a' }]; },
    rest: {
      pulls: { listFiles: named('files'), listReviews: named('reviews'), get: async () => { calls.push('get'); return { data: { head: { sha: 's' }, labels: [] } }; } },
      repos: {
        getCombinedStatusForRef: async () => { calls.push('combined'); return { data: { statuses: [] } }; },
        createCommitStatus: async () => { calls.push('create'); },
      },
    },
  };
}

test('lists files and reviews once per client and in later steps of the run', async () => {
  const dir = tempDir('pr-data-');
  process.env.RUNNER_TEMP = dir;
  process.env.PR_DATA_CACHE = '1';
  try {
    const calls = [];
    const first = client(calls);
    await listFiles(first, repo, 1, 'x');
    await listFiles(first, repo, 1, 'x');
    await listReviews(first, repo, 1);
    await listFiles(client(calls), repo, 1, 'x');
    await listReviews(client(calls), repo, 1);
    assert.equal(calls.length, 2);
    await listFiles(client(calls), repo, 1, 'y');
    assert.equal(calls.length, 3);
  } finally {
    delete process.env.RUNNER_TEMP;
    delete process.env.PR_DATA_CACHE;
  }
});

test('load reads an undefined result again', async () => {
  const results = [undefined, 'found', 'later'];
  const github = {};
  const read = () => load(github, 'key', async () => results.shift());
  assert.deepEqual([await read(), await read(), await read()], [undefined, 'found', 'found']);
});

test('syncUnblocked writes an unchanged status once per run', async () => {
  const dir = tempDir('pr-data-');
  process.env.RUNNER_TEMP = dir;
  process.env.PR_DATA_CACHE = '1';
  try {
    const calls = [];
    await syncUnblocked({ github: client(calls), repo, number: 1 });
    await syncUnblocked({ github: client(calls), repo, number: 1 });
    assert.equal(calls.filter((call) => call === 'create').length, 1);
    assert.equal(calls.filter((call) => call === 'combined').length, 1);
  } finally {
    delete process.env.RUNNER_TEMP;
    delete process.env.PR_DATA_CACHE;
  }
});

test('isSet is false without RUNNER_TEMP', () => {
  markSet('k', { a: 1 });
  assert.equal(isSet('k', { a: 1 }), false);
});
