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
3. Grouping. A scheduled `fai-prompts` agent run proposes parents and sub-issues. It creates a parent only after approval.

Third-party duplicate detection Actions are not used.

## Consequences

Public repos get free Actions minutes, so the cost is Copilot requests and a PAT secret to keep. The `issues: opened` trigger adds about one run per issue. The sub-issues API needs one owner and has a secondary rate limit, so grouping stays off Actions. A wrong LLM judgement costs one comment, not a closed issue.

## Estimated cost

All values are estimates, except the issue counts and the price.

- Volume, measured with `gh api search/issues` for `org:fayers-ai is:issue`: 55 (Aug), 11 (Sep), 20 (Oct), 168 (Nov) and 872 for 1 to 12 Dec. The Dec peak is mostly sweep-worker issues, so it is the upper bound. Planning figure: 170 issues a month, 2,200 at the Dec pace.
- Price: a premium Copilot request costs $0.04 beyond the plan allowance, per the [GitHub Docs](https://docs.github.com/en/copilot/concepts/billing/copilot-requests) (a legacy page, so recheck it). A model with a multiplier above 1 costs that many requests per call.
- Phase 1: 1 call per issue, about 3,000 input tokens (the issue and up to 10 candidates) and 300 output tokens.
- Phase 2: 1 call per issue, about 1,500 input tokens and 150 output tokens. It can share the phase 1 call.
- Phase 3: 1 agent run a day, about 20,000 input tokens and 2,000 output tokens, so about 30 requests a month.
- Requests: about 2 per issue at a multiplier of 1, plus 30. That is about $14 a month at 170 issues and about $190 at 2,200. The first 300 requests a month of a Pro plan are included.
- Actions: public repos have free minutes. Counted anyway, one 1-minute run per phase per issue is about 340 minutes a month at 170 issues, and 4,400 at 2,200. The first fits the 2,000 free minutes of a private repo. The second does not.
- Rate limit: the `ci-token-fanout` incidents ran at about 800 runs an hour. Even the Dec pace adds about 3 runs an hour, so triage does not add meaningful load.
