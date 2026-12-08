# Agent instructions

Rules for changing this repo. The README is for users. Rules shared by every repo are in [.github/AGENTS.shared.md](.github/AGENTS.shared.md).

## Tests

```sh
node --test .github/actions/*/*.test.js .github/scripts/*.test.js .github/scripts/*/*.test.js
```

CI also runs `npx --yes "@biomejs/biome@$BIOME_VERSION" check --error-on-warnings`, with the rules in `biome.json` and `BIOME_VERSION` from `.github/workflows/ci.yml`.

## Shared files

- `.github/shared-files.json` lists the files that `sync-shared-files.yml` copies to fayers-ai/prompts, fayers-ai/hooks and fayers-ai/memory, with their place in the caller and their text replacements. `.github/scripts/shared-files.js` writes them, and also writes `.github/workflows/copilot-setup-steps.yml`, built per repo from `templates/copilot-setup-steps.yml` by `copilot-setup-steps.js`.
  - The `pr-template-check` status is the drift check: it checks that each shared file a caller PR changes matches, and fails when the PR deletes one.
  - `templates/paths/*.py` go to each repo's own folder (`paths-dir` in `.github/repos.json`). The files import nothing from a repo package. `names.py` gives each tool's `repo`, `package` and `command` from the synced `repos.json`, and `OWN` for the caller.
  - `pr-body.js` is the one PR body checker. `pr-body.json` holds the optional sections, the yappy tiers and the lockfiles.
  - Run as `node pr-body.js`, it reads `{"template", "body"}` JSON on stdin and prints the unfilled required sections and whether a `<!--` is left.
  - In `.github/review.json`, `approvalComment` is the owner approval comment text that `codeowner-review` accepts on the owner's own PRs, and `owner` is the repo owner's login. Without it, the account that owns the repo is the repo owner.
- `shared-files.js` also writes each repo's `.github/workflows/copilot-setup-steps.yml` from `templates/copilot-setup-steps.yml` with `.github/scripts/copilot-setup-steps.js`, and `pr-template-check` checks it. It adds a checkout of every other repo in `.github/repos.json` to `.deps/`, and adds `.deps/` to the repo's `.gitignore`. The sibling checkouts use the template's `actions/checkout` version, which Renovate updates. The checkouts use the default `GITHUB_TOKEN`, so every repo in `.github/repos.json` must be public.
- `sync-shared-files.yml` opens each sync PR with the `review:agent` label and turns auto-merge on.
- `sync-shared-files.yml` replaces each caller's `project-automation.yml` with this repo's copy through `.github/scripts/keep-with-inputs.js`.
  - The script keeps every `with:` input of every job. It keeps an `on:` event or the `concurrency` block of the caller only when a line that is exactly `# keep` sits directly above it.
  - It takes the template's copy of every other block. It exits non-zero when the caller has an unmarked `on:` event that the template lacks, or an unmarked `concurrency` block when the template has none.
  - Before the template removes a trigger or the `concurrency` block that callers still have, edit each caller by hand to remove it first. Otherwise the sync fails.
  - The script drops an event in its `RETIRED_EVENTS` list from the caller when the template lacks it, marked or not.

## Shared values

- `.github/repos.json` holds the `owner` and `ci` repo name, the GitHub App names in `apps`, and in `repos` each caller's `id`, `repo`, `package`, `command` and `paths-dir`. The sync, release, upgrade smoke and prompt checks workflows read it, and so do `codeowner-review`, `pr-template-check`, `shared-files.js`, `copilot-setup-steps.js` and `repo-refs.js`.
  - `id` is the stable key and never changes. `names.py` keys each tool by it, and upgrade smoke matches its `repo` input against it or the `package`. `.deps/` checkouts use `package`.
  - A login in `apps` with `[bot]` added passes `codeowner-review` without a review on the shared-files and release branches.
  - Shared workflows take the ci repo from `job.workflow_repository`, not from a literal name.
- `.github/scripts/constants.js` holds the release and shared-files branch names, the Renovate branches that need no review and the Copilot reviewer login. Workflows still name the release and shared-files branches and the Copilot login, and `ci-workflow.test.js` checks each workflow copy matches.
- `.node-version` sets the Node version of CI and the upgrade smoke job. `sync-shared-files.yml` copies it to each repo. The shared Renovate preset `default.json` skips every file the sync writes, `.node-version` included, and `ci-workflow.test.js` checks the list. Only this repo's `renovate.json` updates them, in the canonical copies.
- The upgrade smoke and prompt checks workflows read `repos.json` and `.node-version` at their own workflow commit.
- This repo's `renovate.json` keeps the shared preset's automerge. A regex manager in it updates the Renovate version pin in `renovate-config.yml`, which runs only on a change to the Renovate config, and the biome pin (`BIOME_VERSION`) in `ci.yml`.

## Repo settings

- `.github/repo-settings.json` holds the key settings and the own rulesets of the ci repo and each repo in `.github/repos.json`, keyed by repo name and ruleset name. It leaves out ids, timestamps, the ruleset source and `bypass_actors`. GitHub returns `bypass_actors` only to a token with write access to the ruleset.
- `.github/scripts/repo-settings.js --check` reads the live state with `gh api` GET calls and prints each difference from the file. It fails on any difference, on a missing or extra ruleset, on a repeated ruleset name, and when the API leaves out a key setting. It needs exactly one of `--check` and `--write`. It compares every array as a set. `--write` rewrites the file from the live state.
- `repo-settings.yml` runs `--check` daily, on dispatch, and on a push to main that changes the file, the script, the workflow or `repos.json`. It uses the org app token for the repos in `.github/repos.json`, since GitHub shows merge settings only to a token with contents write access.
- The check never changes a live setting. To change a setting, change it in GitHub, then run `--write` and commit the file.

## Repo refs

- `.github/scripts/repo-refs.js` reads and rewrites `owner/name` refs to the repos in `.github/repos.json`. It reads every regular file git tracks in the folder, except `CHANGELOG.md` and symlinks.
  - `--fix --from OLD --to NEW DIR` maps each pair of the old registry to the new one, ci by `ci` and repos by `package`. A name matches only as a whole token, longest first, and `.git` may follow it. uv.lock git URLs change as text and keep their commits.
  - `--check REGISTRY [--from OLD] DIR` reads refs after `github.com/`, `github.com:`, `githubusercontent.com/`, `github>`, `uses: `, `repository: `, `-R `, `--repo ` or `repos/`, and `owner/name#N`. It fails on a ref to a registry `ci`, `repo` or `package` name that is not a current pair, when the owner is the registry or `--from` owner, or the name is not a current `ci` or `repo` name. So `other/ci` passes. With `WORKFLOW_REPOSITORY` set, it also fails when the registry's `owner/ci` differs from it.
  - `--verify REGISTRY [--from OLD] DIR` calls `gh api` to check that each `uses:` ref to a registry repo resolves, and that each old pair redirects to its new name.
- The sync runs `--fix` from the caller's copy of `repos.json` before it writes the new copy, so a registry change rewrites each caller's refs in its sync PR.
- The `repo-refs` action runs `--check` on a checkout with the registry at the action's own commit. In a caller, it also runs `uv lock --check`. `repo-refs.yml` runs it on the PR head at its own workflow commit. The action reads the registry at the ci repo's main, so a `repos.json` change fails each caller's open PRs until that caller's sync PR merges and the PR rebases. `pr-template-check` compares the `repos.json` copy only on a PR that edits it. This repo runs the action in its `test` job.

## Composite actions

- `setup` installs uv, just and Node, then pnpm and the pnpm packages when `pnpm-lock.yaml` exists, then runs `uv sync --locked` when `uv.lock` exists.
- `prompt-check` checks the prompts and saves the size report on a pull request. It reads `repos.json` from its own commit. `prompt-checks.yml` runs it at its own workflow commit.

## Blocked PRs

- `blocked.yml` sets the `unblocked` commit status on the event's PR head: pending with the blocked labels, or success when none is left. The job does not fail. A caller runs it as job `unblocked` in its own workflow on label events, apart from its main CI workflow.
- The scripts that add or remove blocked labels set `unblocked` from the PR's labels after their change, since labels added with the job's `GITHUB_TOKEN` start no workflow.
- `check-dependencies` sets `blocked:dependencies` and the `unblocked` status. On a release PR it sets only `unblocked`, from the PR's labels. A run without a PR or issue event, such as a push, sets `unblocked` on every open PR. The `automate` job runs it after the other steps that set `unblocked`, so its state wins. When it cannot read a PR's dependencies, it sets that PR's `unblocked` to failure. Only on `issues` events and PR `closed` or `reopened` events, `automate` mints an org-wide app token and passes it to the dependency check alone, to search the other repos and dispatch `dependencies-recheck` to them. A push or schedule run mints it only when the closed sweep finds a missed closed PR that kept a state label. Each `dependencies-recheck` run has its own concurrency group, so no push or schedule run cancels it.
- `blocked:changes-requested` is set when the review decision is changes requested, or a reviewer with push access requested changes in their latest review. Only the latest 50 reviews are read.
- `codeowner-review` passes by review tier label. A PR with none stays pending with "Needs a review:* label". Several tier labels count as the strictest. `tiers.js` holds what each tier needs.
  - `review:agent` passes and asks no human. `review:human` and `review:other-human` need an approval review or comment from a collaborator with write access who is not the author. On a PR from a person other than the repo owner, not a bot, Copilot's latest review that is not a comment also counts on both tiers when it approved and still holds. On such a PR, the gate asks no human while Copilot's latest review of the head neither approves nor recommends approval, and waits for the author's fix. After a push or a Copilot review request, it waits for a Copilot review of the head, and asks a human once Copilot gives no answer for 30 minutes. The scheduled recovery refreshes that wait. On `review:human`, the repo owner's approval comment on their own PR also counts, and so does Copilot's latest approving review that still holds. The gate assigns the repo owner to a ready PR they opened that still waits, unassigns them once it is met, and asks no one. Otherwise both ask the review owners, and the repo owner on another author's PR. The repo owner's comment never counts on another author's PR, only their approving review.
  - The approval comment is a PR comment by the repo owner whose trimmed body equals `approved`, ignoring case. The approving review is the repo owner's latest review that is not a comment, when its state is approved. The comment counts only when every push, force push or branch creation since it left the PR diff unchanged, or only dropped lines the base branch already added or removed between the old and new merge-base. A review counts only when the PR diff at the head passes the same check against the PR diff at the reviewed commit.
  - The diff compares each file path, status and the added and removed lines of its patch in order. Hunk markers count, but context lines and hunk line numbers do not. A dropped line must match one base change, so repeats need as many.
  - A push may drop a changed line only when the base branch changed that same line between the old and new merge-base, so a push without a rebase may not drop lines. It may not add, reorder or repeat lines. A push that leaves the diff unreadable voids the approval.
  - On `review:other-human`, the gate asks the `REVIEW_TEAM` team (the `review-team` input) with the automation token while the PR waits and no one but the author reviewed, and drops the request otherwise. A failed team request only warns.
  - Tiers that ask no one remove the pending review requests of the owners. Other `codeowner-review` waits and min-reviews still apply.
  - The gate runs on PR comments and PR reviews. Reviews also reach it through the `PR review` relay. `review:agent` counts as `review:other-human` when the repo owner did not add it last, and the gate then adds `review:other-human`, except in two cases. It keeps its tier when the repo owner's latest review that is not a comment approved after the label was added, and that approval still holds. It also keeps its tier on the repo owner's own PR whose latest Copilot review approved its head commit. On such a PR without a tier label, the gate adds `review:agent`. When `review:agent` keeps its tier, the gate removes a `review:other-human` that automation added. An approval from another collaborator follows the same rules: a comment counts by the pushes since it, and a review counts by its reviewed commit. Automation creates the tier labels when a PR first waits for an approval. When automation adds any label, it updates an existing label whose color or description differs. Automation asks the repo owner again when their latest review is not a change request and their approval does not hold, such as a comment-only, dismissed or voided review.
- `pr-automation` requests a Copilot review with the automation token when a PR is marked ready, opened as ready, or moved to a human tier while ready with no Copilot request or review yet, without the `review:agent` label. It never asks while Copilot is requested or has reviewed the head. The `codeowner-review` Copilot wait skips a PR with that label.
- With an empty automation token, `pr-automation` skips the steps that call the API with it, and the label steps remove labels with the github token. Its last step then fails the job with an error annotation.
- When a PR closes, merged or not, automation removes `blocked:checks`, `blocked:conflicts`, `blocked:changes-requested` and `pending:approval`.
- `delete-branch.js` deletes the head branch of a PR closed unmerged with the automation token, on the live closed event and its closed-sweep replay. It keeps the branches `keepsBranch` lists, a fork's branch and a branch another open PR uses as its base or head.
- `pr-automation` adds the area labels of `.github/labeler.yml` that match the PR's changed files one at a time, and removes a stale one only when automation added it. It reads the actions/labeler format, but only `changed-files` checks, bare or under `any` and `all`, with `*`, `**`, `?` and `!` globs. It ignores `head-branch` and `base-branch`, and treats brace and class globs as literal text.
- Except for state labels on a closed PR, automation removes a label only when the last `labeled` event for it came from automation. GitHub records no event when someone re-adds a label that is already there.
- Review submissions and dismissals re-run labelling only in repos with a `PR review` relay caller. This repo calls it from `pr-review-relay.yml`.

## Releases

- A daily run of `releases.yml` enables auto-merge on each release PR. It uses the org app, or the RELEASER app when the org app is not set.
- `release-please.yml` writes the release note credits.
- `thanks.js` groups entries by scope under `#### scope` headings in the release PR body, the release body and the newest version of `CHANGELOG.md` on the release branch. It looks up the PR credits `LOOKUP_BATCH` commits at a time. It commits `CHANGELOG.md` only when the text changes. `release-please.yml` runs the auto-merge step after that commit. With `always-update`, each run rebuilds the release branch and commits the grouped `CHANGELOG.md` again, so each run pushes twice.
- Each repo calls `release-dispatch.yml` on push to main, which triggers `releases.yml` for that repo.
- On release PRs (`release-please--branches--main`), the shared prompt, size comment and benchmark comment jobs skip. Dependency, codeowner review, labelling and auto-merge jobs still run. Project board sync adds no release PR to the board, and only updates a release PR item already on it.

## Scheduled recovery

- Scheduled runs refresh `codeowner-review` waits that Copilot answered on any head. These runs ask the needed owners when the PR still needs an owner approval.
- Callers need the `sync-shared-files.yml` updates merged for disabled-auto-merge events and scheduled recovery.

## PR events

- `pr-event.yml` (`PR event`) runs on `pull_request` with no secrets and `permissions: {}`. It uploads a `pr-event` artifact with the PR number, action, label name, requested reviewer and requested team. Its `run-name` is the PR number, `review-requested-<number>-<reviewer>`, or `dequeued-<number>-<run id>`. `project-automation.yml` puts a same-repo run in the PR number's concurrency group, shared with comment and review runs. A fork run, a review request run or a dequeue run gets a group of its head repo and `run-name`, so no other run replaces a pending dequeue run. The relayed event carries the `PR event` run's creation time as `event_at`. A review tier label event from before the PR entered the merge queue leaves it in the queue.
- The `pr-event` action runs first in `pr-automation.yml`. On a successful run of `.github/workflows/pr-event.yml`, matched by path because a run's name is its `run-name`, it downloads the artifact, retrying after 10 and 30 seconds when a download fails, keeps only those fields, and fetches the PR from the API. It skips a run not started by `pull_request`, a PR that is gone, and a run whose PR head commit or repo differs from the run's, or the PR's state, draft flag or labels contradict the action. A deleted head repo fits only a closed event. A missing or malformed record fails the job. It saves the event as `pull_request` for `apply()`, which every `pr-automation` script step calls, and passes `event-name`, `event-action` and `pr-number` to the `pr-automation` action. Other events pass through unchanged.
- The `PR event` run from a first-time contributor's fork needs a maintainer's approval before it runs.
- GitHub starts no `pull_request` run for a PR with a merge conflict. On a schedule, project automation rechecks the open PRs labelled `blocked:conflicts`. On a push or schedule, it replays the closed event of a PR closed between ten minutes and two hours ago that still has a state label or is not done on the board: it clears the labels, rechecks its dependents with the org token only when it had state labels, and sets the board status. Other events of a conflicted PR are lost until its next push.

## Merge queue

- The `automate` job in `pr-automation.yml` runs on `merge_group` events with `github.token` and mints no app token. `merge-group.js` reads the PR number from the group's `head_ref` and reads the PR before it sets any status. It reads the base branch's required checks. For each one named `pr-template-check`, `check-dependencies` or `codeowner-review`, or ending in ` / ` and one of them, it copies the PR head's commit status, or else its latest check run, to the group commit. A missing state is failure. It sets a required `up-to-date` to success while a ruleset still requires it, and `unblocked` from the PR's labels, failure when blocked. A `head_ref` with no PR number sets only `unblocked`, to failure.
- A PR in the merge queue with a blocked label is removed from it with the automation token: on every PR event except `closed`, from the PR's live labels, and when `syncLabel` or `check-dependencies` adds the label. Only a `labeled` event for a blocked label also turns off auto-merge on a PR waiting to enter the queue. Labels that automation adds with `github.token` start no such event, so they leave auto-merge on.
- `queue-alerts.js` uses the automation token, which needs issues write. `requeue` runs on `dequeued` and acts only when the `reason` that `pr-event.yml` records is `failed_checks` or `checks_timed_out`, in any case. It reads the PR live and skips it when it is closed, draft, conflicting, blocked or on another head. It skips a PR whose `mergeable` state is still unknown, so no retry is spent. It retries each head once, or up to 3 times when the check runs of the PR's latest merge group hold no finished check that failed, and either hold a cancelled or timed out check or, on `checks_timed_out`, an unfinished one. It finds that group through the `merge_group` workflow runs of the last day on the PR's queue branch. A failed read counts as failed. Each retry turns auto-merge on with that head as `expectedHeadOid`, then posts a bot comment that marks the head SHA and the dequeue run id. A mark with the same run id is a rerun and does nothing. It alerts when bot comments from other runs already mark the head as often as it may retry, or when auto-merge cannot be turned on and the head has not moved. The `automate` job in `pr-automation.yml` runs in the job concurrency group `pr-<repo>-<PR number>` with `queue: max`, so the runs for one PR run one at a time. The PR number comes from `workflow_run.pull_requests`. That list is empty for a fork PR, so the `fork-pr` job finds the number from the head commit's pulls in the head repo. actionlint 1.7.12 rejects the `queue` key, so `.github/actionlint.yaml` ignores it in `pr-automation.yml`. `requeueAfterConflict` runs on `unlabeled` of `blocked:conflicts`. It turns auto-merge on once per head for an open, ready PR with auto-merge off, no blocked or state label, and a bot as the actor of its last merge queue event, a removal. It posts the same head mark, so a head `requeue` already retried is skipped. `alertMissingStatuses` runs on `schedule` and counts an hour from the oldest status or check run on the head, else from the head commit's committer date. `raise` comments on the open alert issue once per marker.
- `project-automation.yml` groups each `workflow_run` event that is not from `pr-event.yml` by its workflow name and PR number, else head commit, and cancels the run in progress. `templates/workflows/size-comment.yml` does the same by PR number, else run id.
- The `automate` job skips `workflow_run` events of `gh-readonly-queue/` branches or of a cancelled run or a push, and `repository_dispatch` events other than `dependencies-recheck`.

## PR template

- The `automate` job sets the `pr-template-check` commit status with `github.token` on every PR event except `closed`, so the latest run in the PR's concurrency group sets it on the head. Bot PRs skip the body check, and same-repo bot `bot/shared-files` and release PRs also skip the synced file check and the yappy check. When the check cannot run, the status is error.
- `blocked:checks` follows failing required check runs and required commit statuses, except `unblocked`.

## Upgrade smoke

- Callers run `upgrade-smoke.yml` with `workflow_call`.
- Job `plan` runs `.github/scripts/upgrade-smoke/plan.sh` through the GitHub API, with no checkout, and picks the jobs to run. Job `upgrade-smoke` runs on Ubuntu. Job `upgrade-smoke-macos` runs the same steps through YAML anchors on macOS. A merge group with a `chore(main): release` commit runs both. Any other merge group skips macOS, and skips Ubuntu too when its tree matches the head of its PR. A PR runs Ubuntu, and runs macOS only when it changes a `macos-test:` line in the calling workflow or a header line of one of the `macos-test` recipes in the justfile. A push runs both. A skipped job's required check passes, and a failed `plan` runs both. Each job times out after 30 minutes. On a release PR, every job skips, and its merge group runs both.
- With the `macos-test` input, the macOS job runs the `setup` action and then each of those just recipes in its own `just` call before the smoke steps. The smoke steps then use the Node version of the ci repo's `.node-version`.
- HOME, the XDG folders and `LLM_PROMPTS_HOME` point at a temporary folder.
- Shims make `sudo`, `systemctl` and `launchctl` fail, so `mcp-memory setup-service` installs no system service. The shims stay on PATH for the caller's recipes.
- The shims are a shortcut. Replace them with `MCP_MEMORY_NO_SERVICE=1` once fayers-ai/memory#260 is in the latest release.
- The job runs the mcp-memory server itself on a free `MCP_MEMORY_PORT`.
- `.github/scripts/upgrade-smoke-versions.sh --find` reads the latest release of each tool before the install. It retries a read that hits a rate limit after 10, 30 and 60 seconds, and fails on an empty tag.
- It installs the Claude Code CLI and the latest releases with `llm-prompts setup` and `llm-prompts install claude-code`. It checks with `.github/scripts/upgrade-smoke-versions.sh`, read at its own workflow commit, that each tool is at its latest release from before the install or at check time, and that Claude Code has the memory server, then runs `just upgrade-seed`.
- It points the `repo` tool's config entry at the PR head commit, then runs `llm-prompts update`. In a merge group with a commit whose subject starts with `chore(main): release`, it also points every other tool at its main head, so a release runs with all tools at main. It restarts the memory server, then runs `just upgrade-smoke` and `llm-prompts update` again.
- Outside fayers-ai/hooks, it then runs `cline-hook plugins` and `.github/scripts/upgrade-smoke-hooks.sh cline-hook`. It fails if a command fails or the cline-hooks log has an error.
- `.github/scripts/upgrade-smoke-hooks.sh` runs each hook command in `~/.claude/settings.json` that matches its optional regex argument on a PreToolUse `Read` payload. It fails if a command's program is missing or the command fails. The job reads it at its own workflow commit, and `sync-shared-files.yml` copies it to each repo for the fayers-ai/hooks `upgrade-smoke` recipe.
- Each tool's start is proven by one step:
  - llm-prompts: `llm-prompts update`.
  - mcp-memory: "Restart the memory server".
  - cline-hooks: "Check the cline-hooks hooks still run", or the cline-hooks `upgrade-smoke` recipe in the cline-hooks job.
