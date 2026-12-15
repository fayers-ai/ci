const { findPullRequest } = require('./sync-project-status.js');
const { COPILOT_REVIEWER } = require('../../scripts/constants.js');
const { ownerLogin, TIERS } = require('./tiers.js');
const { ensureLabel, addLabels, removeLabel } = require('./label-pr.js');
const { statusTier } = require('./tier/status.js');

const COPILOT_LOGINS = ['copilot', COPILOT_REVIEWER];
const AGENT_TIER_LABEL = 'review:agent';
const LOCAL_REVIEW_CONTEXT = 'local-review';
const LOCAL_REVIEW_LOOKBACK = 10;

const APPROVAL_RECOMMENDED = /^### .*Approval recommended/m;
const HOLD_MARKER = 'copilot-review-hold';
const REQUEST_WINDOW_MS = 60000;
const REQUEST_DELAY_MS = 10000;
const WAITING = ['pending', 'Waiting for the requested Copilot review'];
const ANSWER_WAIT_MS = 30 * 60_000;
const FIX_WAIT = 'Waiting for the author to address the Copilot review';
const REVIEW_WAIT = 'Waiting for a Copilot review of the head';

const DISABLE_AUTO_MERGE = `mutation($id: ID!) {
  disablePullRequestAutoMerge(input: {pullRequestId: $id}) {
    clientMutationId
  }
}`;

const hasAgentLabel = (pr) => pr.labels.some(({ name }) => name === AGENT_TIER_LABEL);
const isCopilot = (user) => COPILOT_LOGINS.includes(user?.login?.toLowerCase());
const isCopilotReview = (review) => review.is_copilot_code_review || isCopilot(review.user);
const isCopilotEvent = ({ event, requested_reviewer, user }) => (['review_requested', 'review_request_removed'].includes(event) && isCopilot(requested_reviewer)) || (event === 'reviewed' && isCopilot(user));
const isContributorPr = (context, pr) => pr.user.type !== 'Bot' && pr.user.login.toLowerCase() !== ownerLogin(context.repo);
const approves = (review) => review.state === 'APPROVED' || (review.state !== 'DISMISSED' && APPROVAL_RECOMMENDED.test(review.body));

const copilotEvents = async (github, context, pr) =>
  (await github.paginate(github.rest.issues.listEventsForTimeline, { ...context.repo, issue_number: pr.number, per_page: 100 })).filter(isCopilotEvent);

async function copilotRequested(github, context, pr) {
  return pr.requested_reviewers?.some(isCopilot) || (await copilotEvents(github, context, pr)).at(-1)?.event === 'review_requested';
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** When the PR last became ready for a Copilot review: marked ready or reopened, or its head first pushed. */
async function readyAt(github, context, pr, events) {
  const suites = await github.paginate(github.rest.checks.listSuitesForRef, { ...context.repo, ref: pr.head.sha, per_page: 100 });
  const ready = events.findLast(({ event }) => ['ready_for_review', 'reopened'].includes(event))?.created_at ?? pr.created_at;
  const pushedAt = suites.length ? Math.min(...suites.map(({ created_at }) => Date.parse(created_at))) : 0;
  return Math.max(Date.parse(ready), pushedAt);
}

/** Whether Copilot gave no answer for ANSWER_WAIT_MS since the PR became ready or Copilot was last requested. */
async function copilotSilent(github, context, pr) {
  const events = await github.paginate(github.rest.issues.listEventsForTimeline, { ...context.repo, issue_number: pr.number, per_page: 100 });
  const requestedAt = Date.parse(events.findLast(({ event, requested_reviewer }) => event === 'review_requested' && isCopilot(requested_reviewer))?.created_at) || 0;
  return Date.now() - Math.max(await readyAt(github, context, pr, events), requestedAt) >= ANSWER_WAIT_MS;
}

/** What a contributor PR waits for before a human is asked: the author's fix while Copilot's latest review of the head does not approve, else a Copilot review of the head until Copilot is silent. Null when it waits for nothing. */
async function contributorWait({ github, context, pr, reviews }) {
  if (!isContributorPr(context, pr)) return null;
  const latest = reviews.filter(isCopilotReview).at(-1);
  if (latest?.commit_id === pr.head.sha) return approves(latest) ? null : FIX_WAIT;
  if (await copilotSilent(github, context, pr)) return null;
  if (!(await agentTier(github, context, pr)) && !(await copilotRequested(github, context, pr))) {
    await github.request('POST /repos/{owner}/{repo}/pulls/{pull_number}/copilot-code-review', { ...context.repo, pull_number: pr.number }).catch(() => {});
  }
  return REVIEW_WAIT;
}

async function copilotHold({ github, context, pr, delay = sleep, setPending }) {
  if (pr.draft) {
    return ['pending', 'Waiting for the PR to be ready'];
  }
  if (await agentTier(github, context, pr)) {
    return [];
  }
  const reviews = await github.paginate(github.rest.pulls.listReviews, { ...context.repo, pull_number: pr.number, per_page: 100 });
  if (reviews.some((review) => isCopilotReview(review) && review.commit_id === pr.head.sha)) {
    return [];
  }
  if (await copilotRequested(github, context, pr)) {
    return isContributorPr(context, pr) && (await copilotSilent(github, context, pr)) ? [] : WAITING;
  }
  const events = await github.paginate(github.rest.issues.listEventsForTimeline, { ...context.repo, issue_number: pr.number, per_page: 100 });
  const remaining = REQUEST_WINDOW_MS - (Date.now() - (await readyAt(github, context, pr, events)));
  if (!(remaining > 0)) {
    return [];
  }
  await setPending('Waiting for a Copilot review request');
  for (let check = 0; check < Math.ceil(remaining / REQUEST_DELAY_MS); check++) {
    await delay(REQUEST_DELAY_MS);
    if (await copilotRequested(github, context, pr)) {
      return WAITING;
    }
  }
  const { data: latest } = await github.rest.pulls.get({ ...context.repo, pull_number: pr.number });
  return latest.head.sha === pr.head.sha ? copilotHold({ github, context, pr: latest, delay, setPending }) : null;
}

async function holdAutoMerge({ github, context, core }) {
  const pr = await findPullRequest(github, context);
  if (!pr?.auto_merge) {
    return;
  }
  const reviews = await github.paginate(github.rest.pulls.listReviews, { ...context.repo, pull_number: pr.number, per_page: 100 });
  const review = reviews.filter(isCopilotReview).at(-1);
  if (!review || review.commit_id !== pr.head.sha || review.state === 'DISMISSED' || approves(review)) {
    return;
  }
  const comments = await github.paginate(github.rest.pulls.listReviewComments, { ...context.repo, pull_number: pr.number, per_page: 100 });
  if (comments.some((comment) => isCopilot(comment.user))) {
    return;
  }
  const marker = `<!-- ${HOLD_MARKER}:${review.id} -->`;
  const issueComments = await github.paginate(github.rest.issues.listComments, { ...context.repo, issue_number: pr.number, per_page: 100 });
  if (issueComments.some((comment) => comment.body?.includes(marker))) {
    return;
  }
  try {
    await github.graphql(DISABLE_AUTO_MERGE, { id: pr.node_id });
  } catch (error) {
    core.warning(`Failed to disable auto-merge: ${error.message}`);
    return;
  }
  await github.rest.issues.createComment({
    ...context.repo,
    issue_number: pr.number,
    body: `${marker}\nCopilot reviewed without approving and left no inline comments, so auto-merge is off. Check its review, then re-enable auto-merge.`,
  });
}

/** Whether a Copilot wait status is over: Copilot answered the request, or stayed silent on a contributor PR. */
async function copilotWaitOver({ github, context, pr, status }) {
  if (status?.state !== WAITING[0] || ![WAITING[1], REVIEW_WAIT].includes(status.description)) {
    return false;
  }
  if (isContributorPr(context, pr) && (await copilotSilent(github, context, pr))) {
    return true;
  }
  if (status.description !== WAITING[1]) {
    return false;
  }
  const reviews = await github.paginate(github.rest.pulls.listReviews, { ...context.repo, pull_number: pr.number, per_page: 100 });
  return reviews.some(isCopilotReview) && !(await copilotRequested(github, context, pr));
}

const hasHumanTier = (pr) => pr.labels.some(({ name }) => TIERS[name]?.human);
const movedToHumanTier = ({ action, label, pull_request: pr }) => !pr.draft && ((action === 'labeled' && TIERS[label?.name]?.human) || (action === 'unlabeled' && label?.name === AGENT_TIER_LABEL && hasHumanTier(pr)));

/** Whether the PR event asks for a Copilot review: a PR marked ready, opened as ready, or moved to a human tier while ready, when its tier is not review:agent. */
function wantsReview(payload, agent = hasAgentLabel(payload.pull_request)) {
  const { action, pull_request: pr } = payload;
  const ready = action === 'ready_for_review' || (action === 'opened' && !pr.draft) || movedToHumanTier(payload);
  return ready && !agent;
}

async function copilotSeen(github, context, pr) {
  return pr.requested_reviewers?.some(isCopilot) || (await copilotEvents(github, context, pr)).length > 0;
}

/** Whether Copilot is requested or already reviewed the PR head. */
async function copilotOnHead(github, context, pr) {
  if (pr.requested_reviewers?.some(isCopilot)) {
    return true;
  }
  const reviews = await github.paginate(github.rest.pulls.listReviews, { ...context.repo, pull_number: pr.number, per_page: 100 });
  return reviews.some((review) => isCopilotReview(review) && review.commit_id === pr.head.sha);
}

async function requestReview({ github, context, core }) {
  if (!wantsReview(context.payload, false)) {
    return;
  }
  try {
    const { data: pr } = await github.rest.pulls.get({ ...context.repo, pull_number: context.payload.pull_request.number });
    if (!wantsReview({ ...context.payload, pull_request: pr }, await agentTier(github, context, pr)) || (movedToHumanTier(context.payload) && (await copilotSeen(github, context, pr))) || (await copilotOnHead(github, context, pr))) {
      return;
    }
    await github.request('POST /repos/{owner}/{repo}/pulls/{pull_number}/copilot-code-review', { ...context.repo, pull_number: pr.number });
  } catch (error) {
    core.warning(`Failed to request a Copilot review: ${error.message}`);
  }
}

const isOwnerPr = (context, pr) => pr.user.login.toLowerCase() === ownerLogin(context.repo);

/** Copilot's latest review of the repo owner's own PR when it approves the head commit, which has a local-review success, else undefined. The owner may add review:agent to their own PR, so the approval stands in for that label. */
async function copilotApprovedOwnerPr({ github, context, pr }) {
  if (!isOwnerPr(context, pr)) return undefined;
  const reviews = await github.paginate(github.rest.pulls.listReviews, { ...context.repo, pull_number: pr.number, per_page: 100 });
  const latest = reviews.filter(isCopilotReview).at(-1);
  return latest?.commit_id === pr.head.sha && approves(latest) && (await localReviewed({ github, context, pr })) ? latest : undefined;
}

/** Moves the owner's review:human PR to review:agent when Copilot approves its head, posts the verdict and counts the over-escalation in the job summary. Once per Copilot review, so the owner can put review:human back. Returns the new label names, or undefined when nothing moved. */
async function demoteHumanTier({ github, context, core, pr, names, target }) {
  const [human, agent] = [TIERS['review:human'].label, TIERS['review:agent'].label];
  const review = names.includes(human.name) && !names.some((name) => name !== human.name && TIERS[name]?.human) && (await copilotApprovedOwnerPr({ github, context, pr }));
  if (!review) return undefined;
  const marker = `<!-- copilot-tier-verdict:${review.id} -->`;
  if ((await github.paginate(github.rest.issues.listComments, { ...target, per_page: 100 })).some((comment) => comment.body?.includes(marker))) return undefined;
  await ensureLabel(github, core, target, agent);
  if (!(await addLabels(github, core, target, [agent.name])) || !(await removeLabel(github, core, target, human.name))) return undefined;
  const verdict = review.body?.match(/^### .*$/m)?.[0] ?? `Copilot review state ${review.state}`;
  await github.rest.issues.createComment({ ...target, body: `${marker}\nCopilot approved the head of this review:human PR, so automation moved it to review:agent. Put review:human back if it still needs a human.\n\n${verdict}` });
  await core.summary.addRaw(`Over-escalation: #${pr.number} carried review:human, and Copilot approved it.\n`).write();
  return [...names.filter((name) => name !== human.name), agent.name];
}

/** Whether the commit has a `local-review` success status, which `llm-prompts contribute ready` posts after a clean local review loop. */
async function hasLocalReview(github, context, ref) {
  let statuses;
  try {
    ({ data: { statuses } } = await github.rest.repos.getCombinedStatusForRef({ ...context.repo, ref }));
  } catch (error) {
    if (error.status) return false;
    throw error;
  }
  return statuses.some((status) => status.context === LOCAL_REVIEW_CONTEXT && status.state === 'success');
}

/** The value `read` gives the PR head, or with `kept` the first value it gives the latest of up to `LOCAL_REVIEW_LOOKBACK` distinct earlier heads whose diff every branch move since kept, or undefined. */
async function keptHeadValue({ github, context, pr }, read, kept = true) {
  const value = await read(pr.head.sha);
  if (value !== undefined || !kept) return value;
  const { headChain, diffKept } = require('./codeowner-review.js');
  const moves = (await headChain(github, pr))?.moves ?? [];
  const checked = new Set([pr.head.sha]);
  for (let index = moves.length - 1; index >= 0 && checked.size <= LOCAL_REVIEW_LOOKBACK; index--) {
    const { before, activity_type } = moves[index];
    if (activity_type === 'branch_creation' || checked.has(before)) continue;
    checked.add(before);
    const found = await read(before);
    if (found !== undefined) return (await diffKept(github, context, pr, moves.slice(index))) ? found : undefined;
  }
  return undefined;
}

/** Whether the PR head, or with `kept` an earlier head as `keptHeadValue` allows, has a `local-review` success status. */
const localReviewed = async ({ github, context, pr, kept = false }) => Boolean(await keptHeadValue({ github, context, pr }, async (ref) => (await hasLocalReview(github, context, ref)) || undefined, kept));

/** The tier label name a trusted `review-tier` status sets on the PR head or a kept earlier head, or undefined. */
const reviewTier = ({ github, context, pr }) => statusTier({ github, context, pr }, keptHeadValue);

/** Whether the PR's tier is review:agent: its `review-tier` status tier, else its labels. */
const agentTier = async (github, context, pr) => ((await reviewTier({ github, context, pr })) ?? (hasAgentLabel(pr) ? AGENT_TIER_LABEL : undefined)) === AGENT_TIER_LABEL;

module.exports = { HOLD_MARKER, approves, isOwnerPr, copilotApprovedOwnerPr, demoteHumanTier, localReviewed, reviewTier, requestReview, copilotHold, holdAutoMerge, isCopilotReview, isContributorPr, contributorWait, copilotWaitOver };
