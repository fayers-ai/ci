#!/usr/bin/env bash
# Usage: hotfix.sh <repo> <pr-number>
# Cherry-picks a merged PR onto the release branch X.Y.x of the repo's latest release,
# creating the branch when missing, then dispatches the release run for that branch.
set -euo pipefail

if [ "$#" -ne 2 ]; then
  echo "Usage: $0 <repo> <pr-number>" >&2
  exit 2
fi
repo="$1"
number="$2"
owner=fayers-ai
ci="$owner/ci"

jq_repos="$(gh api "repos/$ci/contents/.github/repos.json" --jq .content | base64 -d)"
if ! jq -e --arg repo "$repo" '.repos | map(.repo) | index($repo)' <<< "$jq_repos" > /dev/null; then
  echo "$repo is not in $ci .github/repos.json" >&2
  exit 1
fi

pr="$(gh pr view "$number" -R "$owner/$repo" --json state,mergeCommit,title \
  --jq '[.state, (.mergeCommit.oid // ""), .title] | @tsv')"
IFS=$'\t' read -r state commit title <<< "$pr"
if [ "$state" != MERGED ] || [ -z "$commit" ]; then
  echo "PR #$number of $repo is not merged" >&2
  exit 1
fi
case "$title" in
  fix:* | fix\(*\):* | feat:* | feat\(*\):*) ;;
  *) echo "Warning: PR title \"$title\" is not fix: or feat:, so release-please may not release it" >&2 ;;
esac

tags="$(gh api "repos/$owner/$repo/tags" --paginate --jq '.[].name')"
tag="$(grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' <<< "$tags" | sort -V | tail -n 1 || true)"
if [ -z "$tag" ]; then
  echo "$repo has no vX.Y.Z tag" >&2
  exit 1
fi
version="${tag#v}"
branch="${version%.*}.x"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
gh repo clone "$owner/$repo" "$work/repo" -- --quiet
cd "$work/repo"

if git merge-base --is-ancestor "$commit" "$tag"; then
  echo "$commit is already in $tag, so there is nothing to hotfix" >&2
  exit 1
fi

if git ls-remote --exit-code --heads origin "$branch" > /dev/null; then
  git checkout --quiet -B "$branch" "origin/$branch"
else
  git checkout --quiet -b "$branch" "$tag"
  if [ ! -f release-please-config.json ]; then
    echo "$tag has no release-please-config.json, so $branch cannot be created" >&2
    exit 1
  fi
  jq '. + {versioning: "always-bump-patch"}' release-please-config.json > config.tmp
  mv config.tmp release-please-config.json
  git add release-please-config.json
  git commit --quiet -m "chore: bump patch only on $branch"
  gh auth setup-git
  git push origin "$branch"
fi

if git log --grep="cherry picked from commit $commit" --format=%H | grep -q .; then
  echo "$branch already holds $commit, skipping the cherry-pick."
else
  if ! git cherry-pick -x "$commit" > /dev/null; then
    echo "Cherry-pick of $commit onto $branch conflicts in:" >&2
    git diff --name-only --diff-filter=U >&2
    git cherry-pick --abort
    echo "Cherry-pick $commit onto $branch by hand and push it, then dispatch the release run." >&2
    exit 1
  fi
  gh auth setup-git
  git push origin "$branch"
fi
gh workflow run releases.yml -R "$ci" -f repo="$repo" -f branch="$branch"
echo "Dispatched the release run for $repo $branch."
echo "After the release PR merges, run this dispatch again to tag the release:"
echo "  gh workflow run releases.yml -R $ci -f repo=$repo -f branch=$branch"
