const { RELEASE_BRANCH_PREFIX } = require('../../scripts/constants.js');
const { STATE_LABELS, CLOSED_CLEARED_LABELS, clearStateLabels } = require('./label-conflicts.js');
const { PROJECT_ID, STATUS_OPTION, PROJECT_ITEM_FIELDS, fetchPr, sync } = require('./sync-project-status.js');
const { check: checkDependencies } = require('../check-dependencies/check-dependencies.js');
const { deleteClosedBranch } = require('./delete-branch.js');

const SWEEP_WINDOW_MS = 2 * 60 * 60 * 1000;
/** A PR closed this recently may still have its live closed event run in flight. */
const CLOSED_GRACE_MS = 0;

const notDone = (pr) => pr.projectItems.nodes.some(({ project, fieldValueByName }) => project.id === PROJECT_ID && fieldValueByName?.optionId !== STATUS_OPTION.DONE);
const hasStateLabel = (pr) => pr.labels.some(({ name }) => STATE_LABELS.includes(name));
const hasClearedLabel = (pr) => pr.labels.some(({ name }) => CLOSED_CLEARED_LABELS.includes(name));

/**
 * Finds recently closed PRs whose closed event never ran: they kept a state label, or are not done on the board.
 * Sets the numbers output to their JSON list, and recheck to whether any kept a state label, so its dependents need the org token.
 * A failed lookup warns and lists none, so the rest of the run goes on.
 */
async function findMissedClosed({ github, context, core, project, now = Date.now() }) {
  let missed = [];
  try {
    missed = await missedClosed({ github, context, project, now });
  } catch (error) {
    core.warning(`Could not find missed closed events: ${error.message}`);
  }
  core.info(`Missed closed events: ${missed.map(({ number }) => `#${number}`).join(', ') || 'none'}.`);
  core.setOutput('numbers', JSON.stringify(missed.map(({ number }) => number)));
  core.setOutput('recheck', String(missed.some(hasStateLabel)));
}

async function missedClosed({ github, context, project, now }) {
  const { data } = await github.rest.pulls.list({ ...context.repo, state: 'closed', sort: 'updated', direction: 'desc', per_page: 100 });
  const recent = data.filter(({ updated_at, closed_at, head }) => now - Date.parse(updated_at) < SWEEP_WINDOW_MS && now - Date.parse(closed_at) >= CLOSED_GRACE_MS && !head.ref.startsWith(RELEASE_BRANCH_PREFIX));
  const missed = [];
  for (const pr of recent) {
    if (hasClearedLabel(pr) || (project && notDone(await fetchPr(github, { ...context.repo, number: pr.number }, PROJECT_ITEM_FIELDS)))) missed.push(pr);
  }
  return missed;
}

/**
 * PR event runs never start for a PR with a merge conflict, so its closed event can be lost.
 * For each PR findMissedClosed listed that is still closed, clears its state labels first, rechecks its dependents
 * only when it had state labels, syncs the board, then deletes the branch of a PR closed unmerged. A later board failure then replays only the board sync.
 */
async function replayClosed({ github, context, core, getOctokit, automationToken, dependenciesToken, numbers, project, handlers = { clearStateLabels, checkDependencies, sync, deleteClosedBranch } }) {
  const client = getOctokit(automationToken);
  for (const number of JSON.parse(numbers)) {
    try {
      const { data: pr } = await github.rest.pulls.get({ ...context.repo, pull_number: number });
      if (pr.state !== 'closed') continue;
      const closed = { repo: context.repo, eventName: 'pull_request', payload: { action: 'closed', number, pull_request: pr, repository: context.payload.repository } };
      core.info(`Replaying the missed closed event of PR #${number}.`);
      await handlers.clearStateLabels({ removeClient: client, context: closed, core });
      if (hasStateLabel(pr)) await handlers.checkDependencies({ github, context: closed, core, getOctokit, token: dependenciesToken || automationToken });
      if (project) await handlers.sync({ github: client, context: closed, core });
      await handlers.deleteClosedBranch({ client, context: closed, core });
    } catch (error) {
      core.warning(`Could not replay the closed event of PR #${number}: ${error.message}`);
    }
  }
}

module.exports = { findMissedClosed, replayClosed, SWEEP_WINDOW_MS, CLOSED_GRACE_MS };
