const { RELEASE_BRANCH_PREFIX } = require('../../scripts/constants.js');
const { TIERS } = require('./tiers.js');
const { THREADS_FIELDS, hasUnresolvedThreads } = require('./threads/threads.js');

// Re-derive these IDs with: gh project field-list 1 --owner fayers-ai --format json
const PROJECT_ID = 'PVT_kwDOFaWrSc4Bt8Y6';
const STATUS_FIELD_ID = 'PVTSSF_lADOFaWrSc4Bt8Y6zhsDQ8w';
const START_DATE_FIELD_ID = 'PVTF_lADOFaWrSc4Bt8Y6zhtn3tI';
const TARGET_DATE_FIELD_ID = 'PVTF_lADOFaWrSc4Bt8Y6zhtn3tM';
// Org issue fields of the same names. Re-derive these IDs with: gh api graphql -f query='{organization(login:"fayers-ai"){issueFields(first:20){nodes{... on IssueFieldDate{databaseId name}}}}}'
const ISSUE_START_DATE_FIELD_ID = 50651159;
const ISSUE_TARGET_DATE_FIELD_ID = 50651160;
const STATUS_OPTION = {
  IN_PROGRESS: '47fc9ee4',
  REVIEW: '432b1b61',
  APPROVED: 'c6f50cd1',
  IN_QUEUE: '8fd4072b',
  DONE: '98236657',
};

const REVIEWS = 'latestOpinionatedReviews(first: 50) { nodes { state authorCanPushToRepository } }';
const CODEOWNER_REVIEW_CONTEXT = 'codeowner-review';

function isBlocked(pr) {
  return pr.reviewDecision === 'CHANGES_REQUESTED';
}

function writerReviews(pr) {
  return (pr.latestOpinionatedReviews?.nodes ?? []).filter(({ authorCanPushToRepository }) => authorCanPushToRepository);
}

function changesRequested(pr, reviews) {
  return isBlocked(pr) || reviews.some(({ state }) => state === 'CHANGES_REQUESTED');
}

async function hasReviewRequirements(github, repo, sha) {
  const { data: { statuses } } = await github.rest.repos.getCombinedStatusForRef({ ...repo, ref: sha });
  return statuses.some(({ context, state }) => context === CODEOWNER_REVIEW_CONTEXT && state === 'success');
}

/** Whether the codeowner-review status on `sha` shows a human approval, at the review:human or review:maintainers tier. */
async function hasOwnerApproval(github, repo, sha) {
  const { data: { statuses } } = await github.rest.repos.getCombinedStatusForRef({ ...repo, ref: sha });
  const met = ['review:human', 'review:maintainers'].map((name) => `Review tier ${TIERS[name].label.name} met`);
  return statuses.some(({ context, state, description }) => context === CODEOWNER_REVIEW_CONTEXT && state === 'success' && met.includes(description));
}

function isApproved(pr, requirementsMet) {
  const states = (pr.latestOpinionatedReviews?.nodes ?? []).map(({ state }) => state);
  return requirementsMet && !states.includes('CHANGES_REQUESTED');
}

function resolveStatus(pr, requirementsMet, threadsBypassed = false) {
  if (pr.state !== 'OPEN') {
    return STATUS_OPTION.DONE;
  }
  if (pr.isInMergeQueue) {
    return STATUS_OPTION.IN_QUEUE;
  }
  if (pr.isDraft || (hasUnresolvedThreads(pr) && !threadsBypassed)) {
    return STATUS_OPTION.IN_PROGRESS;
  }
  return isApproved(pr, requirementsMet) ? STATUS_OPTION.APPROVED : STATUS_OPTION.REVIEW;
}

const DATE_VALUE = '{ ... on ProjectV2ItemFieldDateValue { date } }';
const PROJECT_ITEM_FIELDS = `projectItems(first: 20) { nodes { id project { id } fieldValueByName(name: "Status") { ... on ProjectV2ItemFieldSingleSelectValue { optionId } } startDate: fieldValueByName(name: "Start date") ${DATE_VALUE} targetDate: fieldValueByName(name: "Target date") ${DATE_VALUE} } }`;

const PR_FIELDS = `id number state isDraft isInMergeQueue reviewDecision ${REVIEWS} headRefName headRefOid ${THREADS_FIELDS} labels(first: 50) { nodes { name } } closingIssuesReferences(first: 10) { nodes { id number repository { name owner { login } } state ${PROJECT_ITEM_FIELDS} } }`;

async function fetchPr(github, { owner, repo, number }, extraFields = '') {
  const { repository } = await github.graphql(
    `query($owner: String!, $repo: String!, $number: Int!) {
      repository(owner: $owner, name: $repo) {
        pullRequest(number: $number) { ${PR_FIELDS} ${extraFields} }
      }
    }`,
    { owner, repo, number }
  );
  return repository.pullRequest;
}

async function addToProject(github, contentId) {
  const { addProjectV2ItemById } = await github.graphql(
    `mutation($projectId: ID!, $contentId: ID!) {
      addProjectV2ItemById(input: { projectId: $projectId, contentId: $contentId }) {
        item { id }
      }
    }`,
    { projectId: PROJECT_ID, contentId }
  );
  return addProjectV2ItemById.item.id;
}

const projectItem = (pr) => pr.projectItems?.nodes?.find(({ project }) => project.id === PROJECT_ID);

async function setStatus(github, pr, optionId) {
  const item = projectItem(pr);
  if (item?.fieldValueByName?.optionId === optionId) {
    return;
  }
  const itemId = item?.id ?? await addToProject(github, pr.id);

  await github.graphql(
    `mutation($projectId: ID!, $itemId: ID!, $fieldId: ID!, $optionId: String!) {
      updateProjectV2ItemFieldValue(
        input: {
          projectId: $projectId
          itemId: $itemId
          fieldId: $fieldId
          value: { singleSelectOptionId: $optionId }
        }
      ) {
        projectV2Item { id }
      }
    }`,
    { projectId: PROJECT_ID, itemId, fieldId: STATUS_FIELD_ID, optionId }
  );
}

const today = () => new Date().toISOString().slice(0, 10);

async function setIssueDate(github, { owner, repo, number }, fieldId) {
  const { data: { issue_field_values: values } } = await github.rest.issues.get({ owner, repo, issue_number: number });
  if (values?.some((value) => value.issue_field_id === fieldId && value.value)) {
    return;
  }
  await github.request('POST /repos/{owner}/{repo}/issues/{issue_number}/issue-field-values', {
    owner, repo, issue_number: number, issue_field_values: [{ field_id: fieldId, value: today() }],
  });
}

async function setDate(github, target, fieldId, key, issueFieldId) {
  const item = projectItem(target);
  if (item?.[key]?.date) {
    return;
  }
  const itemId = item?.id ?? await addToProject(github, target.id);

  await github.graphql(
    `mutation($projectId: ID!, $itemId: ID!, $fieldId: ID!, $date: Date!) {
      updateProjectV2ItemFieldValue(
        input: {
          projectId: $projectId
          itemId: $itemId
          fieldId: $fieldId
          value: { date: $date }
        }
      ) {
        projectV2Item { id }
      }
    }`,
    { projectId: PROJECT_ID, itemId, fieldId, date: today() }
  );
  if (target.issue) {
    await setIssueDate(github, target.issue, issueFieldId);
  }
}

const setStartDate = (github, target) => setDate(github, target, START_DATE_FIELD_ID, 'startDate', ISSUE_START_DATE_FIELD_ID);
const setTargetDate = (github, target) => setDate(github, target, TARGET_DATE_FIELD_ID, 'targetDate', ISSUE_TARGET_DATE_FIELD_ID);

async function findPullRequest(github, { payload, repo }) {
  if (payload.issue) {
    return (await github.rest.pulls.get({ ...repo, pull_number: payload.issue.number })).data;
  }
  if (payload.pull_request) {
    return payload.pull_request;
  }
  const openPrs = await github.paginate(github.rest.pulls.list, { ...repo, state: 'open', per_page: 100 });
  const { head_sha: sha, head_branch: ref, head_repository: repository } = payload.workflow_run;
  const matches = openPrs.filter((pr) => pr.head.sha === sha && pr.head.ref === ref && pr.head.repo?.full_name === repository?.full_name);
  return matches.length === 1 ? matches[0] : undefined;
}

async function findPr(github, context, core, extraFields = '') {
  const number = (await findPullRequest(github, context))?.number;
  if (!number) {
    core.info(`No open PR for ${context.payload.workflow_run.head_sha}; skipping.`);
    return null;
  }
  return fetchPr(github, { ...context.repo, number }, extraFields);
}

function isReleasePr({ payload }) {
  return (payload.pull_request?.head.ref ?? payload.workflow_run?.head_branch)?.startsWith(RELEASE_BRANCH_PREFIX) ?? false;
}

async function syncPr(github, repo, pr, core) {
  if (pr.headRefName?.startsWith(RELEASE_BRANCH_PREFIX) && !projectItem(pr)) {
    core.info(`Release PR #${pr.number} is not on the board: skipping.`);
    return;
  }
  const approved = await hasOwnerApproval(github, repo, pr.headRefOid);
  await setStatus(github, pr, resolveStatus(pr, await hasReviewRequirements(github, repo, pr.headRefOid), approved));
  if (pr.state === 'OPEN') {
    for (const issue of (pr.closingIssuesReferences?.nodes ?? []).filter(({ state }) => state === 'OPEN')) {
      await setStartDate(github, { ...issue, issue: { owner: issue.repository.owner.login, repo: issue.repository.name, number: issue.number } });
    }
  }
}

async function listOpen(github, { owner, repo }, connection, fields, states = 'OPEN') {
  const items = [];
  let after = null;
  do {
    const { repository } = await github.graphql(
      `query($owner: String!, $repo: String!, $after: String) {
        repository(owner: $owner, name: $repo) {
          ${connection}(states: ${states}, first: 50, after: $after) { nodes { ${fields} ${PROJECT_ITEM_FIELDS} } pageInfo { hasNextPage endCursor } }
        }
      }`,
      { owner, repo, after }
    );
    const { nodes, pageInfo } = repository[connection];
    items.push(...nodes);
    after = pageInfo.hasNextPage ? pageInfo.endCursor : null;
  } while (after);
  return items;
}

const isBotIssue = ({ title }, userType) => userType === 'Bot' || title === 'Dependency Dashboard';

async function syncOpenPrs({ github, context, core }) {
  for (const pr of await listOpen(github, context.repo, 'pullRequests', PR_FIELDS)) {
    try {
      await syncPr(github, context.repo, pr, core);
    } catch (error) {
      core.warning(`Failed to sync project status on #${pr.number}: ${error.message}`);
    }
  }
}

async function addMissingIssues({ github, context, core }) {
  const issues = await listOpen(github, context.repo, 'issues', 'id number title author { __typename }');
  for (const issue of issues.filter((candidate) => !projectItem(candidate) && !isBotIssue(candidate, candidate.author?.__typename))) {
    try {
      await addToProject(github, issue.id);
    } catch (error) {
      core.warning(`Failed to add issue #${issue.number} to the project: ${error.message}`);
    }
  }
}

async function restoreClosedIssues({ github, context, core }) {
  for (const issue of await listOpen(github, context.repo, 'issues', 'id number', 'CLOSED')) {
    if (![STATUS_OPTION.IN_PROGRESS, STATUS_OPTION.REVIEW, STATUS_OPTION.APPROVED, STATUS_OPTION.IN_QUEUE].includes(projectItem(issue)?.fieldValueByName?.optionId)) {
      continue;
    }
    try {
      await setStatus(github, issue, STATUS_OPTION.DONE);
    } catch (error) {
      core.warning(`Failed to set Done on closed issue #${issue.number}: ${error.message}`);
    }
  }
}

const REOPEN_FALLBACK_STATUS = 'backlog';

async function syncIssueStatus({ github, repo, issue, core, openIssue = false }) {
  const { data: { status } } = await github.rest.issues.get({ ...repo, issue_number: issue.number });
  const { project, issue: { projectItems } } = await github.graphql(
    `query($projectId: ID!, $issueId: ID!) {
      project: node(id: $projectId) {
        ... on ProjectV2 { field(name: "Status") { ... on ProjectV2SingleSelectField { options { id name } } } }
      }
      issue: node(id: $issueId) { ... on Issue { ${PROJECT_ITEM_FIELDS} } }
    }`,
    { projectId: PROJECT_ID, issueId: issue.node_id }
  );
  const native = status?.name.toLowerCase();
  const name = openIssue && (!native || native === 'done') ? REOPEN_FALLBACK_STATUS : native;
  const option = project.field.options.find((candidate) => candidate.name.toLowerCase() === name);
  if (!option) {
    core.info(`No board status named ${status?.name}: skipping.`);
    return;
  }
  const target = { id: issue.node_id, projectItems, issue: { ...repo, number: issue.number } };
  await setStatus(github, target, option.id);
  if (option.id === STATUS_OPTION.IN_PROGRESS) {
    await setStartDate(github, target);
  } else if (option.id === STATUS_OPTION.DONE) {
    await setTargetDate(github, target);
  }
}

async function syncClosedIssue({ github, repo, issue }) {
  const { issue: { projectItems } } = await github.graphql(
    `query($issueId: ID!) {
      issue: node(id: $issueId) { ... on Issue { ${PROJECT_ITEM_FIELDS} } }
    }`,
    { issueId: issue.node_id }
  );
  const target = { id: issue.node_id, projectItems, issue: { ...repo, number: issue.number } };
  await setStatus(github, target, STATUS_OPTION.DONE);
  await setTargetDate(github, target);
}

async function syncIssue({ github, context: { payload, repo }, core }) {
  const { action, changes, issue } = payload;
  if (isBotIssue(issue, issue.user?.type)) {
    core.info('Bot issue: skipping.');
    return;
  }
  if (action === 'closed') {
    return syncClosedIssue({ github, repo, issue });
  }
  if (action === 'transferred' && changes.new_repository.private) {
    core.info('Transferred to a private repo: skipping.');
    return;
  }
  if (action === 'status_changed') {
    return syncIssueStatus({ github, repo, issue, core });
  }
  await addToProject(github, (action === 'transferred' ? changes.new_issue : payload.issue).node_id);
  if (action === 'reopened') {
    await syncIssueStatus({ github, repo, issue, core, openIssue: true });
  }
}

async function listOpenIssuesDone(github, { owner, repo }) {
  const issues = [];
  let after = null;
  do {
    const { repository: { issues: { nodes, pageInfo } } } = await github.graphql(
      `query($owner: String!, $repo: String!, $after: String) {
        repository(owner: $owner, name: $repo) {
          issues(states: OPEN, first: 50, after: $after) { nodes { id number ${PROJECT_ITEM_FIELDS} } pageInfo { hasNextPage endCursor } }
        }
      }`,
      { owner, repo, after }
    );
    issues.push(...nodes.filter((issue) => projectItem(issue)?.fieldValueByName?.optionId === STATUS_OPTION.DONE));
    after = pageInfo.hasNextPage ? pageInfo.endCursor : null;
  } while (after);
  return issues;
}

async function syncDoneOpenIssues({ github, context: { repo }, core }) {
  for (const { id, number } of await listOpenIssuesDone(github, repo)) {
    try {
      await syncIssueStatus({ github, repo, issue: { number, node_id: id }, core, openIssue: true });
    } catch (error) {
      core.warning(`Failed to move open issue #${number} off Done: ${error.message}`);
    }
  }
}

async function sync({ github, context, core }) {
  if (context.eventName === 'schedule') {
    await syncOpenPrs({ github, context, core });
    await addMissingIssues({ github, context, core });
    await restoreClosedIssues({ github, context, core });
    return syncDoneOpenIssues({ github, context, core });
  }
  if (context.eventName === 'issues') {
    return syncIssue({ github, context, core });
  }
  const pr = await findPr(github, context, core, PROJECT_ITEM_FIELDS);
  if (!pr) {
    return;
  }
  await syncPr(github, context.repo, pr, core);
}

module.exports = { PROJECT_ID, STATUS_FIELD_ID, START_DATE_FIELD_ID, TARGET_DATE_FIELD_ID, STATUS_OPTION, PROJECT_ITEM_FIELDS, findPullRequest, findPr, isReleasePr, fetchPr, listOpen, PR_FIELDS, isBlocked, REVIEWS, CODEOWNER_REVIEW_CONTEXT, writerReviews, changesRequested, hasReviewRequirements, hasOwnerApproval, resolveStatus, setStatus, sync };
