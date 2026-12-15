#!/bin/sh
# Prints "ubuntu=<true|false>" and "macos=<true|false>": which upgrade-smoke jobs to run.
# A merge group runs Ubuntu only, unless it has no release commit and its tree
# matches the head of its PR, which passed the same Ubuntu check, and then runs nothing.
# macOS never runs in a merge group, since a macOS runner that never starts cancels the job after
# 20 minutes and removes the PR from the queue.
# A PR runs Ubuntu, and macOS too on a change to the caller's macos-test line or a $RECIPES recipe header.
# A push runs both.
# An API read that hits a rate limit or a 429 response is retried after each delay in $RETRY_DELAYS seconds.
# Reads $EVENT, $REPO, $BASE_SHA, $HEAD_SHA, $GROUP_REF, $CALLER and $RECIPES.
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
patch_has() { printf '%s' "$diff" | jq -r --arg file "$1" '.files[] | select(.filename == $file) | .patch // ""' | grep -Eq "$2"; }
ubuntu=true
macos=false
case "$EVENT" in
merge_group)
    compare
    if ! printf '%s' "$diff" | jq -r '.commits[].commit.message | split("\n")[0]' | grep -q '^chore(main): release'; then
        pr="$(printf '%s' "$GROUP_REF" | sed -n 's|.*/pr-\([0-9][0-9]*\)-[0-9a-f]*$|\1|p')"
        if [ -n "$pr" ] && [ "$(tree "$HEAD_SHA")" = "$(tree "$(api "repos/$REPO/pulls/$pr" --jq .head.sha)")" ]; then
            ubuntu=false
        fi
    fi
    ;;
pull_request)
    compare
    if patch_has "$CALLER" '^[-+].*macos-test:'; then
        macos=true
    else
        for recipe in $RECIPES; do
            if patch_has justfile "^[-+]${recipe}[ :]"; then
                macos=true
                break
            fi
        done
    fi
    ;;
push)
    macos=true
    ;;
esac
echo "ubuntu=$ubuntu"
echo "macos=$macos"
