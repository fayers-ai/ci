# ci

Shared GitHub Actions for the fayers-ai prompts, hooks and memory repos.
Rules for agents that change this repo are in `AGENTS.md`.

## Secrets

- Callers: `CI_BOT_CLIENT_ID`, `CI_BOT_PRIVATE_KEY`.
- This repo: `RELEASER_CLIENT_ID`, `RELEASER_PRIVATE_KEY`.
- Callers and this repo: `APP_CLIENT_ID`, `APP_PRIVATE_KEY` of the org app. Each app token uses them when both are set, in place of `CI_BOT_*` or `RELEASER_*`. Callers that name their secrets must pass them.

## Renovate

- The sync writes a stub `renovate.json` to each repo in `.github/repos.json`. It extends the shared preset `default.json` in [fayers-ai/.github](https://github.com/fayers-ai/.github) with `"extends": ["github>fayers-ai/ci"]`. Repo settings go in the preset.
- The preset skips every file the sync writes, since `pr-template-check` fails a PR that changes one. Renovate updates them in this repo, and the sync copies them.

## Blocked PRs

- The shared `project-automation.yml` sets the `unblocked` commit status on each PR event. It sets it from the PR's labels first, then the dependency check sets it last. The dependency check sets it to failure when it cannot read the PR's dependencies. `blocked.yml` sets it from the labels alone, so a caller that also runs `blocked.yml` can replace that failure.
- A PR is blocked while it has the `blocked` label or a `blocked:<reason>` label. Its `unblocked` commit status is pending while it is blocked, and success otherwise. On a merge group it is failure while the PR is blocked. Add `unblocked` as a required check from any source.
- Automation adds one label per reason:
  - `blocked:dependencies`: a "Depends on" or "Blocked by" link is open.
  - `blocked:conflicts`: the PR has merge conflicts.
  - `blocked:checks`: a required check failed.
  - `blocked:changes-requested`: a reviewer requested changes.
- `pending:approval` marks a PR waiting for a required approval. It does not block CI.
- `approved:agent` marks a PR whose `review:agent` tier is met: the head has a `local-review` success, or an earlier head has one and each push since kept the PR diff. Automation adds and removes it, and clears it when the PR closes.
- `pending:merge-queue` marks a PR the merge queue removed. It goes when the PR enters the queue again, merges, closes or turns draft. It does not block.
- Every PR needs one review label, or `codeowner-review` stays pending with "Needs a review:* label":
  - `review:agent`: an agent may approve. The tier passes with no human approval and asks no one, when the PR head has a `local-review` success status, or an earlier head has one and each push since kept the PR diff. Without it, the PR needs what `review:human` needs.
  - `review:human`: passes only once the repo owner approves. On their own PR, the owner comments `approved`, and automation assigns the owner once the PR is ready. On another author's PR, the owner approves by GitHub review. Approvals from other collaborators and from Copilot do not count. When Copilot approves the head of the owner's own `review:human` PR and that head has a `local-review` success, automation swaps `review:human` for `review:agent` once per Copilot review, posts the verdict on the PR, and counts it as over-escalation in the job summary. Automation asks the owner for a review. A push that changes the PR diff voids the approval. A rebase that keeps the diff, or only drops lines the base branch already changed, keeps it.
  - `review:maintainers`: needs an approval from a member of the `review-team` team (default `maintainers`) who is not the author, even on the owner's PR. With no team, any collaborator with write access except the author counts. Automation asks the team until someone other than the author reviews. With no team, it asks the review owners, and the owner on another author's PR.
  - `review:agent` counts as `review:maintainers` unless the repo owner added it last, and automation then adds `review:maintainers`. When Copilot's latest review approves the repo owner's own PR and its head has a `local-review` success, automation adds `review:agent` to it if it has no review label, and that label counts. A push that changes the PR diff voids another collaborator's approval.
  - Other required reviews still apply.
- Automation removes a label a person added in two cases: state labels (including `approved:agent`) when a PR closes, and a label re-added while already present, because GitHub records no event for it.
- When a PR closes unmerged, automation deletes its head branch. It keeps a branch from a fork, the default branch, release branches, `python-coverage-comment-action-data`, `benchmark-badge`, `pr-assets/*`, `gh-readonly-queue/*`, and a branch another open PR uses as its base or head.

## Releases

- `releases.yml` runs on a daily schedule and by `workflow_dispatch`.
- `releases.yml` runs release-please for each repo in `.github/repos.json`, and turns on auto-merge for each release PR.
- Release notes credit each line's PR author, except bots and the repo owner.

## Hotfix releases

Run `.github/scripts/release/hotfix.sh <repo> <pr-number>` from any directory with `gh` and `git`. `gh` must be logged in. It needs a merged PR.

- The script finds the repo's highest `vX.Y.Z` tag and clones the repo.
- If the branch `X.Y.x` does not exist, it creates it from the tag, commits `"versioning": "always-bump-patch"` to `release-please-config.json`, and pushes it before the cherry-pick.
- It cherry-picks the PR's merge commit onto `X.Y.x` with `-x`, pushes the branch, and dispatches `releases.yml` with `repo` and `branch`.
- On a conflict, it aborts the cherry-pick, prints the clashing files, exits 1 and leaves the branch with its patch-only commit on the remote. Cherry-pick the PR by hand onto `X.Y.x` with `git cherry-pick -x`, push it, then run the script again to dispatch the release.
- It warns when the PR title does not start with `fix:` or `feat:`.
- The hotfix release PR is a normal PR. It gets a human review and the normal PR checks. This is a convention: no ruleset protects `X.Y.x`.
- After the release PR merges, run the same dispatch again to tag the release: `gh workflow run releases.yml -R fayers-ai/ci -f repo=<repo> -f branch=X.Y.x`.
- If the next release of main would get the same version as the hotfix, because main's unreleased commits are only fixes, add a `Release-As: X.(Y+1).0` footer to a commit on main.

## Scheduled recovery

- `sync-shared-files.yml` opens PRs that update the shared files in each caller. Merge them to get disabled-auto-merge events and scheduled recovery.

## Merge queue

- Add `merge_group` to the main CI workflow's events. The shared `project-automation.yml` already runs on it.
- Set the required checks and the merge queue rule in a ruleset. Automation reads the required checks from rulesets only, so a group never gets a check that only classic branch protection requires.
- Remove `up-to-date` from the required checks. Automation still sets it to success on a merge group while a ruleset requires it.
- On a merge group, automation copies the PR head state of each required `pr-template-check`, `check-dependencies` and `codeowner-review` check to the group commit. A check with no state on the PR head is failure. It sets `up-to-date` to success when it is still required, and `unblocked` to failure when the PR has a blocked label.
- The copied states are read once, when the group starts. A later change on the PR head does not update the group.
- A PR that has a blocked label while in the merge queue is removed from it on its next PR event, also when automation adds the label. A user who adds a blocked label to a PR waiting to enter the queue also turns its auto-merge off. A label automation adds leaves auto-merge on.
- An open, non-draft PR without a blocked label or conflicts that leaves the merge queue on failed or timed-out checks gets a retry comment and auto-merge back on once per head commit, or up to 3 times when its merge queue run was cancelled or timed out. After that, automation opens or comments on the `Release PR left the merge queue` issue for a release PR (`autorelease: pending`), else on the `PR left the merge queue` issue.
- Every 15 minutes, automation opens or comments on the `Auto-merge PR is missing a required status` issue for each required status an auto-merge PR head has lacked for over an hour.

## PR template

- The shared `project-automation.yml` sets the `pr-template-check` commit status. It fails when the PR body is missing, has an empty `## What` or `## Why` section, or keeps a `<!--` placeholder comment. Bot PRs skip the body check. Bot PRs from this repo's `bot/shared-files` and release branches also skip the synced file check.
- It also fails when the PR's copy of a file in `.github/shared-files.json` differs from the copy the sync writes for that repo. It skips a file that the PR does not have, unless the PR deletes it.

## Repo settings

- `repo-settings.yml` fails when the live rulesets or key settings of a repo differ from `.github/repo-settings.json`.

## Repo refs

- The `repo-refs` action, and `repo-refs.yml` with `workflow_call`, fail a PR that refers to a repo in `.github/repos.json` by an old owner or name. The sync rewrites each caller's refs when `.github/repos.json` changes.
- `name-check.yml` with `workflow_call` fails a PR that hardcodes a definition name from fai-core, found through entry points with overlays, in a Python string or an `AGENT` comparison in a template (`.md`, `.j2`, `.jinja`, `.jinja2` by default), or that uses an unknown enum member. Names come from `fai_core.discovery.discover()` when fai-core is installed. Each file's count is held in the caller's `.github/name-check-allowlist.json`. A higher count fails, and so does a lower one until the allowlist is lowered. A PR also fails when its allowlist raises a count above the base branch's. Run `name_check.py` from this repo locally, with `--update` to lower the allowlist and `--force-raise` only to create the first one. A PR may add the first allowlist, since the base has none to compare with. The prompts, hooks, memory and core repos call the workflow in follow-up PRs in those repos.
- `commit-scopes.yml` with `workflow_call` fails a PR whose title uses a conventional commit scope that is retired in the caller's `.github/commit-scopes.json` (`{"aliases": {"<retired>": "<current>"}}`, read from the base branch). The `scopes` input changes the path. Titles with no scope, and callers with no file, pass. The callers add the workflow in follow-up PRs.

## Upgrade smoke

- Callers run `upgrade-smoke.yml` with `workflow_call`. It checks that the latest releases upgrade to the PR head, on Ubuntu and macOS in each PR and each release merge group, and on Ubuntu only in each other merge group whose tree differs from its PR head. A push runs both. Set input `repo` to an `id` or `package` in `.github/repos.json`. Set input `macos-test` to the just recipes to run on macOS first, such as `test test-ts`. Set input `macos-shards` to split them over that many parallel macOS jobs, each run with `TEST_SHARD=k/n`. It defaults to 1, which sets no `TEST_SHARD`.
- The calling repo's justfile must have `upgrade-seed` and `upgrade-smoke` recipes. A recipe that needs `sudo` fails.
