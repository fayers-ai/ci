const { findPullRequest, CODEOWNER_REVIEW_CONTEXT: STATUS_CONTEXT } = require('./sync-project-status.js');
const { copilotHold, isCopilotReview, isContributorPr, contributorWait, copilotWaitOver, isOwnerPr, copilotApprovedOwnerPr, demoteHumanTier, localReviewed } = require('./copilot-review.js');
const { adrTierLabels } = require('./adr/tier.js'), { withAgentApproved } = require('./agent/approved.js');
const { syncLabel, labelledByBot, ensureLabel, PENDING_APPROVAL_LABEL } = require('./label-pr.js');
const { fetchHasUnresolvedThreads } = require('./threads/threads.js');
const { APPROVAL_COMMENT, ownerLogin, TIERS, NEEDS_TIER_LABEL, tierResult } = require('./tiers.js');
const { RELEASE_BRANCH, SHARED_FILES_BRANCH, RENOVATE_SAFE_BRANCHES } = require('../../scripts/constants.js');
const { apps } = require('../../repos.json');

const SAFE_BOT_BRANCHES = {
  'renovate[bot]': RENOVATE_SAFE_BRANCHES,
  ...Object.fromEntries(apps.map((app) => [`${app}[bot]`, [SHARED_FILES_BRANCH, RELEASE_BRANCH]])),
};
const IGNORED_REVIEW_STATES = ['COMMENTED', 'PENDING'];
const WRITE_PERMISSIONS = ['admin', 'write'];
const BRANCH_MOVES = ['push', 'force_push', 'branch_creation', 'pr_merge', 'merge_queue_merge'];
const MOVE_LIMIT = 100;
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

const isSafeBotPr = (pr) => Object.hasOwn(SAFE_BOT_BRANCHES, pr.user.login) && SAFE_BOT_BRANCHES[pr.user.login].includes(pr.head.ref);

/** The newest branch moves that chain each move's after to the next move's before up to the head, oldest first, and whether they are the whole branch history, or undefined when unreadable or no move set the head. */
async function headChain(github, pr) {
  if (!pr.head.repo) return undefined;
  let data;
  try {
    ({ data } = await github.rest.repos.listActivities({ owner: pr.head.repo.owner.login, repo: pr.head.repo.name, ref: pr.head.ref, per_page: MOVE_LIMIT }));
  } catch (error) {
    if (error.status) return undefined;
    throw error;
  }
  const chain = [];
  for (const activity of data.toSorted((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))) {
    if (!BRANCH_MOVES.includes(activity.activity_type) || activity.after !== (chain.at(-1)?.before ?? pr.head.sha)) break;
    chain.push(activity);
  }
  return chain.length ? { moves: chain.reverse(), whole: chain.length === data.length && data.length < MOVE_LIMIT } : undefined;
}

/** The branch moves after `since`, oldest first, or undefined when the chained moves do not reach back to `since`. */
async function headMovesSince(github, pr, since) {
  const chain = await headChain(github, pr);
  const moves = chain?.moves.filter(({ timestamp }) => Date.parse(timestamp) >= Date.parse(since));
  return moves && (chain.whole || moves.length < chain.moves.length) ? moves : undefined;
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
  return dropped.filter(([, line]) => /^[-+]/.test(line)).every(unused);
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

/** The changed lines of a file patch, with hunk headers stripped of their line numbers and section headings, and with `context` also its context lines and no-newline markers. */
const changedLines = ({ patch, sha }, context = false) => patch?.split('\n').filter((line) => (context ? /^([-+ \\]|@@)/ : /^([-+]|@@)/).test(line)).map((line) => line.replace(/^@@ [^@]*@@.*/, '@@')) ?? [sha];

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
    files: new Map(compared.files.map((file) => [JSON.stringify([file.filename, file.previous_filename, file.status]), { filename: file.filename, lines: changedLines(file, true) }])),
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

/** Whether the repo owner's latest review approves and still holds. */
async function ownerReviewHolds({ github, context, pr, reviews }) {
  const review = latestReviews(await reviews()).get(ownerLogin(context.repo));
  return review?.state === 'APPROVED' && reviewHolds({ github, context, pr }, review);
}

/** Whether Copilot's latest review that is not a comment approved the PR and still holds, on a PR from a person other than the repo owner, or on the owner's own PR when `ownerSelf` counts. */
async function copilotApproved({ github, context, pr, allReviews }, ownerSelf) {
  if (!isContributorPr(context, pr) && !(ownerSelf && isOwnerPr(context, pr))) return false;
  const latest = (await allReviews()).filter((review) => isCopilotReview(review) && !IGNORED_REVIEW_STATES.includes(review.state)).at(-1);
  return latest?.state === 'APPROVED' && reviewHolds({ github, context, pr }, latest);
}

/** Whether `username` is an active member of the REVIEW_TEAM team. Reading it needs the token to have the organization's members read permission. */
async function teamMember({ teamClient, context }, username) {
  try {
    const { data } = await teamClient.rest.teams.getMembershipForUserInOrg({ org: context.repo.owner, team_slug: process.env.REVIEW_TEAM, username });
    return data.state === 'active';
  } catch (error) {
    if (error.status === 404) return false;
    throw error;
  }
}

/** Whether a collaborator outside `excluded` approved by a latest review or an `approved` comment that still holds, or Copilot approved as `copilotApproved` allows. The repo owner's comment counts only on their own PR, and every other approver needs write access. With `team` and a REVIEW_TEAM set, only a team member's approval counts, and Copilot's does not. */
async function approved({ github, teamClient, context, pr, comments, reviews, allReviews }, excluded, { ownerSelf, team, ownerOnly }) {
  const byTeam = team && Boolean(process.env.REVIEW_TEAM);
  if (!byTeam && !ownerOnly && (await copilotApproved({ github, context, pr, allReviews }, ownerSelf))) return true;
  const owner = ownerLogin(context.repo);
  const approvals = [...latestReviews(await reviews()).values()].filter(({ state }) => state === 'APPROVED').map((review) => [review.user.login.toLowerCase(), () => reviewHolds({ github, context, pr }, review)]);
  approvals.push(...(await comments()).filter((comment) => isOwnerApproval(comment) && comment.user.type !== 'Bot').map(({ user, created_at }) => [user.login.toLowerCase(), () => approvalHolds({ github, context, pr }, created_at)]).filter(([login]) => login !== owner || isOwnerPr(context, pr)));
  for (const [username, holds] of approvals.filter(([login]) => !excluded.includes(login) && (!ownerOnly || login === owner))) {
    try {
      const permitted = byTeam ? await teamMember({ teamClient, context }, username) : username === owner || WRITE_PERMISSIONS.includes((await github.rest.repos.getCollaboratorPermissionLevel({ ...context.repo, username })).data.permission);
      if (permitted && (await holds())) return true;
    } catch (error) {
      if (error.status !== 404) throw error;
    }
  }
  return false;
}

/** The tier labels on the PR. review:agent counts as review:maintainers unless the repo owner added it last, the owner's still-holding approving review came after it, or Copilot approved the owner's PR, and automation then adds review:maintainers. In those cases it counts as review:human while the head has no local-review success. A Copilot-approved owner PR without a tier label gets review:agent, and one with review:human moves to review:agent. */
async function ownerTierLabels({ github, context, core, pr, reviews }) {
  const names = (pr.labels ?? []).map(({ name }) => name);
  const target = { ...context.repo, issue_number: pr.number };
  const [agent, maintainers] = [TIERS['review:agent'].label, TIERS['review:maintainers'].label];
  const adr = await adrTierLabels({ github, context, core, pr, names });
  if (adr) return adr;
  const demoted = await demoteHumanTier({ github, context, core, pr, names, target });
  if (demoted) return demoted;
  if (!names.some((name) => Object.hasOwn(TIERS, name))) {
    if (!(await copilotApprovedOwnerPr({ github, context, pr }))) return names;
    await syncLabel({ github, core, target, names, label: agent, active: true });
    return [...names, agent.name];
  }
  if (!names.includes(agent.name)) return names;
  const events = await github.paginate(github.rest.issues.listEvents, { ...context.repo, issue_number: pr.number, per_page: 100 });
  const labeled = events.findLast((event) => event.event === 'labeled' && event.label.name === agent.name);
  const ownerReview = latestReviews(await reviews()).get(ownerLogin(context.repo));
  const owned = labeled?.actor?.login.toLowerCase() === ownerLogin(context.repo)
    || (ownerReview?.state === 'APPROVED' && Date.parse(ownerReview.submitted_at) > Date.parse(labeled?.created_at) && (await ownerReviewHolds({ github, context, pr, reviews })))
    || (await copilotApprovedOwnerPr({ github, context, pr }));
  if (owned && !(await localReviewed({ github, context, pr, kept: true }))) return names.map((name) => (name === agent.name ? TIERS['review:human'].label.name : name));
  const removed = owned && names.includes(maintainers.name) && (await labelledByBot(github, target, maintainers.name));
  await syncLabel({ github, core, target, names, label: maintainers, active: !owned });
  return removed ? names.filter((name) => name !== maintainers.name) : [...new Set([...names, ...(owned ? [] : [maintainers.name])])];
}

/** Logins that reviewed. The repo owner counts only when they requested changes or their approval still holds, or when the tier does not ask them. */
async function reviewedLogins({ github, context, pr, reviews, repoOwner, askOwner }) {
  const logins = new Set((await reviews()).map(({ user }) => user.login.toLowerCase()));
  const ownerReview = latestReviews(await reviews()).get(repoOwner);
  if (askOwner && ownerReview?.state !== 'CHANGES_REQUESTED' && !(await ownerReviewHolds({ github, context, pr, reviews }))) logins.delete(repoOwner);
  return logins;
}

const wantsTeam = (tier, askOwner) => (tier.team || askOwner) && Boolean(process.env.REVIEW_TEAM);

/** Returns [state, description, owners to ask, logins that reviewed, whether the tier asks the review team]: the review owners when the tier requests them, the repo owner when the tier needs their approval on another author's PR, and only the team on review:maintainers or another author's PR when REVIEW_TEAM is set. The repo owner did not review unless they requested changes or their approval still holds. */
async function evaluate({ github, teamClient = github, context, core, pr }) {
  if (isSafeBotPr(pr)) {
    return ['success', 'Bot PR needs no code owner review', []];
  }
  let loadedComments, loadedReviews;
  const comments = () => (loadedComments ??= github.paginate(github.rest.issues.listComments, { ...context.repo, issue_number: pr.number, per_page: 100 }));
  const allReviews = () => (loadedReviews ??= github.paginate(github.rest.pulls.listReviews, { ...context.repo, pull_number: pr.number, per_page: 100 }));
  const reviews = async () => (await allReviews()).filter((review) => !isCopilotReview(review));
  const ownerPr = isOwnerPr(context, pr);
  const { state, description, tier } = await tierResult(await withAgentApproved({ github, context, core, pr }, await ownerTierLabels({ github, context, core, pr, reviews })), (needed) => approved({ github, teamClient, context, pr, comments, reviews, allReviews }, needed.ownerSelf && ownerPr ? [] : [pr.user.login.toLowerCase()], needed), ownerPr);
  const selfApproves = Boolean(tier?.ownerSelf) && ownerPr;
  if (selfApproves) await (state === 'pending' ? assignOwner : unassignOwner)({ github, context, core, pr });
  const repoOwner = ownerLogin(context.repo);
  const askOwner = Boolean(tier?.human) && !ownerPr;
  const reviewed = () => reviewedLogins({ github, context, pr, reviews, repoOwner, askOwner });
  if (!tier?.human || selfApproves) {
    await syncTeam({ teamClient, context, core, pr, wanted: false });
    await unrequestOwners({ github, context, core, pr, keep: [] });
    return [state, description, [], undefined, false];
  }
  const wait = askOwner && state === 'pending' && (await contributorWait({ github, context, pr, reviews: await allReviews() }));
  const askTeam = wantsTeam(tier, askOwner);
  if (wait || askTeam) return [state, wait || description, [], await reviewed(), askTeam];
  const files = await github.paginate(github.rest.pulls.listFiles, { ...context.repo, pull_number: pr.number, per_page: 100 });
  const extraRules = parseCodeOwners(process.env.REVIEW_OWNERS ?? '', repoOwner);
  const excluded = [pr.user.login.toLowerCase(), repoOwner];
  const owners = [...new Set(files.flatMap(({ filename, previous_filename }) => [filename, previous_filename].filter(Boolean)).flatMap((path) => ownersOf(extraRules, path) ?? []))].filter((login) => !excluded.includes(login));
  return [state, description, askOwner ? [...owners, repoOwner] : owners, await reviewed(), tier.team];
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

async function unassignOwner({ github, context, core, pr }) {
  const owner = ownerLogin(context.repo);
  if (!(pr.assignees ?? []).some(({ login }) => login.toLowerCase() === owner)) return;
  try {
    await github.rest.issues.removeAssignees({ ...context.repo, issue_number: pr.number, assignees: [pr.user.login] });
  } catch (error) {
    core.warning(`Failed to unassign owner from #${pr.number}: ${error.message}`);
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

/** Asks the REVIEW_TEAM team while `wanted` on a ready PR, and drops its pending request otherwise. A failure only warns. */
async function syncTeam({ teamClient, context, core, pr, wanted }) {
  const team = process.env.REVIEW_TEAM;
  if (wanted !== undefined) wanted &&= !pr.draft;
  if (!team || wanted === undefined || wanted === (pr.requested_teams ?? []).some(({ slug }) => slug === team)) return;
  try {
    await teamClient.rest.pulls[wanted ? 'requestReviewers' : 'removeRequestedReviewers']({ ...context.repo, pull_number: pr.number, reviewers: [], team_reviewers: [team] });
    pr.requested_teams = wanted ? [...(pr.requested_teams ?? []), { slug: team }] : pr.requested_teams.filter(({ slug }) => slug !== team);
  } catch (error) {
    core.warning(`Failed to update the ${team} review request on #${pr.number}: ${error.message}`);
  }
}

/** Removes the pending review requests of the owners, except the logins in `keep`. A failure only warns. */
async function unrequestOwners({ github, context, core, pr, keep }) {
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
  try {
    if (reviewers.length) await github.rest.pulls.removeRequestedReviewers({ ...context.repo, pull_number: pr.number, reviewers });
  } catch (error) {
    core.warning(`Failed to drop the review requests on #${pr.number}: ${error.message}`);
  }
}

async function gate({ github, context, core, delay, teamClient = github }) {
  const found = await findPullRequest(github, context);
  if (!found) return;
  const { data: pr } = await github.rest.pulls.get({ ...context.repo, pull_number: found.number });
  let result;
  try {
    const hold = isSafeBotPr(pr) ? [] : await copilotHold({ github, context, pr, delay, setPending: (description) => setStatus(github, context, pr, 'pending', description) });
    if (hold?.length) {
      await setStatus(github, context, pr, ...hold);
      if (process.env.REVIEW_TEAM) {
        const [state, , , reviewed, askTeam] = await evaluate({ github, teamClient, context, core, pr });
        await syncTeam({ teamClient, context, core, pr, wanted: teamWanted({ pr, state, reviewed, askTeam }) });
      }
    }
    if (pr.draft) await syncTeam({ teamClient, context, core, pr, wanted: false });
    if (!hold || hold.length) {
      return;
    }
    result = await setReviewStatus({ github, teamClient, context, core, pr });
  } catch (error) {
    await setStatus(github, context, pr, 'error', 'Code owner review check failed to run');
    throw error;
  }
  const [state, description] = result;
  if (await syncPendingLabel({ github, context, core, pr, state, description })) {
    await syncRequests({ github, context, core, pr, state, owners: result[2], reviewed: result[3], askTeam: result[4], teamClient });
  }
}

const teamWanted = ({ pr, state, reviewed, askTeam }) => askTeam === undefined ? undefined : askTeam && state === 'pending' && ![...(reviewed ?? [])].some((login) => login !== pr.user.login.toLowerCase());

/** Asks the owners while the status is pending, and drops the requests of owners who have not reviewed once it passes. Asks the review team while a tier that asks it is pending and no one but the author reviewed. */
async function syncRequests({ github, context, core, pr, state, owners, reviewed, askTeam, teamClient = github }) {
  await syncTeam({ teamClient, context, core, pr, wanted: teamWanted({ pr, state, reviewed, askTeam }) });
  if (state === 'pending') {
    await requestOwners({ github, context, pr, owners, reviewed });
  } else if (state === 'success' && reviewed) {
    await unrequestOwners({ github, context, core, pr, keep: [...reviewed] });
  }
}

async function syncPendingLabel({ github, context, core, pr, state, description }) {
  const { data: current } = await github.rest.pulls.get({ ...context.repo, pull_number: pr.number });
  if (current.head.sha !== pr.head.sha) {
    return false;
  }
  const names = current.labels.map(({ name }) => name);
  const pending = state === 'pending';
  const active = pending && description !== NEEDS_TIER_LABEL && !await fetchHasUnresolvedThreads(github, context.repo, pr.number);
  if (pending && !names.includes(PENDING_APPROVAL_LABEL.name)) {
    for (const { label } of Object.values(TIERS)) await ensureLabel(github, core, context.repo, label);
  }
  await syncLabel({ github, core, target: { ...context.repo, issue_number: pr.number }, names, label: PENDING_APPROVAL_LABEL, active });
  return true;
}

async function setReviewStatus({ github, teamClient, context, core, pr }) {
  const result = await evaluate({ github, teamClient, context, core, pr });
  const status = (result[0] === 'success' ? await evaluateMinReviews({ github, context, pr }) : null) ?? result.slice(0, 2);
  await setStatus(github, context, pr, ...status);
  return [...status, ...result.slice(2)];
}

async function recover({ github, context, core, teamClient = github }) {
  const prs = await github.paginate(github.rest.pulls.list, { ...context.repo, state: 'open', per_page: 100 });
  for (const pr of prs) {
    if (pr.draft) {
      continue;
    }
    try {
      await withAgentApproved({ github, context, core, pr }, pr.labels.map(({ name }) => name));
      const { data: { statuses } } = await github.rest.repos.getCombinedStatusForRef({ ...context.repo, ref: pr.head.sha });
      const status = statuses.find(({ context }) => context === STATUS_CONTEXT);
      if (await copilotWaitOver({ github, context, pr, status })) {
        const [state, description, owners, reviewed, askTeam] = await setReviewStatus({ github, teamClient, context, core, pr });
        if (await syncPendingLabel({ github, context, core, pr, state, description })) {
          await syncRequests({ github, context, core, pr, state, owners, reviewed, askTeam, teamClient });
        }
      }
    } catch (error) {
      core.warning(`Failed to refresh ${STATUS_CONTEXT} on #${pr.number}: ${error.message}`);
    }
  }
}

module.exports = { gate, setStatus, recover, headChain, diffKept };
