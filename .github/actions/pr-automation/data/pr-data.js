const fs = require('node:fs');
const path = require('node:path');
const { runnerTemp } = require('../../job-scope/job-scope.js');

const memo = new WeakMap();

const cacheFile = (key) => (process.env.PR_DATA_CACHE && runnerTemp() ? path.join(runnerTemp(), `pr-data-${key.replace(/[^\w.-]/g, '_')}.json`) : undefined);

function readCached(key) {
  const file = cacheFile(key);
  try {
    return file ? JSON.parse(fs.readFileSync(file, 'utf8')) : undefined;
  } catch {
    return undefined;
  }
}

function writeCached(key, value) {
  const file = cacheFile(key);
  try {
    if (file) fs.writeFileSync(file, JSON.stringify(value));
  } catch {
    // A failed write only costs a later read.
  }
}

/** Lists once per run: in memory per client, and in a file in RUNNER_TEMP when PR_DATA_CACHE is set, so later steps of the job reuse it. An undefined result is not kept. */
function load(github, key, list) {
  if (!memo.has(github)) memo.set(github, new Map());
  const loaded = memo.get(github);
  if (!loaded.has(key)) {
    loaded.set(key, (async () => {
      const cached = readCached(key);
      if (cached) return cached;
      const items = await list();
      if (items === undefined) loaded.delete(key);
      writeCached(key, items);
      return items;
    })());
    loaded.get(key).catch(() => loaded.delete(key));
  }
  return loaded.get(key);
}

const listFiles = (github, repo, number, sha = '') => load(github, `${repo.owner}/${repo.repo}#${number}-files-${sha}`, () => github.paginate(github.rest.pulls.listFiles, { ...repo, pull_number: number, per_page: 100 }));

const listReviews = (github, repo, number) => load(github, `${repo.owner}/${repo.repo}#${number}-reviews`, () => github.paginate(github.rest.pulls.listReviews, { ...repo, pull_number: number, per_page: 100 }));

/** The commit statuses of a commit, newest first. Those of a PR's `head` are read anew each time, as one can arrive during the run. */
function listStatuses(github, repo, sha, head) {
  const list = () => github.paginate(github.rest.repos.listCommitStatusesForRef, { ...repo, ref: sha, per_page: 100 });
  return sha === head ? list() : load(github, `${repo.owner}/${repo.repo}-statuses-${sha}`, list);
}

/** Whether this run already set the same value under key. */
const isSet = (key, value) => readCached(key) === JSON.stringify(value);

const markSet = (key, value) => writeCached(key, JSON.stringify(value));

module.exports = { load, listStatuses, listFiles, listReviews, isSet, markSet };
