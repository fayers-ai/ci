# 0001 Automatic issue triage

## Status

Proposed

## Context

New issues in fayers-ai get no triage. The issue-sweep worker filed prompts#3082, prompts#3084 and prompts#3085 as duplicates, because its search missed the originals. The only issue automation in this repo is the board sync in `project-automation.yml`. Tracked in #314.

GitHub Models is retired. `actions/ai-inference` now runs the Copilot CLI and needs a PAT secret. The duplicate detection Actions that exist are third-party and need provider keys. The installation rate limit has been hit before by `workflow_run` fan-out, so each new trigger must stay small.

## Decision

Build triage in three phases, each behind its own PR:

1. Duplicate detection on `issues: opened`. A script searches open and closed issues across the org for candidates. An LLM judges only those candidates, with one call per new issue. The workflow comments with the likely original and suggests the `duplicate` label. It never closes an issue.
2. Auto labels. Set the issue type, an area label, Priority and Effort from a fixed list, only when the value is empty.
3. Grouping. A scheduled run proposes parents and sub-issues. It runs as the existing `fayers-ai-ci` GitHub App, with a token minted by `actions/create-github-app-token`. It does not run as the `fai-prompts` agent identity, which is only for changes from the user and the user's local agents. This is a user decision, so #314 differs: grouping runs on Actions, not on the user's machine. It uses no PAT. It creates a parent only after approval.

Third-party duplicate detection Actions are not used.

## Consequences

Public repos get free Actions minutes, so the cost is the AI credits that the model calls use. The `issues: opened` trigger adds about one run per issue. The sub-issues API needs one owner and has a secondary rate limit, so grouping runs once a day, not on each issue. A wrong LLM judgement costs one comment, not a closed issue.

## Estimated cost

All values are estimates, except the issue counts and the price.

- Volume, measured with `gh api search/issues` for `org:fayers-ai is:issue`: 55 (Aug), 11 (Sep), 20 (Oct), 168 (Nov) and 872 for 1 to 12 Dec. The Dec peak is mostly sweep-worker issues, so it is the upper bound. Planning figure: 170 issues a month, 2,200 at the Dec pace.
- Price: Copilot bills usage in GitHub AI credits, and 1 credit is $0.01. Each token is priced per model, per 1 million tokens. See [Models and pricing for GitHub Copilot](https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing) and [Usage-based billing for individuals](https://docs.github.com/en/copilot/concepts/billing-and-usage/individuals/billing). The two example models are GPT-5.4 nano, a lightweight model at $0.20 input and $1.25 output, and GPT-5.3-Codex, a powerful model at $1.75 input and $14.00 output.
- Phase 1: 1 call per issue, about 3,000 input tokens (the issue and up to 10 candidates) and 300 output tokens.
- Phase 2: 1 call per issue, about 1,500 input tokens and 150 output tokens. It is counted as a separate call here, though it can share the phase 1 call.
- Phase 3: 1 agent run a day, about 20,000 input tokens and 2,000 output tokens, so about 30 runs a month. It runs on Actions as the App, not on the user's machine, so it uses Actions minutes and AI credits.
- Tokens: phases 1 and 2 use about 4,500 input and 450 output tokens per issue. Phase 3 uses about 600,000 input and 60,000 output tokens a month. At 170 issues that is about 1.4 million input and 0.14 million output tokens a month. At 2,200 issues it is about 10.5 million input and 1.05 million output tokens.
- Credits: with GPT-5.4 nano, about $0.44 a month (44 credits) at 170 issues and about $3.41 at 2,200. With GPT-5.3-Codex, about $4.30 at 170 issues and about $33 at 2,200. Cached input is not counted, so these are upper bounds. The plan allowance of AI credits comes off these.
- Actions: public repos have free minutes. Counted anyway, at 1 minute per run, phases 1 and 2 are 2 minutes per issue, so 340 minutes a month at 170 issues and 4,400 at 2,200. Phase 3 is 1 run a day, so 30 minutes. The total is about 370 and 4,430 minutes. The first fits the 2,000 free minutes of a private repo. The second does not.
- Rate limit: the `ci-token-fanout` incidents ran at about 800 runs an hour. Even the Dec pace adds about 3 runs an hour, so triage does not add meaningful load.
