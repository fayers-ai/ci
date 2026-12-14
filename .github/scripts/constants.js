const RELEASE_BRANCH_PREFIX = 'release-please--branches--';
const RELEASE_BRANCH = `${RELEASE_BRANCH_PREFIX}main`;
const SHARED_FILES_BRANCH = 'bot/shared-files';
const COPILOT_REVIEWER = 'copilot-pull-request-reviewer[bot]';
const RENOVATE_SAFE_BRANCHES = ['renovate/all-minor-patch', 'renovate/biome', 'renovate/github-actions', 'renovate/lock-file-maintenance', 'renovate/pi-extensions'];

module.exports = { RELEASE_BRANCH_PREFIX, RELEASE_BRANCH, SHARED_FILES_BRANCH, COPILOT_REVIEWER, RENOVATE_SAFE_BRANCHES };
