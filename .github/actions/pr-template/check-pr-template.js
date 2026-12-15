const fs = require('node:fs');
const path = require('node:path');
const { findStickyComment, upsertStickyComment } = require('../../scripts/sticky-comment.js');
const { parseTemplateSections, findBodyIssues, countWords, isLockfile, findYappyTier, yappyTiers } = require('../../scripts/pr-body.js');
const { renderFiles } = require('../../scripts/shared-files.js');
const { listFiles } = require('../pr-automation/data/pr-data.js');
const { keepInputsFrom, keepWithInputs } = require('../../scripts/keep-with-inputs.js');

const STATUS_CONTEXT = 'pr-template-check';
const MARKER = `<!-- ${STATUS_CONTEXT} -->`;
const YAPPY_MARKER = '<!-- pr-yappy-check -->';
const { SHARED_FILES_BRANCH, RELEASE_BRANCH } = require('../../scripts/constants.js');
const SKIPPED_BRANCHES = new Set([SHARED_FILES_BRANCH, RELEASE_BRANCH]);
const { ci: CI_REPO, shared: SHARED_REPO } = require('../../repos.json');
const CANONICAL_ROOT = path.join(__dirname, '..', '..', '..');
const TEST_FILE = /(^|\/)(tests?|__tests__)\/|(^|\/)test_[^/]*$|[._-]tests?\.[^/]+$/;

const kindOf = (file) => (TEST_FILE.test(file.filename) ? 'test' : 'code');
const patchLines = (file, sign) => (file.patch || '').split('\n').filter((l) => l[0] === sign).map((l) => l.slice(1).trim());

function removedLines(files) {
  const removed = new Map();
  for (const file of files) {
    for (const text of patchLines(file, '-')) removed.set(text, [...(removed.get(text) || []), kindOf(file)]);
  }
  return removed;
}

function countLines(files) {
  const kept = files.filter((f) => !isLockfile(f.filename));
  const removed = removedLines(kept);
  const counts = { code: { added: 0, deleted: 0 }, test: { added: 0, deleted: 0 } };
  for (const file of kept) {
    const count = counts[kindOf(file)];
    if (file.patch === undefined) {
      count.added += file.additions;
      count.deleted += file.deletions;
    }
    for (const text of patchLines(file, '+')) {
      if (removed.get(text)?.length && /\w/.test(text)) removed.get(text).pop();
      else count.added += 1;
    }
  }
  for (const kinds of removed.values()) {
    for (const kind of kinds) counts[kind].deleted += 1;
  }
  return counts;
}

function yappyComment(tier, words, total, counts, moreTests) {
  const lines = tier ? [`This PR is ${tier.label}.\n`, `- What + Why: ${words} words (${tier.label} above ${tier.words})`] : [];
  const tierSuffix = tier ? `${tier.label} above ${tier.lines} total, ` : '';
  lines.push(`- Changed lines: ${total} (${tierSuffix}moved lines and lockfiles excluded)`);
  for (const [kind, { added, deleted }] of Object.entries(counts)) {
    const net = added - deleted;
    lines.push(`- ${kind[0].toUpperCase()}${kind.slice(1)} lines: +${added} new / -${deleted} old (net ${net > 0 ? '+' : ''}${net})`);
  }
  if (moreTests) lines.push('- More test lines than code is kinda CRAZY');
  return lines.join('\n');
}

async function checkYappy({ github, context, body, files }) {
  const pr = context.payload.pull_request;
  const words = countWords(body || '');
  const counts = countLines(files);
  const total = counts.code.added + counts.code.deleted + counts.test.added + counts.test.deleted;
  const tier = findYappyTier(words, total);
  const issue = { owner: context.repo.owner, repo: context.repo.repo, issue_number: pr.number };

  for (const { name } of pr.labels || []) {
    if (name !== tier?.label && yappyTiers.some((t) => t.label === name)) {
      await github.rest.issues.removeLabel({ ...issue, name });
    }
  }

  const moreTests = counts.test.added > counts.code.added;
  const existing = await findStickyComment(github, context, YAPPY_MARKER);
  if (tier || moreTests) {
    if (tier) await github.rest.issues.addLabels({ ...issue, labels: [tier.label] });
    await upsertStickyComment(github, context, YAPPY_MARKER, yappyComment(tier, words, total, counts, moreTests), existing);
  } else if (existing) {
    await upsertStickyComment(github, context, YAPPY_MARKER, 'This PR is no longer yappy.', existing);
  }
}

async function findSharedFileIssues(github, context, files) {
  const deleted = new Set(
    files.map((f) => (f.status === 'removed' ? f.filename : f.status === 'renamed' ? f.previous_filename : null))
  );
  const changed = new Set(files.map((f) => f.filename));
  const { head } = context.payload.pull_request;
  const read = (file) =>
    github.rest.repos
      .getContent({ ...context.repo, path: file, ref: head.sha, mediaType: { format: 'raw' } })
      .then(({ data }) => data, (error) => {
        if (error.status === 404) return null;
        throw error;
      });
  const matches = (copy, { content, keepCallerInputs }, source) => {
    try {
      return copy === (keepCallerInputs ? keepWithInputs(content, copy) : source ? keepInputsFrom(content, source) : content);
    } catch {
      return false;
    }
  };
  const issues = [];
  for (const file of renderFiles(context.repo.repo)) {
    const sourceRepo = file.source === 'shared' ? SHARED_REPO : CI_REPO;
    const hint = `Edit "${file.from}" in ${context.repo.owner}/${sourceRepo}, not this copy.`;
    if (deleted.has(file.to)) {
      issues.push(`"${file.to}" is deleted, but ${sourceRepo} shares it. ${hint}`);
      continue;
    }
    if (!changed.has(file.to)) continue;
    const copy = await read(file.to);
    if (copy !== null && !matches(copy, file, file.inputsFrom && (await read(file.inputsFrom)))) {
      issues.push(`"${file.to}" does not match the ${sourceRepo} copy. ${hint}`);
    }
  }
  return issues;
}

function reporter(github, context) {
  return (state, description) => github.rest.repos.createCommitStatus({ ...context.repo, sha: context.payload.pull_request.head.sha, context: STATUS_CONTEXT, state, description });
}

async function check({ github, context, core, status = false }) {
  if (!status || !context.payload.pull_request) return run({ github, context, core, status });
  try {
    await run({ github, context, core, status });
  } catch (error) {
    await reporter(github, context)('error', `The PR template check could not run: ${error.message}`.slice(0, 140));
    throw error;
  }
}

async function reportIssues({ github, context, core, status, report }, issues, existing) {
  const list = issues.map((m) => `- ${m}`).join('\n');
  if (status) await report('failure', `${issues.length} PR template problem(s), see the PR comment`);
  else core.setFailed(`PR template check failed:\n${list}`);
  await upsertStickyComment(github, context, MARKER, `The PR template check failed:\n\n${list}`, existing);
}

const isSyncOrRelease = (pr, context) => SKIPPED_BRANCHES.has(pr.head.ref) && pr.head.repo?.full_name === `${context.repo.owner}/${context.repo.repo}`;

async function run({ github, context, core, status }) {
  const pr = context.payload.pull_request;
  if (!pr) return;
  const report = reporter(github, context);
  const bot = pr.user?.type === 'Bot';
  if (bot && isSyncOrRelease(pr, context)) {
    if (status) await report('success', 'Bot PRs skip the template check');
    return;
  }
  const body = (await github.rest.pulls.get({ ...context.repo, pull_number: pr.number })).data.body ?? '';
  const files = await listFiles(github, context.repo, pr.number, pr.head?.sha);
  try {
    await checkYappy({ github, context, body, files });
  } catch (error) {
    core.warning(`Yappy check skipped: ${error.message}`);
  }

  const templateSections = parseTemplateSections(fs.readFileSync(path.join(process.env.SHARED_ROOT ?? CANONICAL_ROOT, '.github', 'PULL_REQUEST_TEMPLATE.md'), 'utf8'));
  const issues = [
    ...(bot ? [] : findBodyIssues(templateSections, body)),
    ...(await findSharedFileIssues(github, context, files)),
  ];

  const existing = await findStickyComment(github, context, MARKER);

  if (issues.length > 0) {
    await reportIssues({ github, context, core, status, report }, issues, existing);
    return;
  }

  if (existing) {
    await upsertStickyComment(github, context, MARKER, 'PR template check passed.', existing);
  }
  if (status) await report('success', bot ? 'The synced files match' : 'The PR body follows the template');
}

module.exports = { check };
