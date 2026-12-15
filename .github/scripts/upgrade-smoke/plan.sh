#!/bin/sh
# Prints "ubuntu=<true|false>" and "macos=<true|false>": which upgrade-smoke jobs to run.
# A merge group runs macOS. It runs Ubuntu too, unless it has no release commit and its tree
# matches the head of its PR, which passed the same Ubuntu check.
# A PR and a push run Ubuntu only.
# An API read that hits a rate limit or a 429 response is retried after each delay in $RETRY_DELAYS seconds.
# Reads $EVENT, $REPO, $BASE_SHA, $HEAD_SHA, and $GROUP_REF.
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
compare() { diff="$(api "repos/$REPO/compare/$BASE_SHA...$HEAD_SHA")"; }
tree() { api "repos/$REPO/commits/$1" --jq .commit.tree.sha; }
ubuntu=true
macos=false
case "$EVENT" in
merge_group)
    macos=true
    compare
    if ! printf '%s' "$diff" | jq -r '.commits[].commit.message | split("\n")[0]' | grep -q '^chore(main): release'; then
        pr="$(printf '%s' "$GROUP_REF" | sed -n 's|.*/pr-\([0-9][0-9]*\)-[0-9a-f]*$|\1|p')"
        if [ -n "$pr" ] && [ "$(tree "$HEAD_SHA")" = "$(tree "$(api "repos/$REPO/pulls/$pr" --jq .head.sha)")" ]; then
            ubuntu=false
        fi
    fi
    ;;
esac
echo "ubuntu=$ubuntu"
echo "macos=$macos"
