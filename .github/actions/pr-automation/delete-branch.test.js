const test = require('node:test');
const assert = require('node:assert/strict');
const { deleteClosedBranch } = require('./delete-branch.js');

async function run({ ref = 'feat/x', merged = false, headRepo = 'o/r', bases = [], heads = [], deleteError } = {}) {
  const deleted = [];
  const client = {
    rest: {
      pulls: { list: async ({ base, head }) => ({ data: (base ? bases : heads).filter((pr) => pr.ref === (base ?? head)) }) },
      git: {
        deleteRef: async ({ ref }) => {
          if (deleteError) throw deleteError;
          deleted.push(ref);
        },
      },
    },
  };
  const context = { repo: { owner: 'o', repo: 'r' }, payload: { pull_request: { merged, head: { ref, repo: headRepo && { full_name: headRepo } }, base: { repo: { full_name: 'o/r', default_branch: 'main' } } } } };
  await deleteClosedBranch({ client, context, core: { info() {} } });
  return deleted;
}

test('deletes only the same-repo head branch of a PR closed unmerged that no open PR targets, outside the kept branches', async () => {
  assert.deepEqual(await run(), ['heads/feat/x']);
  for (const options of [{ merged: true }, { headRepo: 'fork/r' }, { headRepo: null }, { bases: [{ number: 8, ref: 'feat/x' }] }, { heads: [{ number: 9, ref: 'o:feat/x' }] }, { ref: 'main' }, { ref: 'release-please--branches--main' }, { ref: 'python-coverage-comment-action-data' }, { ref: 'benchmark-badge' }, { ref: 'pr-assets/7' }, { ref: 'gh-readonly-queue/main/pr-7' }]) {
    assert.deepEqual(await run(options), [], JSON.stringify(options));
  }
  assert.deepEqual(await run({ deleteError: Object.assign(new Error('gone'), { status: 422 }) }), []);
  await assert.rejects(run({ deleteError: Object.assign(new Error('denied'), { status: 403 }) }), /denied/);
});
