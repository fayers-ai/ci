const { approvalComment, owner } = require('../../review.json');

if (typeof approvalComment !== 'string' || !approvalComment.trim()) throw new Error('.github/review.json needs a non-empty approvalComment string');
/** The owner approval comment text, trimmed and lower-cased for comparison. */
const APPROVAL_COMMENT = approvalComment.trim().toLowerCase();
if (owner !== undefined && (typeof owner !== 'string' || !owner.trim())) throw new Error('.github/review.json owner must be a non-empty login when set');
/** The repo owner's login, from `owner` in review.json, or the repo's owning account when unset. */
const ownerLogin = (repo) => (owner?.trim() ?? repo.owner).toLowerCase();

const tierLabel = (suffix, description) => ({ name: `review:${suffix}`, color: '0e8a16', description });

/** What each review tier needs, least strict first. `human` needs a human approval from a collaborator other than the author. `ownerSelf` also counts the repo owner's own approval on their own PR. `team` needs that approval from a REVIEW_TEAM member when the team is set. */
const TIERS = {
  'review:agent': { label: tierLabel('agent', 'Agent review only, no human approval'), human: false, ownerSelf: false, team: false },
  'review:human': { label: tierLabel('human', 'Needs one human approval, which may be the owner on their own PR'), human: true, ownerSelf: true, team: false },
  'review:maintainers': { label: tierLabel('maintainers', 'Needs an approval from a maintainer other than the author'), human: true, ownerSelf: false, team: true },
};
/** The old review:other-human label counts as review:maintainers. It is not enumerable, so automation never creates it. */
Object.defineProperty(TIERS, 'review:other-human', { value: TIERS['review:maintainers'] });
const NEEDS_TIER_LABEL = 'Needs a review:* label';

/** The strictest tier among the labels, or undefined. */
const tierOf = (names) => Object.values(TIERS).findLast((tier) => names.some((name) => Object.hasOwn(TIERS, name) && TIERS[name] === tier));

/** The tier verdict for a PR's labels. `approved(tier)` is looked up only when the tier needs a human. `ownerPr` marks the repo owner's own PR. */
async function tierResult(names, approved, ownerPr = false) {
  const tier = tierOf(names);
  if (!tier) return { state: 'pending', description: NEEDS_TIER_LABEL, tier };
  if (tier.human && !(await approved(tier))) return { state: 'pending', description: tier.ownerSelf && ownerPr ? `Needs the owner to comment "${approvalComment}", a Copilot approval or another collaborator approval` : tier.team && process.env.REVIEW_TEAM ? `Needs an approval from a ${process.env.REVIEW_TEAM} member other than the author` : 'Needs an approval from a collaborator other than the author', tier };
  return { state: 'success', description: `Review tier ${tier.label.name} met`, tier };
}

module.exports = { APPROVAL_COMMENT, ownerLogin, TIERS, NEEDS_TIER_LABEL, tierResult };
