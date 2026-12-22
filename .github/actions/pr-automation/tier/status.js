const { ownerLogin, TIERS } = require('../tiers.js');
const { listStatuses } = require('../data/pr-data.js');
const { apps } = require('../../../repos.json');

const TIER_STATUS_CONTEXT = 'review-tier';
const TRUSTED_APPS = apps.map((app) => `${app}[bot]`.toLowerCase());

/** The tier label name of the newest `review-tier` status on `sha` from the repo owner or a CI app, null when that status is not a success with a known tier, or undefined when there is none or it is unreadable. */
async function shaTier(github, context, sha, head) {
  let statuses;
  try {
    statuses = await listStatuses(github, context.repo, sha, head);
  } catch (error) {
    if (error.status) return undefined;
    throw error;
  }
  const trusted = [ownerLogin(context.repo), ...TRUSTED_APPS];
  const status = statuses.find((entry) => entry.context === TIER_STATUS_CONTEXT && trusted.includes(entry.creator?.login?.toLowerCase()));
  if (!status) return undefined;
  const name = `review:${status.description}`;
  return status.state === 'success' && Object.hasOwn(TIERS, name) ? name : null;
}

/** The tier label name that a trusted `review-tier` status sets on the PR head, or on an earlier head that `walk` accepts, or undefined. */
async function statusTier({ github, context, pr }, walk) {
  return (await walk({ github, context, pr }, (sha) => shaTier(github, context, sha, pr.head.sha))) ?? undefined;
}

module.exports = { statusTier };
