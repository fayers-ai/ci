const { BLOCKED_LABEL, ensureLabel, labelledByBot } = require('../pr-automation/label-pr.js');
const { findPullRequest, isReleasePr } = require('../pr-automation/sync-project-status.js');
const { setUnblocked, UNBLOCKED_CONTEXT } = require('../blocked/blocked.js');
const { dequeue } = require('../pr-automation/merge-group.js');
const { DEPENDENCIES_LABEL, fetchPr, requiredCheckFailed, clearsBlock } = require('../pr-automation/label-conflicts.js');

const DISPATCH_EVENT = 'dependencies-recheck';
const STATE_CHANGES = ['closed', 'reopened'];
const DEPENDENCY = /(?:depends on|blocked by)\s+(?:https:\/\/github\.com\/)?([\w.-]+\/[\w.-]+)?(?:#|\/(?:pull|issues)\/)(\d+)/gi;

async function canUnblock(github, context, delay, pr) {
  const current = await fetchPr(github, context, pr.number, delay);
  return clearsBlock(current, await requiredCheckFailed(github, context.repo, pr));
}

async function unlabel(removeClient, target, names, name) {
  try {
    await removeClient.rest.issues.removeLabel({ ...target, name });
  } catch (error) {
    if (error.status !== 404) {
      throw error;
    }
  }
  names.splice(names.indexOf(name), 1);
}

async function openDependencies(github, { owner, repo }, body) {
  const open = [];
  for (const [, slug, number] of (body || '').matchAll(DEPENDENCY)) {
    const [depOwner, depRepo] = slug ? slug.split('/') : [owner, repo];
    const { data } = await github.rest.issues.get({ owner: depOwner, repo: depRepo, issue_number: Number(number) });
    if (data.state === 'open') {
      open.push(`${depOwner}/${depRepo}#${number}`);
    }
  }
  return open;
}

async function addDependenciesLabel({ github, removeClient, context, core }, target) {
  await ensureLabel(github, core, context.repo, DEPENDENCIES_LABEL);
  await github.rest.issues.addLabels({ ...target, labels: [DEPENDENCIES_LABEL.name] });
  try {
    await dequeue(removeClient, core, target, DEPENDENCIES_LABEL.name);
  } catch (error) {
    core.warning(`Failed to remove PR #${target.issue_number} from the merge queue: ${error.message}`);
  }
}

async function evaluate({ github, removeClient, context, core, delay, fromList }, listed) {
  const { owner, repo } = context.repo;
  const pr = fromList.has(listed) ? listed : (await github.rest.pulls.get({ owner, repo, pull_number: listed.number })).data;
  const open = await openDependencies(github, context.repo, pr.body);
  const target = { owner, repo, issue_number: pr.number };
  const names = pr.labels.map(({ name }) => name);
  if (open.length > 0) {
    if (!names.includes(DEPENDENCIES_LABEL.name)) {
      await addDependenciesLabel({ github, removeClient, context, core }, target);
      names.push(DEPENDENCIES_LABEL.name);
    }
  } else {
    if (names.includes(DEPENDENCIES_LABEL.name) && await labelledByBot(github, target, DEPENDENCIES_LABEL.name)) {
      await unlabel(removeClient, target, names, DEPENDENCIES_LABEL.name);
    }
    if (names.includes(BLOCKED_LABEL.name) && await canUnblock(github, context, delay, pr) && await labelledByBot(github, target, BLOCKED_LABEL.name)) {
      await unlabel(removeClient, target, names, BLOCKED_LABEL.name);
    }
  }
  await setUnblocked({ github, repo: context.repo, sha: pr.head.sha, names });
}

function dependsOn(pr, { owner, repo }, target) {
  return [...(pr.body || '').matchAll(DEPENDENCY)].some(([, slug, number]) => `${slug || `${owner}/${repo}`}#${number}` === target);
}

async function pullsToCheck({ github, context, fromList }) {
  const { pull_request: event, issue, action, workflow_run: run } = context.payload;
  if (run) {
    return [await findPullRequest(github, context)].filter(Boolean);
  }
  if (event && !STATE_CHANGES.includes(action)) {
    return [event];
  }
  const pulls = await github.paginate(github.rest.pulls.list, { ...context.repo, state: 'open' });
  for (const pr of pulls) fromList.add(pr);
  const changed = event ?? issue;
  if (changed) {
    const target = `${context.repo.owner}/${context.repo.repo}#${changed.number}`;
    const dependents = pulls.filter((pr) => dependsOn(pr, context.repo, target));
    return event ? [event, ...dependents] : dependents;
  }
  return pulls;
}

async function dispatchCrossRepoDependents({ context, core, client }) {
  const { owner, repo } = context.repo;
  const { pull_request: pull, issue, repository } = context.payload;
  const number = (pull ?? issue).number;
  const target = `${owner}/${repo}#${number}`;
  const items = [];
  for (const phrase of [target, `https://github.com/${owner}/${repo}/${pull ? 'pull' : 'issues'}/${number}`]) {
    items.push(...await client.paginate(client.rest.search.issuesAndPullRequests, { q: `"${phrase}" is:pr is:open user:${owner} in:body` }));
  }
  const repos = new Set();
  for (const item of items) {
    const slug = item.repository_url.split('/repos/')[1];
    const [itemOwner, itemRepo] = slug.split('/');
    if (slug !== `${owner}/${repo}` && dependsOn(item, { owner: itemOwner, repo: itemRepo }, target)) {
      repos.add(slug);
    }
  }
  for (const slug of repos) {
    const [depOwner, depRepo] = slug.split('/');
    try {
      if (repository?.private && !(await client.rest.repos.get({ owner: depOwner, repo: depRepo })).data.private) {
        core.info(`Skipping ${DISPATCH_EVENT} to ${slug}: a private repo never dispatches to a public one`);
        continue;
      }
      await client.rest.repos.createDispatchEvent({ owner: depOwner, repo: depRepo, event_type: DISPATCH_EVENT });
    } catch (error) {
      core.warning(`Could not dispatch ${DISPATCH_EVENT} to ${slug}: ${error.message}`);
    }
  }
}

async function check({ github, context, core, getOctokit, token, delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }) {
  const { pull_request: pull, action } = context.payload;
  if (pull && !STATE_CHANGES.includes(action) && isReleasePr(context)) {
    await setUnblocked({ github, repo: context.repo, sha: pull.head.sha, names: pull.labels.map(({ name }) => name) });
    return;
  }
  let failure;
  const removeClient = token ? getOctokit(token) : github;
  const fromList = new Set();
  for (const pr of await pullsToCheck({ github, context, fromList })) {
    try {
      await evaluate({ github, removeClient, context, core, delay, fromList }, pr);
    } catch (error) {
      failure ??= error;
      await github.rest.repos.createCommitStatus({ ...context.repo, sha: pr.head.sha, context: UNBLOCKED_CONTEXT, state: 'failure', description: 'Could not check the dependencies' })
        .catch((statusError) => core.warning(`Could not set ${UNBLOCKED_CONTEXT} on PR #${pr.number}: ${statusError.message}`));
    }
  }
  if (token && (context.payload.issue || STATE_CHANGES.includes(context.payload.action))) {
    await dispatchCrossRepoDependents({ context, core, client: removeClient });
  }
  if (failure) {
    throw failure;
  }
}

module.exports = { check };
