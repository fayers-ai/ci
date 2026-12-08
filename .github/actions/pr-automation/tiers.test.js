const test = require('node:test');
const assert = require('node:assert/strict');
const { TIERS, tierResult } = require('./tiers.js');

const approved = (result) => async () => result;

test('a PR with no review label waits for one', async () => {
  assert.deepEqual(await tierResult(['bug'], approved(true)), { state: 'pending', description: 'Needs a review:* label', tier: undefined });
});

test('review:agent passes without looking up an approval', async () => {
  const asked = [];
  const result = await tierResult(['review:agent'], async () => asked.push('approval'));
  assert.deepEqual([result.state, asked], ['success', []]);
});

test('a human tier passes on an approval and waits without one', async () => {
  for (const name of ['review:human', 'review:maintainers']) {
    assert.equal((await tierResult([name], approved(true))).state, 'success', name);
    assert.equal((await tierResult([name], approved(false))).state, 'pending', name);
  }
});

test('the wait asks for the owner comment only where the owner own approval counts', async () => {
  assert.equal((await tierResult(['review:human'], approved(false), true)).description, 'Needs the owner to comment "approved", a Copilot approval or another collaborator approval');
  assert.equal((await tierResult(['review:human'], approved(false))).description, 'Needs an approval from a collaborator other than the author');
  assert.equal((await tierResult(['review:maintainers'], approved(false), true)).description, 'Needs an approval from a collaborator other than the author');
});

test('the strictest tier label wins', async () => {
  assert.equal((await tierResult(['review:agent', 'review:maintainers'], approved(false))).tier, TIERS['review:maintainers']);
  assert.deepEqual(Object.keys(TIERS), ['review:agent', 'review:human', 'review:maintainers']);
});

test('the old review:other-human label counts as review:maintainers', async () => {
  assert.equal((await tierResult(['review:human', 'review:other-human'], approved(false))).tier, TIERS['review:maintainers']);
  assert.equal(TIERS['review:other-human'], TIERS['review:maintainers']);
});

test('with a review team, review:maintainers asks for a team member approval', async () => {
  process.env.REVIEW_TEAM = 'maintainers';
  try {
    assert.equal((await tierResult(['review:maintainers'], approved(false))).description, 'Needs an approval from a maintainers member other than the author');
  } finally {
    delete process.env.REVIEW_TEAM;
  }
});
