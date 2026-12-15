const { syncLabel, removeLabel } = require('../label-pr.js');
const { TIERS } = require('../tiers.js');
const { listFiles } = require('../data/pr-data.js');

const ADR_PATH = /(^|\/)docs\/(.*\/)?adr\//;

/** Whether the PR changes a file in an adr folder under docs. */
async function changesAdr({ github, context, pr }) {
  const files = await listFiles(github, context.repo, pr.number, pr.head?.sha);
  return files.flatMap(({ filename, previous_filename }) => [filename, previous_filename]).some((path) => ADR_PATH.test(path ?? ''));
}

/** The tier labels of a PR that changes a file in an adr folder under docs, or null for any other PR. Such a PR gets review:human in place of review:agent, and keeps a stricter tier. */
async function adrTierLabels({ github, context, core, pr, names }) {
  if (!(await changesAdr({ github, context, pr }))) return null;
  const [agent, human, maintainers] = ['review:agent', 'review:human', 'review:maintainers'].map((name) => TIERS[name].label);
  if (names.includes(human.name) || names.includes(maintainers.name)) return names;
  const target = { ...context.repo, issue_number: pr.number };
  await syncLabel({ github, core, target, names, label: human, active: true });
  if (names.includes(agent.name)) await removeLabel(github, core, target, agent.name);
  return [...names.filter((name) => name !== agent.name), human.name];
}

module.exports = { adrTierLabels, changesAdr };
