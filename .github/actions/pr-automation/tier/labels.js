const { ownerLogin, TIERS } = require('../tiers.js');
const { adrTierLabels, changesAdr } = require('../adr/tier.js');
const { copilotApprovedOwnerPr, demoteHumanTier, localReviewed, reviewTier } = require('../copilot-review.js');
const { syncLabel, labelledByBot, removeLabel } = require('../label-pr.js');

const [AGENT, HUMAN, MAINTAINERS] = ['review:agent', 'review:human', 'review:maintainers'];
const asHuman = (names) => names.map((name) => (name === AGENT ? HUMAN : name));

/** The tier labels of a PR whose trusted `review-tier` status sets `tier`. The tier is the strictest of the status tier and the tier labels a person added, with review:human in place of review:agent on a PR that changes an adr folder. Automation mirrors the tier as a label and removes the other tier labels it added. The tier counts as review:human in place of review:agent while the head has no kept local-review success. */
async function statusTierLabels({ github, context, core, pr, names, target }, tier) {
  const [added, automated] = [[], []];
  for (const name of names.filter((label) => Object.hasOwn(TIERS, label) && label !== tier)) ((await labelledByBot(github, target, name)) ? automated : added).push(name);
  const strictest = Object.keys(TIERS).findLast((name) => name === tier || added.includes(name));
  const effective = strictest === AGENT && (await changesAdr({ github, context, pr })) ? HUMAN : strictest;
  // Removing the label of the effective tier would start a run that adds it again, and so on without end.
  for (const name of automated.filter((label) => label !== effective)) await removeLabel(github, core, target, name);
  await syncLabel({ github, core, target, names, label: TIERS[effective].label, active: true });
  const result = [...names.filter((name) => !Object.hasOwn(TIERS, name)), effective];
  return effective === AGENT && !(await localReviewed({ github, context, pr, kept: true })) ? asHuman(result) : result;
}

/** Removes from the PR, and then from `names`, a review:human that automation added, when a person added another tier label. While the removal fails, the label still counts. */
async function dropBotHuman({ github, core, target, names }) {
  if (!names.includes(HUMAN) || !names.some((name) => name !== HUMAN && Object.hasOwn(TIERS, name))) return;
  if (!(await labelledByBot(github, target, HUMAN))) return;
  if (await removeLabel(github, core, target, HUMAN)) names.splice(names.indexOf(HUMAN), 1);
}

/** Labels a PR with no tier label review:agent when it is the owner's and Copilot approved it, else review:human. */
async function untiered({ github, context, core, pr, names, target }) {
  const label = (await copilotApprovedOwnerPr({ github, context, pr })) ? TIERS[AGENT].label : TIERS[HUMAN].label;
  await syncLabel({ github, core, target, names, label, active: true });
  return [...names, label.name];
}

/** The tier labels on the PR, from a trusted `review-tier` status when the PR has one, else from its labels. review:agent counts as review:maintainers unless the repo owner added it last, `ownerApprovedAfter` holds for when it was added, or Copilot approved the owner's PR, and automation then adds review:maintainers. In those cases it counts as review:human while the head has no local-review success. A PR without a tier label gets review:human, or review:agent when it is the owner's and Copilot approved it, and one with review:human moves to review:agent. A review:human that automation added gives way to a tier label a person adds. */
async function ownerTierLabels({ github, context, core, pr, ownerApprovedAfter }) {
  const names = (pr.labels ?? []).map(({ name }) => name);
  const target = { ...context.repo, issue_number: pr.number };
  const [agent, maintainers] = [TIERS[AGENT].label, TIERS[MAINTAINERS].label];
  const tier = await reviewTier({ github, context, pr });
  if (tier) return statusTierLabels({ github, context, core, pr, names, target }, tier);
  const adr = await adrTierLabels({ github, context, core, pr, names });
  if (adr) return adr;
  await dropBotHuman({ github, core, target, names });
  const demoted = await demoteHumanTier({ github, context, core, pr, names, target });
  if (demoted) return demoted;
  if (!names.some((name) => Object.hasOwn(TIERS, name))) return untiered({ github, context, core, pr, names, target });
  if (!names.includes(agent.name)) return names;
  const events = await github.paginate(github.rest.issues.listEvents, { ...context.repo, issue_number: pr.number, per_page: 100 });
  const labeled = events.findLast((event) => event.event === 'labeled' && event.label.name === agent.name);
  const owned = labeled?.actor?.login.toLowerCase() === ownerLogin(context.repo) || (await ownerApprovedAfter(labeled?.created_at)) || (await copilotApprovedOwnerPr({ github, context, pr }));
  if (owned && !(await localReviewed({ github, context, pr, kept: true }))) return asHuman(names);
  const removed = owned && names.includes(maintainers.name) && (await labelledByBot(github, target, maintainers.name));
  await syncLabel({ github, core, target, names, label: maintainers, active: !owned });
  return removed ? names.filter((name) => name !== maintainers.name) : [...new Set([...names, ...(owned ? [] : [maintainers.name])])];
}

module.exports = { ownerTierLabels };
