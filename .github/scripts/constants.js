const RELEASE_BRANCH_PREFIX = 'release-please--branches--';
const RELEASE_BRANCH = `${RELEASE_BRANCH_PREFIX}main`;
const SHARED_FILES_BRANCH = 'bot/shared-files';
const COPILOT_REVIEWER = 'copilot-pull-request-reviewer[bot]';
// Workflow event filters that the fayers-ai-bot receiver mirrors: project-automation.yml takes only check runs that
// completed with one of these conclusions, and pr-event.yml skips a bot's labeled or unlabeled event for these labels.
const FAILED_CHECK_RUN_CONCLUSIONS = ['failure', 'timed_out'];
const BOT_STATE_LABELS = ['blocked', 'blocked:checks', 'blocked:changes-requested', 'blocked:dependencies', 'blocked:threads', 'pending:approval', 'approved:agent', 'pending:merge-queue'];
const RENOVATE_SAFE_BRANCHES = ['renovate/all-minor-patch', 'renovate/biome', 'renovate/github-actions', 'renovate/lock-file-maintenance', 'renovate/pi-extensions'];

module.exports = { RELEASE_BRANCH_PREFIX, RELEASE_BRANCH, SHARED_FILES_BRANCH, COPILOT_REVIEWER, FAILED_CHECK_RUN_CONCLUSIONS, BOT_STATE_LABELS, RENOVATE_SAFE_BRANCHES };
