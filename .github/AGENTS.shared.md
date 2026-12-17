# Shared agent instructions

Rules for changing the fayers-ai prompts, ci, hooks and memory repos. Each repo's `AGENTS.md` holds its own rules.
This file lives in [fayers-ai/.github](https://github.com/fayers-ai/.github/blob/main/.github/AGENTS.shared.md) and a sync copies it to the other repos. Edit it there. A CI check fails when a copy differs.

## Commits

- One line, conventional commits (`feat:`, `fix:`, `refactor:`, `docs:`, `chore:`) with a scope where it fits, no body. Match `git log --oneline -20`.

## Pull requests

- In the prompts, hooks and memory repos, open and change a PR as the [contribute skill](https://github.com/fayers-ai/prompts/blob/main/src/llm_prompts/prompts/shared/skills/llm-prompts/contribute.md) says. `fai-prompts contribute --help` lists its commands.
- `main` is protected and merges by squash only.
- Title: `type: subject`. Body: follow `.github/PULL_REQUEST_TEMPLATE.md`, with bullets that say what changed and why, not how. No restating the diff, no process notes, no filler.
- List a PR that must merge first as a `Depends on <PR URL>` line. The `check-dependencies` check fails until that PR merges, and re-checks when it closes.

## Review

- The files under `.github/instructions/` are copies from fayers-ai/.github. Edit them there. A CI check fails when a copy differs.
- Check a change against the repo's design docs and ADRs. A change that replaces a recorded decision adds or updates the ADR in the same PR.
- Run the local `pr-review` loop before a PR is ready, then add the `review:agent` label. Do not wait for a Copilot review.

## UI

- A user action in a UI gets immediate visible feedback, such as a pending state, a spinner or a changed control.

## Design

- Follow the fai design principles in the [fai design README](https://github.com/fayers-ai/prompts/blob/main/docs/design/fai/README.md). A review checks a change against them.
