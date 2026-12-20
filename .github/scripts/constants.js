const RELEASE_BRANCH_PREFIX = 'release-please--branches--';
const RELEASE_BRANCH = `${RELEASE_BRANCH_PREFIX}main`;
const SHARED_FILES_BRANCH = 'bot/shared-files';
const COPILOT_REVIEWER = 'copilot-pull-request-reviewer[bot]';
// Workflow event filters that the fayers-ai-bot receiver mirrors. WEBHOOK_ACTIONS holds the actions each event's workflow
// trigger takes: pr-event.yml and project-automation.yml, plus the default opened, synchronize and reopened that CI runs on
// and relays as reconcile. project-automation.yml takes only check runs that completed with one of
// FAILED_CHECK_RUN_CONCLUSIONS, and pr-event.yml skips a bot's labeled or unlabeled event for BOT_STATE_LABELS.
// The automate job relays only completed RECONCILE_WORKFLOW runs of a pull_request, and takes only the
// repository_dispatch actions in DISPATCH_ACTIONS.
const CI_PULL_REQUEST_ACTIONS = ['opened', 'synchronize', 'reopened'];
const WEBHOOK_ACTIONS = {
  pull_request: [...CI_PULL_REQUEST_ACTIONS, 'ready_for_review', 'converted_to_draft', 'edited', 'labeled', 'unlabeled', 'enqueued', 'dequeued', 'closed'],
  pull_request_review: ['submitted', 'dismissed'],
  issue_comment: ['created', 'edited', 'deleted'],
  issues: ['opened', 'closed', 'reopened', 'transferred', 'status_changed'],
  check_run: ['completed'],
  workflow_run: ['completed'],
  repository_dispatch: ['rebase-queue', 'dependencies-recheck', 'threads-recheck'],
  merge_group: ['checks_requested'],
};
// Events the receiver takes that no workflow triggers on: a thread resolved or unresolved, and a reply in a thread.
const BOT_ONLY_ACTIONS = {
  pull_request_review_thread: ['resolved', 'unresolved'],
  pull_request_review_comment: ['created'],
};
const RECONCILE_WORKFLOW = 'CI';
// GitHub sends no review event for Copilot's reviews; its review run finishing is the signal, as REVIEW_WORKFLOWS in pipeline.js reads it.
const COPILOT_REVIEW_WORKFLOW = 'Running Copilot Code Review';
// The fayers-ai-bot App's own login, whose comments the receiver ignores.
const BOT_LOGIN = 'fayers-ai-bot[bot]';
const DISPATCH_ACTIONS = ['dependencies-recheck', 'threads-recheck'];
const FAILED_CHECK_RUN_CONCLUSIONS = ['failure', 'timed_out'];
// The labels whose events from the bot itself still run the pipeline: a tier change reruns the review gate, and dropping
// blocked:conflicts requeues the PR. Every other label the bot adds or removes changes nothing the pipeline reads.
const BOT_LABEL_EVENTS = ['review:agent', 'review:human', 'review:maintainers', 'blocked:conflicts'];
// The pull_request actions whose steps read only the live PR, so a burst of them on one PR runs once. Actions whose steps
// read the event itself stay apart: opened and ready_for_review (the Copilot review request), labeled (the dequeue of a
// blocked label) and the rest.
const MERGEABLE_PR_ACTIONS = ['synchronize', 'edited'];
const BOT_STATE_LABELS = ['blocked', 'blocked:checks', 'blocked:changes-requested', 'blocked:dependencies', 'blocked:threads', 'pending:approval', 'approved:agent', 'pending:merge-queue'];
const RENOVATE_SAFE_BRANCHES = ['renovate/all-minor-patch', 'renovate/biome', 'renovate/github-actions', 'renovate/lock-file-maintenance', 'renovate/pi-extensions'];

module.exports = { RELEASE_BRANCH_PREFIX, RELEASE_BRANCH, SHARED_FILES_BRANCH, COPILOT_REVIEWER, CI_PULL_REQUEST_ACTIONS, WEBHOOK_ACTIONS, BOT_ONLY_ACTIONS, RECONCILE_WORKFLOW, COPILOT_REVIEW_WORKFLOW, BOT_LOGIN, DISPATCH_ACTIONS, FAILED_CHECK_RUN_CONCLUSIONS, BOT_STATE_LABELS, BOT_LABEL_EVENTS, MERGEABLE_PR_ACTIONS, RENOVATE_SAFE_BRANCHES };
