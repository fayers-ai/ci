const { syncLabel, removeLabel, AGENT_APPROVED_LABEL } = require('../label-pr.js');
const { localReviewed } = require('../copilot-review.js');
const { TIERS } = require('../tiers.js');

const AGENT_TIER = TIERS['review:agent'].label.name;

/** Adds approved:agent while the tier labels hold review:agent and the head, or an earlier head whose diff every push kept, has a local-review success. Removes it whenever that stops holding, whoever added it, and leaves it on a closed PR. Rereads the PR first and leaves the label alone when the head moved. Returns the tier labels. */
async function withAgentApproved({ github, context, core, pr }, tierNames) {
  const target = { ...context.repo, issue_number: pr.number };
  const holds = tierNames.includes(AGENT_TIER) && (await localReviewed({ github, context, pr, kept: true }));
  const { data: live } = await github.rest.pulls.get({ ...context.repo, pull_number: pr.number });
  if (live.state === 'closed' || live.head.sha !== pr.head.sha) return tierNames;
  const names = (live.labels ?? []).map(({ name }) => name);
  const active = holds && names.includes(AGENT_TIER);
  if (active) await syncLabel({ github, core, target, names, label: AGENT_APPROVED_LABEL, active });
  else if (names.includes(AGENT_APPROVED_LABEL.name)) await removeLabel(github, core, target, AGENT_APPROVED_LABEL.name);
  return tierNames;
}

module.exports = { withAgentApproved };
