const { approvalComment, owner } = require('../../review.json');

if (typeof approvalComment !== 'string' || !approvalComment.trim()) throw new Error('.github/review.json needs a non-empty approvalComment string');
/** The owner approval comment text, trimmed and lower-cased for comparison. */
const APPROVAL_COMMENT = approvalComment.trim().toLowerCase();
if (owner !== undefined && (typeof owner !== 'string' || !owner.trim())) throw new Error('.github/review.json owner must be a non-empty login when set');
/** The repo owner's login, from `owner` in review.json, or the repo's owning account when unset. */
const ownerLogin = (repo) => (owner?.trim() ?? repo.owner).toLowerCase();

const tierLabel = (suffix, description) => ({ name: `review:${suffix}`, color: '0e8a16', description });

/** What each review tier needs, least strict first. `human` needs a human approval from a collaborator other than the author. `ownerSelf` also counts the repo owner's own approval on their own PR. */
const TIERS = {
  'review:agent': { label: tierLabel('agent', 'Agent review only, no human approval'), human: false, ownerSelf: false },
  'review:human': { label: tierLabel('human', 'Needs one human approval, which may be the owner on their own PR'), human: true, ownerSelf: true },
  'review:other-human': { label: tierLabel('other-human', 'Needs an approval from a human other than the author'), human: true, ownerSelf: false },
};
const NEEDS_TIER_LABEL = 'Needs a review:* label';

/** The strictest tier among the labels, or undefined. */
const tierOf = (names) => Object.values(TIERS).findLast(({ label }) => names.includes(label.name));

/** The tier verdict for a PR's labels. `approved(tier)` is looked up only when the tier needs a human. `ownerPr` marks the repo owner's own PR. */
async function tierResult(names, approved, ownerPr = false) {
  const tier = tierOf(names);
  if (!tier) return { state: 'pending', description: NEEDS_TIER_LABEL, tier };
  if (tier.human && !(await approved(tier))) return { state: 'pending', description: tier.ownerSelf && ownerPr ? `Needs the owner to comment "${approvalComment}", a Copilot approval or another collaborator approval` : 'Needs an approval from a collaborator other than the author', tier };
  return { state: 'success', description: `Review tier ${tier.label.name} met`, tier };
}

module.exports = { APPROVAL_COMMENT, ownerLogin, TIERS, NEEDS_TIER_LABEL, tierResult };
