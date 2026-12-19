const { BOT_LOGIN } = require('../../scripts/constants.js');
const { findPr, listOpen, PR_FIELDS, writerReviews, changesRequested, hasOwnerApproval } = require('./sync-project-status.js');
const { isBlockedLabel, syncUnblocked, REASON_PREFIX } = require('../blocked/blocked.js');
const { dequeue } = require('./merge-group.js');
const { listFiles } = require('./data/pr-data.js');
const { hasUnresolvedThreads } = require('./threads/threads.js');

const BLOCKED_LABEL = { name: 'blocked', color: 'd73a4a', description: 'Open dependencies or changes requested' };
const blockedLabel = (reason, description) => ({ name: `${REASON_PREFIX}${reason}`, color: BLOCKED_LABEL.color, description });
const CHANGES_REQUESTED_LABEL = blockedLabel('changes-requested', 'A reviewer requested changes');
const THREADS_LABEL = blockedLabel('threads', 'A review thread is unresolved');
const PENDING_APPROVAL_LABEL = { name: 'pending:approval', color: 'fbca04', description: 'Waiting for a required approval' };
const AGENT_APPROVED_LABEL = { name: 'approved:agent', color: '0e8a16', description: 'An agent reviewed and approved this head' };

/** True while a review thread blocks the PR: an owner approval at the review:human tier lets it merge with threads open. */
const threadsBlock = async (github, repo, pr) => hasUnresolvedThreads(pr) && !(await hasOwnerApproval(github, repo, pr.headRefOid));

// Automation labels with the Actions token, or with the fayers-ai-bot App's after a repo cuts over to the receiver.
const AUTOMATION_LOGINS = ['github-actions[bot]', BOT_LOGIN];

const RENOVATE_LOGIN = /^(app\/)?renovate(\[bot\])?$/;

const isRenovate = (login) => RENOVATE_LOGIN.test(login);

const CONVENTIONAL_PREFIX = /^(\w+)(\([^)]*\))?(!)?:\s/;

function hasBreakingChange(title, body) {
  const match = CONVENTIONAL_PREFIX.exec(title);
  if (match && match[3] === '!') {
    return true;
  }
  return /BREAKING[- ]CHANGE/.test(body || '');
}

/** Removes the label and returns true, or warns and returns false. */
async function removeLabel(github, core, target, name) {
  try {
    await github.rest.issues.removeLabel({ ...target, name });
    return true;
  } catch (error) {
    core.warning(`Failed to remove label "${name}": ${error.message}`);
    return false;
  }
}

async function addLabels(github, core, target, labels) {
  try {
    await github.rest.issues.addLabels({ ...target, labels });
    return true;
  } catch (error) {
    core.warning(`Failed to add labels [${labels.join(', ')}]: ${error.message}`);
    return false;
  }
}

/** Creates the label, or updates an existing label whose color or description differs. A failure only warns. */
async function ensureLabel(github, core, { owner, repo }, { name, color, description }) {
  try {
    await github.rest.issues.createLabel({ owner, repo, name, color, description });
  } catch (error) {
    if (error.status !== 422) {
      core.warning(`Failed to create label "${name}": ${error.message}`);
      return;
    }
    try {
      const { data } = await github.rest.issues.getLabel({ owner, repo, name });
      if (data.color.toLowerCase() === color.toLowerCase() && (data.description ?? '') === (description ?? '')) return;
      await github.rest.issues.updateLabel({ owner, repo, name, color, description });
    } catch (updateError) {
      core.warning(`Failed to update label "${name}": ${updateError.message}`);
    }
  }
}

async function labelledByBot(github, target, name, eventsCache = new Map()) {
  const key = `${target.owner}/${target.repo}#${target.issue_number}`;
  if (!eventsCache.has(key)) eventsCache.set(key, github.paginate(github.rest.issues.listEvents, { ...target, per_page: 100 }));
  const events = await eventsCache.get(key);
  return AUTOMATION_LOGINS.includes(events.findLast(({ event, label }) => event === 'labeled' && label.name === name)?.actor.login);
}

async function syncLabel({ github, removeClient = github, core, target, names, label, active, eventsCache }) {
  const labelled = names.includes(label.name);
  if (active && !labelled) {
    await ensureLabel(github, core, target, label);
    await addLabels(github, core, target, [label.name]);
    if (isBlockedLabel(label.name)) await dequeue(removeClient, core, target, label.name);
  } else if (!active && labelled && await labelledByBot(github, target, label.name, eventsCache)) {
    await removeLabel(removeClient, core, target, label.name);
  }
}

const globRegex = (glob) => new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*\/|\*\*|\*|\?/g, (m) => ({ '**/': '(.*/)?', '**': '.*', '*': '[^/]*', '?': '[^/]' })[m])}$`);
const globMatch = (glob, file) => (glob.startsWith('!') ? !globRegex(glob.slice(1)).test(file) : globRegex(glob).test(file));
const FILE_CHECKS = {
  'any-glob-to-any-file': (globs, files) => files.some((f) => globs.some((g) => globMatch(g, f))),
  'any-glob-to-all-files': (globs, files) => files.every((f) => globs.some((g) => globMatch(g, f))),
  'all-globs-to-any-file': (globs, files) => files.some((f) => globs.every((g) => globMatch(g, f))),
  'all-globs-to-all-files': (globs, files) => files.every((f) => globs.every((g) => globMatch(g, f))),
};
const fileChecks = (config, files) =>
  [config['changed-files'] ?? []].flat().flatMap((entry) => Object.entries(entry).map(([kind, globs]) => FILE_CHECKS[kind]?.([globs].flat(), files) ?? false));
const BLOCK_CHECKS = {
  any: (configs, files) => configs.some((c) => fileChecks(c, files).some(Boolean)),
  all: (configs, files) => configs.length > 0 && files.length > 0 && configs.every((c) => {
      const checks = fileChecks(c, files);
      return checks.length > 0 && checks.every(Boolean);
    }),
};

/** Whether a PR's changed files match one actions/labeler label config, in the subset that AGENTS.md lists. */
function matchesLabel(configs, files) {
  const blocks = [];
  for (const [key, value] of [configs].flat().flatMap((item) => Object.entries(item ?? {}))) {
    if (BLOCK_CHECKS[key]) {
      if (Array.isArray(value)) blocks.push([key, [...value]]);
    } else if (key === 'changed-files') {
      const any = blocks.find(([k]) => k === 'any');
      if (any) any[1].push({ [key]: value });
      else blocks.push(['any', [{ [key]: value }]]);
    }
  }
  return blocks.length > 0 && blocks.every(([key, value]) => BLOCK_CHECKS[key](value, files));
}

/** Adds matching area labels and removes stale bot-added ones one by one, never replacing the whole label set. */
async function labelArea({ github, core, target, labels, config }) {
  const files = (await listFiles(github, { owner: target.owner, repo: target.repo }, target.issue_number)).map(({ filename }) => filename);
  const add = [];
  for (const [name, configs] of Object.entries(config ?? {})) {
    if (matchesLabel(configs, files)) {
      if (!labels.includes(name)) add.push(name);
    } else if (labels.includes(name) && (await labelledByBot(github, target, name))) {
      await removeLabel(github, core, target, name);
    }
  }
  if (add.length) await addLabels(github, core, target, add);
}

async function label({ github, context, core }) {
  const pr = context.payload.pull_request;
  if (!hasBreakingChange(pr.title, pr.body)) {
    return;
  }

  await addLabels(github, core, { ...context.repo, issue_number: pr.number }, ['breaking']);
}

async function labelBlocked({ github, removeClient = github, context, core, syncStatus = true }) {
  const pr = await findPr(github, context, core);
  if (pr?.state !== 'OPEN') {
    return;
  }
  const names = pr.labels.nodes.map(({ name }) => name);
  await syncLabel({ github, removeClient, core, target: { ...context.repo, issue_number: pr.number }, names, label: CHANGES_REQUESTED_LABEL, active: changesRequested(pr, writerReviews(pr)) });
  await syncLabel({ github, removeClient, core, target: { ...context.repo, issue_number: pr.number }, names, label: THREADS_LABEL, active: await threadsBlock(github, context.repo, pr) });
  if (syncStatus) {
    await syncUnblocked({ github, repo: context.repo, number: pr.number });
  }
}

/** Scheduled repair of the threads label on every open PR, for review events that were lost. */
async function labelThreadsOpen({ github, removeClient = github, context, core }) {
  for (const pr of await listOpen(github, context.repo, 'pullRequests', PR_FIELDS)) {
    try {
      const names = pr.labels.nodes.map(({ name }) => name);
      await syncLabel({ github, removeClient, core, target: { ...context.repo, issue_number: pr.number }, names, label: THREADS_LABEL, active: await threadsBlock(github, context.repo, pr) });
      await syncUnblocked({ github, repo: context.repo, number: pr.number });
    } catch (error) {
      core.warning(`Failed to sync the threads label on #${pr.number}: ${error.message}`);
    }
  }
}

module.exports = { labelThreadsOpen, isRenovate, labelArea, matchesLabel, hasBreakingChange, label, labelBlocked, ensureLabel, addLabels, removeLabel, labelledByBot, blockedLabel, syncLabel, BLOCKED_LABEL, CHANGES_REQUESTED_LABEL, THREADS_LABEL, PENDING_APPROVAL_LABEL, AGENT_APPROVED_LABEL };
