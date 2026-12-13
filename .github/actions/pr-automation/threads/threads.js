const THREADS_FIELDS = 'reviewThreads(first: 100) { nodes { isResolved isOutdated } }';

/** True while a review thread is neither resolved nor outdated. */
const hasUnresolvedThreads = (pr) => (pr.reviewThreads?.nodes ?? []).some(({ isResolved, isOutdated }) => !isResolved && !isOutdated);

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
