const test = require('node:test');
const assert = require('node:assert/strict');
const { thank } = require('./thanks.js');
const { owner: OWNER } = require('../../review.json');

const human = (login) => ({ login, type: 'User' });
const merged = (user, number) => ({ user, merged_at: '2026-01-01T00:00:00Z', number });

function fakeCore() {
  const warnings = [];
  return { warnings, warning: (message) => warnings.push(message) };
}

function fakeGithub({ changelog = '', changelogError, releases = [{ id: 1, tag_name: 'v0.1.0', body: 'notes' }], pr = { number: 9, body: 'release body' }, commits = {} } = {}) {
  const calls = { compare: [], updatePull: [], updateRelease: [], commit: [], inFlight: 0, maxInFlight: 0 };
  const compareCommitsWithBasehead = () => {};
  return {
    calls,
    paginate: async (fn, params, map) => {
      assert.equal(fn, compareCommitsWithBasehead);
      calls.compare.push(params.basehead);
      return map({ data: { commits: Object.keys(commits).map((sha) => ({ sha })) } });
    },
    rest: {
      repos: {
        compareCommitsWithBasehead,
        listReleases: async () => ({ data: releases }),
        listPullRequestsAssociatedWithCommit: async ({ commit_sha }) => {
          calls.maxInFlight = Math.max(calls.maxInFlight, ++calls.inFlight);
          await new Promise(setImmediate);
          calls.inFlight--;
          return { data: commits[commit_sha] };
        },
        updateRelease: async (params) => calls.updateRelease.push(params),
        getContent: async () => {
          if (changelogError) {
            throw changelogError;
          }
          return { data: { sha: 'blob', content: Buffer.from(changelog).toString('base64') } };
        },
        createOrUpdateFileContents: async (params) => calls.commit.push(params),
      },
      pulls: {
        list: async (params) => {
          assert.equal(params.head, 'o:release-please--branches--main');
          return { data: pr ? [pr] : [] };
        },
        update: async (params) => calls.updatePull.push(params),
      },
    },
  };
}

function changelogLine(number, summary) {
  return `* **deps:** ${summary} ([#${number}](https://github.com/o/r/issues/${number})) ([650178f](https://github.com/o/r/commit/650178f))`;
}

test('credits each changelog line with its PR author, skipping bots and the review.json owner of an org repo', async () => {
  const body = [changelogLine(489, 'update x'), changelogLine(490, 'fix y'), changelogLine(491, 'tidy z')].join('\n');
  const github = fakeGithub({
    pr: { number: 9, body },
    commits: {
      a: [merged(human('alice'), 489)],
      b: [merged(human(OWNER.toUpperCase()), 490)],
      c: [merged({ login: 'renovate[bot]', type: 'Bot' }, 491)],
    },
  });
  await thank({ github, core: fakeCore(), owner: 'o', repo: 'r' });
  const [line489, line490, line491] = github.calls.updatePull[0].body.split('\n');
  assert.match(line489, / by \[alice\]\(https:\/\/github\.com\/alice\)$/);
  assert.doesNotMatch(line490, / by @/);
  assert.doesNotMatch(line491, / by @/);
});

test('rewrites release-please issues links to pull links for PR numbers it looked up', async () => {
  const body = changelogLine(489, 'update x');
  const github = fakeGithub({
    pr: { number: 9, body },
    commits: { a: [merged(human('alice'), 489)] },
  });
  await thank({ github, core: fakeCore(), owner: 'o', repo: 'r' });
  const updated = github.calls.updatePull[0].body;
  assert.match(updated, /\/pull\/489/);
  assert.doesNotMatch(updated, /\/issues\/489/);
});

test('removes the @-mention from an existing credit on a pull link', async () => {
  const body = changelogLine(489, 'update x').replace('/issues/', '/pull/') + ' by @alice';
  const github = fakeGithub({ pr: { number: 9, body }, commits: { a: [merged(human('alice'), 489)] } });
  await thank({ github, core: fakeCore(), owner: 'o', repo: 'r' });
  assert.match(github.calls.updatePull[0].body, / by \[alice\]\(https:\/\/github\.com\/alice\)$/);
});

test('stays idempotent: running the script again on its own output makes no further change', async () => {
  const body = changelogLine(489, 'update x');
  const first = fakeGithub({ pr: { number: 9, body }, commits: { a: [merged(human('alice'), 489)] } });
  await thank({ github: first, core: fakeCore(), owner: 'o', repo: 'r' });
  const onceCredited = first.calls.updatePull[0].body;

  const second = fakeGithub({ pr: { number: 9, body: onceCredited }, commits: { a: [merged(human('alice'), 489)] } });
  await thank({ github: second, core: fakeCore(), owner: 'o', repo: 'r' });

  assert.equal(second.calls.updatePull.length, 0);
});

test('groups the release PR body and release body by scope', async () => {
  const body = ['### Features', '', changelogLine(1, 'one'), ''].join('\n');
  const github = fakeGithub({ pr: { number: 9, body }, releases: [{ id: 1, tag_name: 'v2', body }, { id: 2, tag_name: 'v1', body: '' }] });
  await thank({ github, core: fakeCore(), owner: 'o', repo: 'r', releaseTag: 'v2' });
  assert.match(github.calls.updatePull[0].body, /#### deps\n\n\* one /);
  assert.match(github.calls.updateRelease[0].body, /#### deps\n\n\* one /);
});

test('looks up the credits 8 commits at a time and writes the PR body once', async () => {
  const numbers = Array.from({ length: 20 }, (_, i) => i + 1);
  const body = numbers.map((n) => changelogLine(n, `change ${n}`)).join('\n');
  const commits = Object.fromEntries(numbers.map((n) => [`c${n}`, [merged(human('alice'), n)]]));
  const github = fakeGithub({ pr: { number: 9, body }, commits });
  await thank({ github, core: fakeCore(), owner: 'o', repo: 'r' });
  assert.equal(github.calls.maxInFlight, 8);
  assert.equal(github.calls.updatePull.length, 1);
  assert.match(github.calls.updatePull[0].body, /change 20 .* by \[alice\]\(https:\/\/github\.com\/alice\)$/);
});

test('commits the grouped newest changelog version to the release branch, once', async () => {
  const changelog = '# Changelog\n\n## 2.0.0\n\n### Features\n\n* **a:** x\n\n## 1.0.0\n\n### Features\n\n* **b:** y\n';
  const github = fakeGithub({ changelog });
  await thank({ github, core: fakeCore(), owner: 'o', repo: 'r' });
  const [commit] = github.calls.commit;
  assert.equal(commit.branch, 'release-please--branches--main');
  assert.equal(commit.sha, 'blob');
  const content = Buffer.from(commit.content, 'base64').toString();
  assert.match(content, /## 2\.0\.0\n\n### Features\n\n#### a\n\n\* x\n\n## 1\.0\.0\n\n### Features\n\n\* \*\*b:\*\* y/);

  const again = fakeGithub({ changelog: content });
  await thank({ github: again, core: fakeCore(), owner: 'o', repo: 'r' });
  assert.equal(again.calls.commit.length, 0);
});

test('warns about the changelog step when CHANGELOG.md is missing, and still credits the PR body', async () => {
  const body = changelogLine(489, 'update x');
  const github = fakeGithub({
    changelogError: Object.assign(new Error('Not Found'), { status: 404 }),
    pr: { number: 9, body },
    commits: { a: [merged(human('alice'), 489)] },
  });
  const core = fakeCore();
  await thank({ github, core, owner: 'o', repo: 'r' });
  assert.deepEqual(core.warnings, ['Could not group the changelog: Not Found']);
  assert.equal(github.calls.updatePull.length, 1);
  assert.equal(github.calls.commit.length, 0);
});

test('makes no changelog commit when CHANGELOG.md has no version heading', async () => {
  const github = fakeGithub({ changelog: '# Changelog\n\nNothing yet.\n' });
  const core = fakeCore();
  await thank({ github, core, owner: 'o', repo: 'r' });
  assert.equal(github.calls.commit.length, 0);
  assert.deepEqual(core.warnings, []);
});

test('groups a real release-please PR body, keeping its header and footer', async () => {
  const body = [
    ':robot: I have created a release *beep* *boop*',
    '---',
    '',
    '## [1.2.0](https://github.com/o/r/compare/v1.1.0...v1.2.0) (2026-01-01)',
    '',
    '### Features',
    '',
    changelogLine(1, 'one'),
    '',
    '---',
    'This PR was generated with [Release Please](https://github.com/googleapis/release-please). See [documentation](https://github.com/googleapis/release-please#release-please).',
  ].join('\n');
  const github = fakeGithub({ pr: { number: 9, body } });
  await thank({ github, core: fakeCore(), owner: 'o', repo: 'r' });
  const updated = github.calls.updatePull[0].body;
  assert.match(updated, /^:robot: I have created a release \*beep\* \*boop\*\n---\n/);
  assert.match(updated, /#### deps\n\n\* one /);
  assert.match(updated, /\n---\nThis PR was generated with \[Release Please\]/);
});

test('on an X.Y.x branch, credits a release against the previous tag of the same line and the release PR of that branch', async () => {
  const releases = [
    { id: 1, tag_name: 'v1.3.0', body: '' },
    { id: 2, tag_name: 'v1.2.1', body: changelogLine(1, 'one') },
    { id: 3, tag_name: 'v1.3.0-rc', body: '' },
    { id: 4, tag_name: 'v1.2.0', body: '' },
  ];
  const github = fakeGithub({ releases, pr: { number: 9, body: changelogLine(1, 'one') }, commits: { a: [merged(human('alice'), 1)] } });
  github.rest.pulls.list = async (params) => {
    assert.equal(params.head, 'o:release-please--branches--1.2.x');
    return { data: [{ number: 9, body: changelogLine(1, 'one') }] };
  };
  await thank({ github, core: fakeCore(), owner: 'o', repo: 'r', releaseTag: 'v1.2.1', branch: '1.2.x' });
  assert.deepEqual(github.calls.compare, ['v1.2.0...v1.2.1', 'v1.2.1...1.2.x']);
});
