# 1. Home of the cross-repo files

Status: accepted

## Context

`fayers-ai/ci` holds two kinds of files.

- CI: reusable workflows, composite actions and their scripts.
- Cross-repo files: the shared-files sync and `templates/`, `.github/repos.json`, `.github/repo-settings.json`, `LICENSE`, the Renovate preset `default.json` and its stub `templates/renovate.json`.

GitHub also reads a repo named `.github` in the org. It gives default community files such as `CONTRIBUTING.md` to repos that have none. Renovate reads `default.json` there through `github>fayers-ai/.github`. Issue [#305](https://github.com/fayers-ai/ci/issues/305) plans central repo settings and rulesets. Its files need a home.

The org is on GitHub Free, so org rulesets return 403. Each repo keeps its own ruleset. Central files can only be data that a workflow applies.

## Options

1. Stay in `ci`. No move. The `ci` repo stays the one registry and the one place callers look.
2. Move all to `.github`. Workflows, actions and data all live in `fayers-ai/.github`.
3. Split. Workflows and actions stay in `ci`. The cross-repo files move to `fayers-ai/.github`.

## Cost

Facts read from this repo:

- `.github/repos.json` is read by the sync, release, upgrade smoke and prompt checks workflows, by `codeowner-review`, `pr-template-check`, `shared-files.js`, `copilot-setup-steps.js` and `repo-refs.js`. It also holds the `ci` name. Callers get a copy through the sync.
- `renovate.json` and `templates/renovate.json` extend `github>fayers-ai/ci`. Each caller needs a new `extends` of `github>fayers-ai/.github`. The sync can write it, because it already writes `templates/renovate.json` to every caller.
- Eight shared workflows take the `ci` name from `job.workflow_repository`. A split changes nothing there while the workflows stay in `ci`. Option 2 needs `uses:` edits in every caller workflow, and every `repos.json` `ci` value changes.
- `sync-shared-files.yml`, `shared-files.js` and `shared-files.json` read the templates from the `ci` checkout. A split needs a second checkout of `.github`, or the sync workflow moves with the files.
- `repo-refs.js` rewrites and checks refs to the registry `ci` name. It reads the registry at the `ci` main. A split adds a second repo name to the registry, and `--fix`, `--check` and `--verify` handle it.
- `pr-template-check` compares each caller's synced files with `ci`. It reads from the repo that holds them, so its source changes.
- `repo-settings.json` is read by `repo-settings.js` and `repo-settings.yml`. Both move together, or the workflow reads the file from the other repo.
- `LICENSE` and `CONTRIBUTING` are not the same. GitHub gives `CONTRIBUTING` as a default from `.github`, so it needs no copy in each caller. It does not default `LICENSE`.

## Decision

Option 3, with one rule: `ci` holds only CI things.

- `fayers-ai/ci` holds the reusable workflows, composite actions and CI scripts.
- `fayers-ai/.github` holds the non-CI shared files. These are the files in `.github/shared-files.json` that are not CI, such as `AGENTS.shared.md`, the PR templates and the Renovate preset.
- The sync workflow stays in `ci`. It reads the non-CI files from `fayers-ai/.github`.
- A check in `ci` fails when a PR adds a non-CI file to the synced files in `ci`. New non-CI files can only be added in `.github`.

The gain is a clear boundary. A reader knows where a file lives from its kind, and `ci` review stays about CI.

`repo-settings.json` is applied by a workflow. It moves with its workflow or is read from `.github`, as the Cost list says.

## Plan

Do the move as its own PRs, in this order. This ADR moves no files.

1. Update `upgrade-smoke-versions.sh` and the other consumers that treat every `repos.json` entry as a released tool, so they skip `.github`. Then add the existing `fayers-ai/.github` repo to `repos.json`.
2. Move the non-CI files and update the sync, `shared-files.json` and `repo-refs.js`.
3. Let the sync PR change each caller's `extends`. Keep the old `ci` preset until every caller merges.
4. Change `renovate.json` in `ci` to extend the new preset, since the sync does not reach `ci`. Then remove the old files from `ci`.
5. Add the `ci` check that blocks new non-CI synced files.

Option 1 and option 2 are not chosen. Option 1 leaves non-CI files mixed with CI. Option 2 changes every `uses:` ref.
