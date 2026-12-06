const { findPullRequest, CODEOWNER_REVIEW_CONTEXT: STATUS_CONTEXT } = require('./sync-project-status.js');
const { copilotHold, isCopilotReview, copilotWaitAnswered } = require('./copilot-review.js');
const { syncLabel, ensureLabel, PENDING_APPROVAL_LABEL } = require('./label-pr.js');
const { APPROVAL_COMMENT, ownerLogin, TIERS, NEEDS_TIER_LABEL, tierResult } = require('./tiers.js');
const { RELEASE_BRANCH, SHARED_FILES_BRANCH, RENOVATE_SAFE_BRANCHES } = require('../../scripts/constants.js');
const { apps } = require('../../repos.json');

const SAFE_BOT_BRANCHES = {
  'renovate[bot]': RENOVATE_SAFE_BRANCHES,
  ...Object.fromEntries(apps.map((app) => [`${app}[bot]`, [SHARED_FILES_BRANCH, RELEASE_BRANCH]])),
};
const IGNORED_REVIEW_STATES = ['COMMENTED', 'PENDING'];
const WRITE_PERMISSIONS = ['admin', 'write'];
const BRANCH_MOVES = ['push', 'force_push', 'branch_creation'];
const COMPARE_FILE_LIMIT = 300;

async function setStatus(github, context, pr, state, description) {
  await github.rest.repos.createCommitStatus({
    ...context.repo,
    sha: pr.head.sha,
    context: STATUS_CONTEXT,
    state,
    description,
  });
}

function patternToRegExp(pattern) {
  const body = pattern.replace(/^\/|\/$/g, '');
  const head = pattern.replace(/\/$/, '').includes('/') ? '' : '(?:.*/)?';
  const tail = pattern.endsWith('/') ? '/.*' : /[*?][^/]*$/.test(body) ? '' : '(?:/.*)?';
  const source = body.replace(/(^|\/)\*\*(?:\/|$)|\*+|\?|[.+^${}()|[\]\\]/g, (token, lead) => (lead !== undefined ? lead + (token.endsWith('/') ? '(?:.*/)?' : '.*') : token[0] === '*' ? '[^/]*' : token === '?' ? '[^/]' : `\\${token}`));
  return new RegExp(`^${head}${source}${tail}$`);
}

async function readCodeOwners(github, { owner, repo }, ref) {
  let data;
  try {
    ({ data } = await github.rest.repos.getContent({ owner, repo, path: 'CODEOWNERS', ref }));
  } catch (error) {
    if (error.status === 404) return [];
    throw error;
  }
  return parseCodeOwners(Buffer.from(data.content, 'base64').toString(), ownerLogin({ owner }));
}

function parseCodeOwners(text, repoOwner) {
  return text.split('\n')
    .map((line) => line.replace(/#.*/, '').trim())
    .filter(Boolean)
    .map((line) => line.split(/\s+/))
    .map(([pattern, ...owners]) => {
      const logins = owners.filter((handle) => /^@?[\w-]+$/.test(handle)).map((handle) => handle.replace(/^@/, '').toLowerCase());
      return { pattern: patternToRegExp(pattern), owners: logins.length < owners.length ? [...new Set([...logins, repoOwner])] : logins };
    });
}

function ownersOf(rules, path) {
  return rules.findLast(({ pattern }) => pattern.test(path))?.owners;
}

/** The latest review of each reviewer by lower-cased login, ignoring comment-only and pending reviews. */
const latestReviews = (reviews) => new Map(reviews.filter(({ state }) => !IGNORED_REVIEW_STATES.includes(state)).map((review) => [review.user.login.toLowerCase(), review]));

const isOwnerPr = (context, pr) => pr.user.login.toLowerCase() === ownerLogin(context.repo);

const isSafeBotPr = (pr) => Object.hasOwn(SAFE_BOT_BRANCHES, pr.user.login) && SAFE_BOT_BRANCHES[pr.user.login].includes(pr.head.ref);

/** The branch moves after `since`, oldest first, or undefined when no branch move set the current head. */
async function headMovesSince(github, pr, since) {
  if (!pr.head.repo) return undefined;
  const activities = (await github.paginate(github.rest.repos.listActivities, { owner: pr.head.repo.owner.login, repo: pr.head.repo.name, ref: pr.head.ref, per_page: 100 }))
    .toSorted((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  if (!BRANCH_MOVES.includes(activities.findLast(({ after }) => after === pr.head.sha)?.activity_type)) return undefined;
  return activities.filter(({ activity_type, timestamp }) => BRANCH_MOVES.includes(activity_type) && Date.parse(timestamp) >= Date.parse(since));
}

/** The lines `old` has that `current` lost, as [filename, line] pairs, or undefined when `current` is not an ordered subset of `old`. */
function droppedLines(old, current) {
  if ([...current.files.keys()].some((key) => !old.files.has(key))) return undefined;
  const dropped = [];
  for (const [key, { filename, lines }] of old.files) {
    let next = 0;
    for (const line of current.files.get(key)?.lines ?? []) {
      const found = lines.indexOf(line, next);
      if (found < 0) return undefined;
      dropped.push(...lines.slice(next, found).map((droppedLine) => [filename, droppedLine]));
      next = found + 1;
    }
    dropped.push(...lines.slice(next).map((droppedLine) => [filename, droppedLine]));
  }
  return dropped;
}

/** Whether the base branch changes between the two merge-bases added or removed each dropped line, counting repeats. */
async function baseExplains(github, context, old, current, dropped) {
  if (old.mergeBase === current.mergeBase) return false;
  const base = await compareFiles(github, context, `${old.mergeBase}...${current.mergeBase}`);
  if (!base) return false;
  const baseLines = new Map();
  for (const entry of base.files.flatMap((file) => changedLines(file).map((line) => JSON.stringify([file.filename, line])))) baseLines.set(entry, (baseLines.get(entry) ?? 0) + 1);
  const unused = (entry) => {
    const key = JSON.stringify(entry);
    return baseLines.get(key) > 0 && baseLines.set(key, baseLines.get(key) - 1);
  };
  return dropped.every(unused);
}

/** Whether every move left the PR diff against the base branch as an ordered subset of the previous diff, where the base branch changes the push rebased onto already added or removed each dropped line, counting repeats. */
async function diffKept(github, context, pr, moves) {
  const diffs = new Map();
  const diffAt = (sha) => diffs.get(sha) ?? diffs.set(sha, prDiff(github, context, pr, sha)).get(sha);
  for (const { before, after } of moves) {
    const [old, current] = await Promise.all([diffAt(before), diffAt(after)]);
    if (old === undefined || current === undefined) return false;
    const dropped = droppedLines(old, current);
    if (dropped === undefined) return false;
    if (dropped.length && !(await baseExplains(github, context, old, current, dropped))) return false;
  }
  return true;
}

const changedLines = ({ patch, sha }) => patch?.split('\n').filter((line) => /^([-+]|@@)/.test(line)).map((line) => (line.startsWith('@@') ? '@@' : line)) ?? [sha];

/** The merge-base and files of a comparison, or undefined when unreadable. */
async function compareFiles(github, context, basehead) {
  let mergeBase;
  try {
    const files = await github.paginate(github.rest.repos.compareCommitsWithBasehead, { ...context.repo, basehead, per_page: 100 }, ({ data }) => {
      mergeBase = data.merge_base_commit?.sha;
      return data.files ?? [];
    });
    return files.length < COMPARE_FILE_LIMIT ? { mergeBase, files } : undefined;
  } catch (error) {
    if (error.status) return undefined;
    throw error;
  }
}

/** The PR diff from the merge-base of the base branch and `sha`: per file, its added and removed patch lines in order, or undefined when unreadable. */
async function prDiff(github, context, pr, sha) {
  const compared = await compareFiles(github, context, `${pr.base.ref}...${sha}`);
  return compared && {
    mergeBase: compared.mergeBase,
    files: new Map(compared.files.map((file) => [JSON.stringify([file.filename, file.previous_filename, file.status]), { filename: file.filename, lines: changedLines(file) }])),
  };
}

const isOwnerApproval = ({ body }) => body?.trim().toLowerCase() === APPROVAL_COMMENT;

/** Whether no branch move since `since` changed the PR diff. */
async function approvalHolds({ github, context, pr }, since) {
  const moves = await headMovesSince(github, pr, since);
  return moves !== undefined && (!moves.length || diffKept(github, context, pr, moves));
}

/** Whether the PR diff at the head kept the diff at the reviewed commit, as a push must for `diffKept`. */
const reviewHolds = ({ github, context, pr }, review) => review.commit_id === pr.head.sha || diffKept(github, context, pr, [{ before: review.commit_id, after: pr.head.sha }]);

/** Whether the repo owner's latest approval still holds: an approval comment on their own PR, or an approving latest review on another author's PR. */
async function ownerApproved({ github, context, pr, comments, reviews }) {
  if (!isOwnerPr(context, pr)) {
    const review = latestReviews(await reviews()).get(ownerLogin(context.repo));
    return review?.state === 'APPROVED' && reviewHolds({ github, context, pr }, review);
  }
  const approval = (await comments()).findLast((comment) => comment.user.login.toLowerCase() === ownerLogin(context.repo) && isOwnerApproval(comment));
  return Boolean(approval) && approvalHolds({ github, context, pr }, approval.created_at);
}

/** Whether a collaborator with write access, other than the author and the repo owner, approved by review or comment. */
async function otherApproved({ github, context, pr, comments, reviews }) {
  const excluded = [pr.user.login.toLowerCase(), ownerLogin(context.repo)];
  const approvals = [...latestReviews(await reviews()).values()].filter(({ state }) => state === 'APPROVED').map((review) => [review.user.login.toLowerCase(), () => reviewHolds({ github, context, pr }, review)]);
  approvals.push(...(await comments()).filter((comment) => isOwnerApproval(comment) && comment.user.type !== 'Bot').map(({ user, created_at }) => [user.login.toLowerCase(), () => approvalHolds({ github, context, pr }, created_at)]));
  for (const [username, holds] of approvals.filter(([login]) => !excluded.includes(login))) {
    try {
      const { data } = await github.rest.repos.getCollaboratorPermissionLevel({ ...context.repo, username });
      if (WRITE_PERMISSIONS.includes(data.permission) && (await holds())) return true;
    } catch (error) {
      if (error.status !== 404) throw error;
    }
  }
  return false;
}

/** Whether Copilot's latest review of the repo owner's own PR approved its head commit. The owner may add review:agent to their own PR, so the approval stands in for that label. */
async function copilotApprovedOwnerPr({ github, context, pr }) {
  if (!isOwnerPr(context, pr)) return false;
  const reviews = await github.paginate(github.rest.pulls.listReviews, { ...context.repo, pull_number: pr.number, per_page: 100 });
  const latest = reviews.filter(isCopilotReview).at(-1);
  return latest?.state === 'APPROVED' && latest.commit_id === pr.head.sha;
}

/** The tier labels on the PR, where one the repo owner did not add last counts as review:non-owner, except review:agent on the owner's PR that Copilot approved, or a label the repo owner's still-holding approving review came after. A Copilot-approved owner PR without a tier label gets review:agent. */
async function ownerTierLabels({ github, context, core, pr, reviews, ownerApproval }) {
  const names = (pr.labels ?? []).map(({ name }) => name);
  const agent = TIERS['review:agent'].label;
  if (!names.some((name) => Object.hasOwn(TIERS, name))) {
    if (!(await copilotApprovedOwnerPr({ github, context, pr }))) return names;
    await syncLabel({ github, core, target: { ...context.repo, issue_number: pr.number }, names, label: agent, active: true });
    return [...names, agent.name];
  }
  const events = await github.paginate(github.rest.issues.listEvents, { ...context.repo, issue_number: pr.number, per_page: 100 });
  const lastLabeled = (name) => events.findLast((event) => event.event === 'labeled' && event.label.name === name);
  const addedByOwner = (name) => lastLabeled(name)?.actor?.login.toLowerCase() === ownerLogin(context.repo);
  const copilotAgent = names.includes(agent.name) && !addedByOwner(agent.name) && (await copilotApprovedOwnerPr({ github, context, pr }));
  const approvedAfter = async (name) => {
    const review = latestReviews(await reviews()).get(ownerLogin(context.repo));
    return review?.state === 'APPROVED' && Date.parse(review.submitted_at) > Date.parse(lastLabeled(name)?.created_at) && ownerApproval();
  };
  const owned = async (name) => !Object.hasOwn(TIERS, name) || addedByOwner(name) || (copilotAgent && name === agent.name) || (await approvedAfter(name));
  return Promise.all(names.map(async (name) => ((await owned(name)) ? name : 'review:non-owner')));
}

/** Returns [state, description, owners to ask, logins that reviewed]: the review owners when the tier requests them, and the repo owner when the tier needs their approval on another author's PR. The repo owner did not review unless they requested changes or their approval still holds. */
async function evaluate({ github, context, core, pr }) {
  if (isSafeBotPr(pr)) {
    return ['success', 'Bot PR needs no code owner review', []];
  }
  let loadedComments, loadedReviews;
  const comments = () => (loadedComments ??= github.paginate(github.rest.issues.listComments, { ...context.repo, issue_number: pr.number, per_page: 100 }));
  const reviews = async () => (loadedReviews ??= (await github.paginate(github.rest.pulls.listReviews, { ...context.repo, pull_number: pr.number, per_page: 100 })).filter((review) => !isCopilotReview(review)));
  let ownerResult;
  const approvals = { owner: () => (ownerResult ??= ownerApproved({ github, context, pr, comments, reviews })), other: () => otherApproved({ github, context, pr, comments, reviews }) };
  const { state, description, tier } = await tierResult(await ownerTierLabels({ github, context, core, pr, reviews, ownerApproval: approvals.owner }), approvals, !isOwnerPr(context, pr));
  if (tier?.assignOwner) await assignOwner({ github, context, core, pr });
  const repoOwner = ownerLogin(context.repo);
  const askOwner = Boolean(tier?.owner) && !isOwnerPr(context, pr);
  const reviewed = async () => {
    const logins = new Set((await reviews()).map(({ user }) => user.login.toLowerCase()));
    const ownerReview = latestReviews(await reviews()).get(repoOwner);
    if (askOwner && ownerReview?.state !== 'CHANGES_REQUESTED' && !(await approvals.owner())) logins.delete(repoOwner);
    return logins;
  };
  if (!tier?.requestOwners) {
    await unrequestOwners({ github, context, pr, keep: askOwner ? [repoOwner] : [] });
    return [state, description, askOwner ? [repoOwner] : [], askOwner ? await reviewed() : undefined];
  }
  const files = await github.paginate(github.rest.pulls.listFiles, { ...context.repo, pull_number: pr.number, per_page: 100 });
  const extraRules = parseCodeOwners(process.env.REVIEW_OWNERS ?? '', repoOwner);
  const excluded = [pr.user.login.toLowerCase(), repoOwner];
  const owners = [...new Set(files.flatMap(({ filename, previous_filename }) => [filename, previous_filename].filter(Boolean)).flatMap((path) => ownersOf(extraRules, path) ?? []))].filter((login) => !excluded.includes(login));
  return [state, description, askOwner ? [...owners, repoOwner] : owners, await reviewed()];
}

/** Assigns the repo owner to a PR they authored, unless already assigned. A failure only warns, so the tier status is still set. */
async function assignOwner({ github, context, core, pr }) {
  const owner = ownerLogin(context.repo);
  if (!isOwnerPr(context, pr) || (pr.assignees ?? []).some(({ login }) => login.toLowerCase() === owner)) return;
  try {
    await github.rest.issues.addAssignees({ ...context.repo, issue_number: pr.number, assignees: [pr.user.login] });
  } catch (error) {
    core.warning(`Failed to assign owner to #${pr.number}: ${error.message}`);
  }
}

function minReviews(labels) {
  const counts = labels.map(({ name }) => /^min-reviews:([12])$/.exec(name)?.[1]).filter(Boolean).map(Number);
  return counts.length ? Math.max(...counts) : 0;
}

async function evaluateMinReviews({ github, context, pr }) {
  const needed = minReviews(pr.labels ?? []);
  if (needed === 0) {
    return null;
  }
  const reviews = (await github.paginate(github.rest.pulls.listReviews, { ...context.repo, pull_number: pr.number, per_page: 100 })).filter((review) => !isCopilotReview(review));
  const author = pr.user.login.toLowerCase();
  const approvals = [...latestReviews(reviews)].filter(([login, { state }]) => login !== author && state === 'APPROVED').length;
  return approvals >= needed ? null : ['pending', `Needs ${needed} approval${needed > 1 ? 's' : ''} (${approvals} so far)`];
}

async function requestOwners({ github, context, pr, owners, reviewed }) {
  if (pr.draft || !owners.length) {
    return;
  }
  const requested = new Set((pr.requested_reviewers ?? []).map(({ login }) => login.toLowerCase()));
  const reviewers = owners.filter((login) => !requested.has(login) && !reviewed.has(login));
  if (reviewers.length) {
    await github.rest.pulls.requestReviewers({ ...context.repo, pull_number: pr.number, reviewers });
  }
}

/** Removes the pending review requests of the owners, except the logins in `keep`. */
async function unrequestOwners({ github, context, pr, keep }) {
  const requested = (pr.requested_reviewers ?? []).map(({ login }) => login);
  if (!requested.length) {
    return;
  }
  const repoOwner = ownerLogin(context.repo);
  const files = await github.paginate(github.rest.pulls.listFiles, { ...context.repo, pull_number: pr.number, per_page: 100 });
  const paths = files.flatMap(({ filename, previous_filename }) => [filename, previous_filename].filter(Boolean));
  const ruleSets = [parseCodeOwners(process.env.REVIEW_OWNERS ?? '', repoOwner), await readCodeOwners(github, context.repo, pr.base.ref)];
  const owners = new Set([repoOwner, ...paths.flatMap((path) => ruleSets.flatMap((rules) => ownersOf(rules, path) ?? []))]);
  const reviewers = requested.filter((login) => owners.has(login.toLowerCase()) && !keep.includes(login.toLowerCase()));
  if (reviewers.length) {
    await github.rest.pulls.removeRequestedReviewers({ ...context.repo, pull_number: pr.number, reviewers });
  }
}

async function gate({ github, context, core, delay }) {
  const pr = await findPullRequest(github, context);
  if (!pr) {
    return;
  }
  let result;
  try {
    const hold = isSafeBotPr(pr) ? [] : await copilotHold({ github, context, pr, delay, setPending: (description) => setStatus(github, context, pr, 'pending', description) });
    if (hold?.length) {
      await setStatus(github, context, pr, ...hold);
    }
    if (!hold || hold.length) {
      return;
    }
    result = await setReviewStatus({ github, context, core, pr });
  } catch (error) {
    await setStatus(github, context, pr, 'error', 'Code owner review check failed to run');
    throw error;
  }
  const [state, description] = result;
  await syncPendingLabel({ github, context, core, pr, state, description });
  if (state === 'pending') {
    await requestOwners({ github, context, pr, owners: result[2], reviewed: result[3] });
  }
}

async function syncPendingLabel({ github, context, core, pr, state, description }) {
  const { data: current } = await github.rest.pulls.get({ ...context.repo, pull_number: pr.number });
  if (current.head.sha !== pr.head.sha) {
    return false;
  }
  const names = current.labels.map(({ name }) => name);
  const pending = state === 'pending';
  const active = pending && description !== NEEDS_TIER_LABEL;
  if (pending && !names.includes(PENDING_APPROVAL_LABEL.name)) {
    for (const { label } of Object.values(TIERS)) await ensureLabel(github, core, context.repo, label);
  }
  await syncLabel({ github, core, target: { ...context.repo, issue_number: pr.number }, names, label: PENDING_APPROVAL_LABEL, active });
  return true;
}

async function setReviewStatus({ github, context, core, pr }) {
  const result = await evaluate({ github, context, core, pr });
  const status = (result[0] === 'success' ? await evaluateMinReviews({ github, context, pr }) : null) ?? result.slice(0, 2);
  await setStatus(github, context, pr, ...status);
  return [...status, result[2], result[3]];
}

async function recover({ github, context, core }) {
  const prs = await github.paginate(github.rest.pulls.list, { ...context.repo, state: 'open', per_page: 100 });
  for (const pr of prs) {
    if (pr.draft) {
      continue;
    }
    try {
      const { data: { statuses } } = await github.rest.repos.getCombinedStatusForRef({ ...context.repo, ref: pr.head.sha });
      const status = statuses.find(({ context }) => context === STATUS_CONTEXT);
      if (await copilotWaitAnswered({ github, context, pr, status })) {
        const [state, description, owners, reviewed] = await setReviewStatus({ github, context, core, pr });
        if ((await syncPendingLabel({ github, context, core, pr, state, description })) && state === 'pending') {
          await requestOwners({ github, context, pr, owners, reviewed });
        }
      }
    } catch (error) {
      core.warning(`Failed to refresh ${STATUS_CONTEXT} on #${pr.number}: ${error.message}`);
    }
  }
}

module.exports = { gate, setStatus, recover };
