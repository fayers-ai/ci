#!/bin/sh
# Prints "ubuntu=<true|false>" and "macos=<true|false>": which upgrade-smoke jobs to run.
# A PR runs both. A merge group with no release commit runs Ubuntu only, and runs nothing when its tree
# matches the head of its PR, which passed the same checks. A merge group with a release commit runs both.
# A push skips Ubuntu when, in any successful attempt of a merge group run of $WORKFLOW_FILE on the same
# commit, the Ubuntu job succeeded. It skips macOS when, in one such attempt, the macOS result job and shard 1
# succeeded and no other shard failed, was cancelled or was unfinished. A skipped job does not count. It runs both when no run is found
# or the jobs cannot be read.
# With $MACOS_PATHS (globs split on whitespace, with **, * and ?), a PR whose changed files
# match none of them skips macOS. A list that may be truncated runs macOS.
# An API read that hits a rate limit or a 429 response is retried after each delay in $RETRY_DELAYS seconds.
# Reads $EVENT, $REPO, $BASE_SHA, $HEAD_SHA, $GROUP_REF, $WORKFLOW_FILE, and $MACOS_PATHS.
set -eu
api() {
    for delay in ${RETRY_DELAYS-10 30 60} ''; do
        if out="$(gh api "$@" 2>"$errors")"; then
            printf '%s\n' "$out"
            return
        fi
        grep -qiE 'rate limit|HTTP 429' "$errors" && [ -n "$delay" ] || break
        sleep "$delay"
    done
    cat "$errors" >&2
    return 1
}
errors="$(mktemp)"
trap 'rm "$errors"' EXIT
compare() { diff="$(api "repos/$REPO/compare/$BASE_SHA...$HEAD_SHA" --paginate)"; }
# Succeeds when macOS should run: no globs, a possibly truncated list, or a changed file that matches a glob.
touches_macos_paths() {
    [ -n "$(printf '%s' "${MACOS_PATHS-}" | tr -d ' \t\n')" ] || return 0
    names="$(printf '%s' "$diff" | jq -r '.files[]? | .filename, .previous_filename // empty')"
    [ "$(printf '%s' "$diff" | jq -s '[.[].files // [] | length] | add // 0')" -lt 3000 ] || return 0
    regex="$(printf '%s\n' $MACOS_PATHS | awk '
        { out = ""
          for (i = 1; i <= length($0); i++) {
              c = substr($0, i, 1)
              if (c == "*" && substr($0, i, 3) == "**/") { out = out "(.*/)?"; i += 2 }
              else if (c == "*" && substr($0, i, 2) == "**") { out = out ".*"; i++ }
              else if (c == "*") out = out "[^/]*"
              else if (c == "?") out = out "[^/]"
              else if (index(".+^$(){}|[]\\", c)) out = out "\\" c
              else out = out c }
          print "^" out "$" }')"
    printf '%s\n' "$names" | grep -qE "$regex"
}
tree() { api "repos/$REPO/commits/$1" --jq .commit.tree.sha; }
ubuntu=true
macos=true
case "$EVENT" in
pull_request)
    compare
    touches_macos_paths || macos=false
    ;;
merge_group)
    compare
    if ! printf '%s' "$diff" | jq -r '.commits[].commit.message | split("\n")[0]' | grep -q '^chore(main): release'; then
        macos=false
        pr="$(printf '%s' "$GROUP_REF" | sed -n 's|.*/pr-\([0-9][0-9]*\)-[0-9a-f]*$|\1|p')"
        if [ -n "$pr" ] && [ "$(tree "$HEAD_SHA")" = "$(tree "$(api "repos/$REPO/pulls/$pr" --jq .head.sha)")" ]; then
            ubuntu=false
            macos=false
        fi
    fi
    ;;
push)
    runs="$(api "repos/$REPO/actions/workflows/$WORKFLOW_FILE/runs?event=merge_group&head_sha=$HEAD_SHA&per_page=20" --jq '.workflow_runs[] | "\(.id) \(.run_attempt)"' 2>/dev/null)" || runs=
    ubuntu_passed=
    macos_passed=
    while read -r run attempts; do
        [ -n "$run" ] || continue
        n=1
        while [ "$n" -le "$attempts" ]; do
            a=$n
            n=$((n + 1))
            # Only a successful attempt counts: a failed one may have passed one job and left the other unrun.
            [ "$(api "repos/$REPO/actions/runs/$run/attempts/$a" --jq .conclusion 2>/dev/null)" = success ] || continue
            jobs="$(api "repos/$REPO/actions/runs/$run/attempts/$a/jobs" --paginate --jq '.jobs[] | "\(.conclusion) \(.name)"' 2>/dev/null)" || jobs=
            printf '%s\n' "$jobs" | grep -q '^success .*upgrade-smoke (ubuntu-latest)$' && ubuntu_passed=1
            # macOS passed when the aggregate job and shard 1 succeeded and no shard failed, was cancelled or is unfinished.
            if printf '%s\n' "$jobs" | grep -q '^success .*upgrade-smoke (macos-latest)$' &&
                printf '%s\n' "$jobs" | grep -q '^success .*upgrade-smoke (macos-latest shard 1)$' &&
                ! printf '%s\n' "$jobs" | grep 'upgrade-smoke (macos-latest shard ' | grep -qv '^\(success\|skipped\) '; then
                macos_passed=1
            fi
        done
    done <<EOF
$runs
EOF
    [ -z "$ubuntu_passed" ] || ubuntu=false
    [ -z "$macos_passed" ] || macos=false
    ;;
esac
echo "ubuntu=$ubuntu"
echo "macos=$macos"
