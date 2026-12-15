#!/bin/sh
# With --find, prints "<package>=<tag>" for the latest release of each tool in the registry $2.
# Otherwise, checks that each tool in the registry $1 is installed in the Python $2 at its latest release:
# the tag in $LATEST from before the install, or the latest tag of $OWNER/<repo> now.
# A release read that hits a rate limit or a 429 response waits until the spent core rate limit resets, else 60 seconds,
# and fails once the waits of the run would pass $RATE_LIMIT_MAX_WAIT seconds.
# A tool the installed release does not have is skipped with a notice.
# A repo with no release yet ("release not found") is skipped with a notice. Any other read error fails.
set -eu
fail() { printf '%s%s\n' "${GITHUB_ACTIONS:+::error::}" "upgrade-smoke: $*" >&2; exit 1; }
waited=0
latest() {
    while :; do
        if tag="$(gh release view -R "$OWNER/$1" --json tagName -q .tagName 2>"$errors")" && [ -n "$tag" ]; then
            echo "$tag"
            return
        fi
        if grep -qi 'release not found' "$errors"; then
            return 2
        fi
        grep -qiE 'rate limit|HTTP 429' "$errors" || break
        reset="$(gh api rate_limit --jq '.resources.core | select(.remaining == 0) | .reset' 2>/dev/null)" || reset=''
        delay=$(( ${reset:-0} - $(date +%s) + 1 ))
        [ "$delay" -gt 0 ] || delay=60
        [ $((waited + delay)) -le "${RATE_LIMIT_MAX_WAIT-600}" ] || break
        waited=$((waited + delay))
        sleep "$delay"
    done
    cat "$errors" >&2
    return 1
}
skip() { printf '%s\n' "${GITHUB_ACTIONS:+::notice::}upgrade-smoke: skipping $1, $OWNER/$2 has no release yet" >&2; }
errors="$(mktemp)"
trap 'rm "$errors"' EXIT
if [ "$1" = --find ]; then
    list="$(jq -r '.repos[] | "\(.package) \(.repo)"' "$2")"
    printf '%s\n' "$list" | while read -r tool repo; do
        rc=0
        tag="$(latest "$repo")" || rc=$?
        if [ "$rc" = 2 ]; then
            skip "$tool" "$repo"
            continue
        fi
        [ "$rc" = 0 ] || fail "could not read the latest release of $OWNER/$repo for $tool"
        echo "$tool=$tag"
    done
    exit
fi
list="$(jq -r '.repos[] | "\(.package) \(.repo)"' "$1")"
printf '%s\n' "$list" | while read -r tool repo; do
    rc=0
    version="$("$2" -c 'import sys; from importlib.metadata import PackageNotFoundError, version
try:
    print(version(sys.argv[1]))
except PackageNotFoundError:
    sys.exit(3)' "$tool")" || rc=$?
    if [ "$rc" = 3 ]; then
        printf '%s\n' "${GITHUB_ACTIONS:+::notice::}upgrade-smoke: skipping $tool, the installed release does not have it" >&2
        continue
    fi
    [ "$rc" = 0 ] || fail "could not read the installed version of $tool"
    tag="$(printf '%s' "$LATEST" | jq -r --arg tool "$tool" '.[$tool]')"
    if [ "$tag" = null ]; then
        rc=0
        tag="$(latest "$repo")" || rc=$?
        if [ "$rc" = 2 ]; then
            skip "$tool" "$repo"
            continue
        fi
        [ "$rc" = 0 ] || fail "could not read the latest release of $OWNER/$repo for $tool"
    fi
    if [ "v$version" != "$tag" ]; then
        tag="$(latest "$repo")" || fail "could not read the latest release of $OWNER/$repo for $tool, installed at $version"
    fi
    echo "$tool: installed $version, latest release $tag"
    [ "v$version" = "$tag" ] || fail "$tool is installed at $version, not its latest release $tag"
done
