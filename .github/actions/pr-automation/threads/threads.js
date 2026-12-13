const THREADS_FIELDS = `reviewThreads(first: 100) { nodes { isResolved isOutdated } }
  headRefOid author { login }
  reviewRequests(first: 20) { nodes { requestedReviewer { ... on User { login } } } }
  reviews(last: 50) { nodes { state body author { login __typename } commit { oid } } }`;

/** True when a human's latest review of the head is a comment with a body, and they were not asked to review again. */
function hasReviewComment(pr) {
  const requested = new Set((pr.reviewRequests?.nodes ?? []).map(({ requestedReviewer }) => requestedReviewer?.login));
  const latest = new Map();
  for (const review of pr.reviews?.nodes ?? []) {
    latest.set(review.author?.login, review);
  }
  return [...latest.values()].some(
    ({ state, body, author, commit }) =>
      state === 'COMMENTED' && body?.trim() && author?.__typename === 'User' && author.login !== pr.author?.login && commit?.oid === pr.headRefOid && !requested.has(author.login)
  );
}

/** True while a review thread is neither resolved nor outdated, or a human review comment on the head is unanswered. */
const hasUnresolvedThreads = (pr) => (pr.reviewThreads?.nodes ?? []).some(({ isResolved, isOutdated }) => !isResolved && !isOutdated) || hasReviewComment(pr);

async function fetchHasUnresolvedThreads(github, { owner, repo }, number) {
  const { repository } = await github.graphql(
    `query($owner: String!, $repo: String!, $number: Int!) {
      repository(owner: $owner, name: $repo) { pullRequest(number: $number) { ${THREADS_FIELDS} } }
    }`,
    { owner, repo, number }
  );
  return hasUnresolvedThreads(repository.pullRequest);
}

module.exports = { THREADS_FIELDS, hasUnresolvedThreads, fetchHasUnresolvedThreads };
