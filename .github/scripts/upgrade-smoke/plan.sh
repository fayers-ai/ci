#!/bin/sh
# Prints "ubuntu=<true|false>" and "macos=<true|false>": which upgrade-smoke jobs to run.
# A merge group with a release commit runs both. Any other merge group runs neither when its tree
# matches the head of its PR, which passed the same checks, else runs Ubuntu only.
# A PR runs Ubuntu, and macOS too on a change to the caller's macos-test line or a $RECIPES recipe header.
# A push runs both.
# Reads $EVENT, $REPO, $BASE_SHA, $HEAD_SHA, $GROUP_REF, $CALLER and $RECIPES.
set -eu
compare() { diff="$(gh api "repos/$REPO/compare/$BASE_SHA...$HEAD_SHA")"; }
tree() { gh api "repos/$REPO/commits/$1" --jq .commit.tree.sha; }
patch_has() { printf '%s' "$diff" | jq -r --arg file "$1" '.files[] | select(.filename == $file) | .patch // ""' | grep -Eq "$2"; }
ubuntu=true
macos=false
case "$EVENT" in
merge_group)
    compare
    if printf '%s' "$diff" | jq -r '.commits[].commit.message | split("\n")[0]' | grep -q '^chore(main): release'; then
        macos=true
    else
        pr="$(printf '%s' "$GROUP_REF" | sed -n 's|.*/pr-\([0-9][0-9]*\)-[0-9a-f]*$|\1|p')"
        if [ -n "$pr" ] && [ "$(tree "$HEAD_SHA")" = "$(tree "$(gh api "repos/$REPO/pulls/$pr" --jq .head.sha)")" ]; then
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
