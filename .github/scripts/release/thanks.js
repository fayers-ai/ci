const { groupByScope, groupNewestVersion } = require('./scopes.js');
const { RELEASE_BRANCH } = require('../constants.js');
const { ownerLogin } = require('../../actions/pr-automation/tiers.js');
const MARKER = '<!-- thanks -->';
const PR_LINK = /\(\[#(\d+)\]\(([^)]+?)\/(?:issues|pull)\/\1\)\)/;
const CHANGELOG = 'CHANGELOG.md';
const CREDIT = / by (?:@[\w-]+|\[[\w-]+\]\(https:\/\/github\.com\/[\w-]+\))$/;
const LOOKUP_BATCH = 8;

function isBot(user) {
  return user.type === 'Bot' || user.login.endsWith('[bot]');
}

async function prCredits(github, { owner, repo, base, head }) {
  const commits = await github.paginate(
    github.rest.repos.compareCommitsWithBasehead,
    { owner, repo, basehead: `${base}...${head}`, per_page: 100 },
    (response) => response.data.commits,
  );
  const credits = new Map();
  const pulls = [];
  for (let i = 0; i < commits.length; i += LOOKUP_BATCH) {
    const batch = commits.slice(i, i + LOOKUP_BATCH);
    const responses = await Promise.all(batch.map(({ sha }) => github.rest.repos.listPullRequestsAssociatedWithCommit({ owner, repo, commit_sha: sha })));
    pulls.push(...responses.map(({ data }) => data));
  }
  for (const commitPulls of pulls) {
    for (const { number, user, merged_at } of commitPulls) {
      if (!merged_at) {
        continue;
      }
      credits.set(number, isBot(user) || user.login.toLowerCase() === ownerLogin({ owner }) ? null : user.login);
    }
  }
  return credits;
}

function annotate(body, credits) {
  const rest = (body ?? '').split(MARKER)[0].trimEnd();
  return groupByScope(rest)
    .split('\n')
    .map((line) => {
      const match = line.match(PR_LINK);
      if (!match || !credits.has(Number(match[1]))) {
        return line;
      }
      const [full, number, base] = match;
      const login = credits.get(Number(number));
      const linked = line.replace(full, `([#${number}](${base}/pull/${number}))`);
      const stripped = linked.replace(CREDIT, '');
      return login ? `${stripped} by [${login}](https://github.com/${login})` : stripped;
    })
    .join('\n');
}

async function groupChangelog(github, { owner, repo }) {
  const params = { owner, repo, path: CHANGELOG, ref: RELEASE_BRANCH };
  const { data } = await github.rest.repos.getContent(params);
  const current = Buffer.from(data.content, 'base64').toString('utf8');
  const content = groupNewestVersion(current);
  if (content !== current) {
    await github.rest.repos.createOrUpdateFileContents({
      owner,
      repo,
      path: CHANGELOG,
      branch: RELEASE_BRANCH,
      sha: data.sha,
      message: 'chore: group changelog by scope',
      content: Buffer.from(content).toString('base64'),
    });
  }
}

async function thank({ github, core, owner, repo, releaseTag }) {
  const { data } = await github.rest.repos.listReleases({ owner, repo, per_page: 100 });
  const releases = data.filter((release) => !release.draft);
  const index = releases.findIndex((release) => release.tag_name === releaseTag);
  if (index !== -1 && releases[index + 1]) {
    try {
      const release = releases[index];
      const credits = await prCredits(github, { owner, repo, base: releases[index + 1].tag_name, head: releaseTag });
      const body = annotate(release.body, credits);
      if (body !== release.body) {
        await github.rest.repos.updateRelease({ owner, repo, release_id: release.id, body });
      }
    } catch (error) {
      core.warning(`Could not credit release authors: ${error.message}`);
    }
  }

  const {
    data: [pr],
  } = await github.rest.pulls.list({ owner, repo, state: 'open', head: `${owner}:${RELEASE_BRANCH}` });
  if (pr && releases[0]) {
    try {
      const credits = await prCredits(github, { owner, repo, base: releases[0].tag_name, head: 'main' });
      const body = annotate(pr.body, credits);
      if (body !== pr.body) {
        await github.rest.pulls.update({ owner, repo, pull_number: pr.number, body });
      }
    } catch (error) {
      core.warning(`Could not credit release authors: ${error.message}`);
    }
    try {
      await groupChangelog(github, { owner, repo });
    } catch (error) {
      core.warning(`Could not group the changelog: ${error.message}`);
    }
  }
}

module.exports = { thank };
