#!/bin/sh
# With --find, prints "<package>=<tag>" for the latest release of each tool in the registry $2.
# Otherwise, checks that each tool in the registry $1 is installed in the Python $2 at its latest release:
# the tag in $LATEST from before the install, or the latest tag of $OWNER/<repo> now.
# A release read that hits a rate limit or a 429 response is retried after each delay in $RETRY_DELAYS seconds.
set -eu
fail() { printf '%s%s\n' "${GITHUB_ACTIONS:+::error::}" "upgrade-smoke: $*" >&2; exit 1; }
latest() {
    for delay in ${RETRY_DELAYS-10 30 60} ''; do
        if tag="$(gh release view -R "$OWNER/$1" --json tagName -q .tagName 2>"$errors")" && [ -n "$tag" ]; then
            echo "$tag"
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
if [ "$1" = --find ]; then
    list="$(jq -r '.repos[] | "\(.package) \(.repo)"' "$2")"
    printf '%s\n' "$list" | while read -r tool repo; do
        tag="$(latest "$repo")" || fail "could not read the latest release of $OWNER/$repo for $tool"
        echo "$tool=$tag"
    done
    exit
fi
list="$(jq -r '.repos[] | "\(.package) \(.repo)"' "$1")"
printf '%s\n' "$list" | while read -r tool repo; do
    tag="$(printf '%s' "$LATEST" | jq -r --arg tool "$tool" '.[$tool]')"
    version="$("$2" -c 'import sys; from importlib.metadata import version; print(version(sys.argv[1]))' "$tool")"
    if [ "v$version" != "$tag" ]; then
        tag="$(latest "$repo")" || fail "could not read the latest release of $OWNER/$repo for $tool, installed at $version"
    fi
    echo "$tool: installed $version, latest release $tag"
    [ "v$version" = "$tag" ] || fail "$tool is installed at $version, not its latest release $tag"
done
