const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseTemplateSections, findBodyIssues } = require('../../scripts/pr-body.js');
const { check } = require('./check-pr-template.js');
const { renderFiles } = require('../../scripts/shared-files.js');
const { sharedRootFixture } = require('../../scripts/fixture/shared-root.js');
const { owner: OWNER, ci: CI, shared: SHARED, repos: REPOS } = require('../../repos.json');

const TEMPLATE = `## Summary

<!-- Summarize the change. -->

## Rationale

<!-- Explain why. -->

## Dependencies

<!-- Depends on #N -->

## Issues

<!-- Closes #N -->
`;

test('parseTemplateSections extracts ordered sections', () => {
  const parsed = parseTemplateSections(TEMPLATE);
  assert.deepEqual(parsed.sections.map((s) => s.heading), ['Summary', 'Rationale', 'Dependencies', 'Issues']);
});

test('findBodyIssues passes a fully filled-in PR body', () => {
  const parsed = parseTemplateSections(TEMPLATE);
  const body = `## Summary

Added a new widget.

## Rationale

Users asked for it.
`;

  assert.deepEqual(findBodyIssues(parsed, body), []);
});

test('findBodyIssues fails when an entire section is missing', () => {
  const parsed = parseTemplateSections(TEMPLATE);
  const body = `## Summary

Added a new widget.
`;

  const issues = findBodyIssues(parsed, body);
  assert.equal(issues.length, 1);
  assert.match(issues[0], /## Rationale/);
});

test('findBodyIssues fails when a section is left as only the placeholder comment', () => {
  const parsed = parseTemplateSections(TEMPLATE);
  const body = `## Summary

Added a new widget.

## Rationale

<!-- Explain why. -->
`;

  const issues = findBodyIssues(parsed, body);
  assert.ok(issues.some((issue) => /## Rationale.*empty/.test(issue)));
});

test('findBodyIssues fails when a placeholder comment is left in a filled body', () => {
  const parsed = parseTemplateSections(TEMPLATE);
  const body = `## Summary

Added a new widget.

## Rationale

Users asked for it.

## Dependencies

<!-- Depends on #N -->
`;

  const issues = findBodyIssues(parsed, body);
  assert.equal(issues.length, 1);
  assert.match(issues[0], /<!--/);
});

const lines = (prefix, count) => Array.from({ length: count }, (_, i) => `+${prefix} ${i}`).join('\n');
const MARKER = '<!-- pr-yappy-check -->\n';

const ROOT = path.join(__dirname, '..', '..', '..');

process.env.SHARED_ROOT = sharedRootFixture();

async function runCheck({ files, body = '## What\n\nA.\n\n## Why\n\nB.', staleBody = body, labels = [], comments = [], user, core = {}, repo = 'r', copies = {}, headError, status, head = {} }) {
  const calls = [];
  const rendered = new Map(renderFiles(repo).map(({ to, content }) => [to, content]));
  const record = (name, key) => async (args) => calls.push([name, args[key]]);
  const github = {
    paginate: async (method) => (method === github.rest.pulls.listFiles ? files : comments),
    rest: {
      pulls: { listFiles: () => {}, get: async () => ({ data: { body } }) },
      repos: {
        createCommitStatus: async ({ sha, context: name, state }) => calls.push(['status', sha, name, state]),
        getContent: async ({ path: file, ref }) => {
          assert.equal(ref, 'head-sha');
          if (headError) throw Object.assign(new Error('Server Error'), { status: headError });
          if (copies[file] === null) throw Object.assign(new Error('Not Found'), { status: 404 });
          return { data: copies[file] ?? rendered.get(file) };
        },
      },
      issues: {
        removeLabel: record('removeLabel', 'name'),
        addLabels: record('addLabels', 'labels'),
        createComment: record('createComment', 'body'),
        updateComment: record('updateComment', 'body'),
      },
    },
  };
  const pull_request = { number: 7, labels: labels.map((name) => ({ name })), body: staleBody, user, head: { sha: 'head-sha', ref: 'feature', repo: { full_name: `o/${repo}` }, ...head } };
  await check({ github, context: { repo: { owner: 'o', repo }, payload: { pull_request } }, core, status });
  return calls;
}

test('check swaps the yappy label and posts one comment with the tier suffix', async () => {
  const files = [
    { filename: 'src/app.js', patch: `${lines('code', 150)}\n+moved line\n+\n+}` },
    { filename: 'src/old.js', patch: '-moved line\n-}' },
    { filename: 'tests/app.test.js', patch: lines('test', 60) },
    { filename: 'package-lock.json', patch: '+lock' },
    { filename: 'pnpm-lock.yaml', patch: '+lock' },
  ];
  const body = `## What\n\n${'word '.repeat(130)}\n\n## Why\n\nBecause.`;
  const calls = await runCheck({ files, body, labels: ['very yappy'] });

  assert.deepEqual(calls.slice(0, 2), [['removeLabel', 'very yappy'], ['addLabels', ['yappy']]]);
  assert.equal(calls.length, 3);
  assert.match(calls[2][1], /131 words/);
  assert.match(calls[2][1], /- Changed lines: 213 \(yappy above 200 total, moved lines and lockfiles excluded\)/);
  assert.match(calls[2][1], /- Code lines: \+152 new \/ -1 old \(net \+151\)\n- Test lines: \+60 new \/ -0 old \(net \+60\)/);
});

test('check counts the lines of a deleted file toward the tier', async () => {
  const files = [
    { filename: 'src/gone.js', status: 'removed', patch: lines('gone', 150).replaceAll('+', '-') },
    { filename: 'src/app.js', patch: '+code' },
  ];
  const calls = await runCheck({ files });

  assert.deepEqual(calls.slice(0, 1), [['addLabels', ['slightly yappy']]]);
});

test('check ignores a file moved by deleting it and adding it elsewhere', async () => {
  const files = [
    { filename: 'src/old.js', status: 'removed', patch: lines('moved', 150).replaceAll('+', '-') },
    { filename: 'src/new.js', patch: lines('moved', 150) },
  ];
  const calls = await runCheck({ files });

  assert.deepEqual(calls, []);
});

test('check counts additions and deletions of a file without a patch', async () => {
  const files = [{ filename: 'tests/big.test.js', additions: 5, deletions: 500 }];
  const calls = await runCheck({ files });

  assert.deepEqual(calls.slice(0, 1), [['addLabels', ['very yappy']]]);
  assert.match(calls[1][1], /- Test lines: \+5 new \/ -500 old \(net -495\)/);
});

test('check ignores deleted test lines when comparing test to code', async () => {
  const files = [
    { filename: 'src/app.js', patch: lines('code', 2) },
    { filename: 'tests/app.test.js', patch: `+test\n${lines('gone', 5).replaceAll('+', '-')}` },
  ];
  const calls = await runCheck({ files });

  assert.deepEqual(calls, []);
});

test('check warns about more test lines than code without a tier', async () => {
  const files = [
    { filename: 'src/app.js', patch: '+code' },
    { filename: 'tests/app.test.js', patch: `${lines('test', 2)}\n-old 0\n-old 1` },
  ];
  const calls = await runCheck({ files });

  assert.deepEqual(calls.map(([name]) => name), ['createComment']);
  assert.match(calls[0][1], /- Changed lines: 5 \(moved lines and lockfiles excluded\)/);
  assert.match(calls[0][1], /- Code lines: \+1 new \/ -0 old \(net \+1\)\n- Test lines: \+2 new \/ -2 old \(net 0\)/);
  assert.match(calls[0][1], /More test lines than code is kinda CRAZY/);
});

test('check clears an existing warning once the PR is no longer yappy', async () => {
  const files = [{ filename: 'src/app.js', patch: lines('code', 2) }];
  const calls = await runCheck({ files, comments: [{ id: 1, body: `${MARKER}warning` }] });

  assert.deepEqual(calls, [['updateComment', `${MARKER}This PR is no longer yappy.`]]);
});

test('check passes a bot PR whose body ignores the template', async () => {
  const calls = await runCheck({ files: [], body: 'Update dependency', user: { type: 'Bot' } });

  assert.deepEqual(calls, []);
});

test('check fails a bot PR that changes a synced file to a drifted copy', async () => {
  const failures = [];
  const copies = { '.github/PULL_REQUEST_TEMPLATE.md': 'drifted' };
  await runCheck({ files: [{ filename: '.github/PULL_REQUEST_TEMPLATE.md' }], body: 'Update dependency', user: { type: 'Bot' }, copies, core: { setFailed: (message) => failures.push(message) } });

  assert.deepEqual(failures.length, 1);
  assert.match(failures[0], /PULL_REQUEST_TEMPLATE\.md" does not match/);
  assert.doesNotMatch(failures[0], /## What/);
});

for (const ref of ['bot/shared-files', 'release-please--branches--main']) {
  test(`check skips the parity check on a same-repo ${ref} PR with drifted copies`, async () => {
    const failures = [];
    const copies = { '.github/PULL_REQUEST_TEMPLATE.md': 'drifted' };
    const calls = await runCheck({ files: [{ filename: '.github/PULL_REQUEST_TEMPLATE.md' }], user: { type: 'Bot' }, copies, head: { ref }, core: { setFailed: (message) => failures.push(message) } });

    assert.deepEqual([calls, failures], [[], []]);
  });
}

for (const ref of ['bot/shared-files', 'release-please--branches--main']) {
  test(`check posts no yappy label or comment on a same-repo bot ${ref} PR`, async () => {
    const calls = await runCheck({ files: [{ filename: 'src/app.js', patch: lines('code', 300) }], user: { type: 'Bot' }, head: { ref } });

    assert.deepEqual(calls, []);
  });
}

test('check runs the parity check on a fork PR named like the sync branch', async () => {
  const failures = [];
  const copies = { '.github/PULL_REQUEST_TEMPLATE.md': 'drifted' };
  await runCheck({ files: [{ filename: '.github/PULL_REQUEST_TEMPLATE.md' }], user: { type: 'Bot' }, copies, head: { ref: 'bot/shared-files', repo: { full_name: 'fork/r' } }, core: { setFailed: (message) => failures.push(message) } });

  assert.equal(failures.length, 1);
});

test('check fails a human PR with a blank body', async () => {
  for (const body of [null, '', ' \n']) {
    const failures = [];
    const calls = await runCheck({ files: [], body, core: { setFailed: (message) => failures.push(message) } });

    assert.equal(failures.length, 1, JSON.stringify(body));
    assert.match(failures[0], /Missing section: "## What"/);
    assert.deepEqual(calls.map(([name]) => name), ['createComment']);
  }
});

test('check with status posts a pr-template-check status instead of failing the job', async () => {
  const failures = [];
  const core = { setFailed: (message) => failures.push(message) };
  const status = (state) => ['status', 'head-sha', 'pr-template-check', state];
  assert.deepEqual(await runCheck({ files: [], status: true, core }), [status('success')]);
  assert.deepEqual(await runCheck({ files: [], body: 'Update dependency', user: { type: 'Bot' }, status: true, core }), [status('success')]);
  assert.deepEqual((await runCheck({ files: [], body: '', status: true, core })).filter(([name]) => name === 'status'), [status('failure')]);
  const drifted = { files: [{ filename: '.github/PULL_REQUEST_TEMPLATE.md' }], user: { type: 'Bot' }, copies: { '.github/PULL_REQUEST_TEMPLATE.md': 'drifted' }, status: true, core };
  assert.deepEqual((await runCheck(drifted)).filter(([name]) => name === 'status'), [status('failure')]);
  assert.deepEqual(await runCheck({ ...drifted, head: { ref: 'bot/shared-files', repo: null } }).then((calls) => calls.filter(([name]) => name === 'status')), [status('failure')]);
  assert.deepEqual(failures, []);
});

test('check with status posts an error status when the check cannot run', async () => {
  const calls = [];
  const github = {
    paginate: async () => [],
    rest: { pulls: { get: async () => { throw new Error('boom'); } }, repos: { createCommitStatus: async ({ context: name, state }) => calls.push([name, state]) } },
  };
  const context = { repo: { owner: 'o', repo: 'r' }, payload: { pull_request: { number: 7, head: { sha: 'head-sha' } } } };
  await assert.rejects(check({ github, context, core: {}, status: true }), /boom/);
  assert.deepEqual(calls, [['pr-template-check', 'error']]);
});

test('check validates the live PR body, not the event payload body', async () => {
  const failures = [];
  const calls = await runCheck({ files: [], body: '## What\n\nA.', staleBody: '## What\n\nA.\n\n## Why\n\nB.', core: { setFailed: (message) => failures.push(message) } });

  assert.equal(failures.length, 1);
  assert.match(failures[0], /Missing section: "## Why"/);
  assert.deepEqual(calls.map(([name]) => name), ['createComment']);
});

test(`check fails a PR whose shared PR body files differ from the ${CI} copies`, async () => {
  const failures = [];
  await runCheck({
    files: [{ filename: '.github/PULL_REQUEST_TEMPLATE.md' }, { filename: '.github/pr-body.json' }, { filename: '.github/scripts/pr-body.js' }],
    copies: { '.github/PULL_REQUEST_TEMPLATE.md': '## What\n', '.github/pr-body.json': '{}' },
    core: { setFailed: (message) => failures.push(message) },
  });

  assert.equal(failures.length, 1);
  assert.match(failures[0], new RegExp(`"\\.github\\/PULL_REQUEST_TEMPLATE\\.md" does not match the ${SHARED} copy`));
  assert.match(failures[0], new RegExp(`"\\.github\\/pr-body\\.json" does not match the ${CI} copy`));
  assert.doesNotMatch(failures[0], /pr-body\.js"/);
});

test('check skips a shared file that the PR does not change', async () => {
  const failures = [];
  await runCheck({ files: [{ filename: 'src/app.js' }], copies: { '.github/pr-body.json': '{}' }, core: { setFailed: (message) => failures.push(message) } });

  assert.deepEqual(failures, []);
});

test(`check compares no shared files on ${CI} itself`, async () => {
  const failures = [];
  await runCheck({ files: [], repo: CI, copies: { '.github/pr-body.json': null }, core: { setFailed: (message) => failures.push(message) } });

  assert.deepEqual(failures, []);
});

test('check skips a shared file that the PR head lacks, even when its base has it', async () => {
  const failures = [];
  await runCheck({
    files: [{ filename: '.github/pr-body.json' }, { filename: '.github/scripts/pr-body.js' }],
    copies: { '.github/pr-body.json': null, '.github/scripts/pr-body.js': 'drifted' },
    core: { setFailed: (message) => failures.push(message) },
  });

  assert.equal(failures.length, 1);
  assert.doesNotMatch(failures[0], /pr-body\.json/);
  assert.match(failures[0], new RegExp(`"\\.github\\/scripts\\/pr-body\\.js" does not match the ${CI} copy`));
});

test('check fails a PR that deletes or renames a shared file', async () => {
  const failures = [];
  await runCheck({
    files: [
      { filename: '.github/pr-body.json', status: 'removed' },
      { filename: 'docs/agents.md', status: 'renamed', previous_filename: '.github/AGENTS.shared.md' },
    ],
    copies: { '.github/pr-body.json': null, '.github/AGENTS.shared.md': null },
    core: { setFailed: (message) => failures.push(message) },
  });

  assert.equal(failures.length, 1);
  assert.match(failures[0], new RegExp(`"\\.github\\/pr-body\\.json" is deleted, but ${CI} shares it`));
  assert.match(failures[0], new RegExp(`"\\.github\\/AGENTS\\.shared\\.md" is deleted, but ${SHARED} shares it`));
});

test('check names the source repo and file for a shared-source copy', async () => {
  const failures = [];
  await runCheck({
    files: [{ filename: '.github/PULL_REQUEST_TEMPLATE.md' }, { filename: '.github/pr-body.json', status: 'removed' }],
    copies: { '.github/PULL_REQUEST_TEMPLATE.md': '## What\n' },
    core: { setFailed: (message) => failures.push(message) },
  });

  assert.match(failures[0], new RegExp(`does not match the ${SHARED} copy\\. Edit "\\.github\\/PULL_REQUEST_TEMPLATE\\.md" in o\\/${SHARED}, not this copy`));
  assert.match(failures[0], new RegExp(`is deleted, but ${CI} shares it\\. Edit "\\.github\\/pr-body\\.json" in o\\/${CI}, not this copy`));
});

test('check rejects when reading the PR copy fails for a reason other than a missing file', async () => {
  await assert.rejects(runCheck({ files: [{ filename: '.github/pr-body.json' }], headError: 500 }), /Server Error/);
});

test('check fails a PR whose copy differs from the shared file rendered for its repo', async () => {
  const failures = [];
  const callerCopy = (file) =>
    fs.readFileSync(path.join(ROOT, '.github', 'workflows', file), 'utf8').replace('uses: ./', `uses: ${OWNER}/${CI}/`).replace('pr-automation.yml\n', 'pr-automation.yml@main\n    with:\n      own-input: kept\n');
  await runCheck({
    files: ['release-please-config.json', '.github/workflows/project-automation.yml', '.github/workflows/ci-requested.yml'].map((filename) => ({ filename })),
    repo: REPOS.find(({ package: pkg }) => pkg === 'cline-hooks').repo,
    copies: {
      'release-please-config.json': fs.readFileSync(path.join(process.env.SHARED_ROOT, 'templates', 'release-please-config.json'), 'utf8'),
      '.github/workflows/project-automation.yml': callerCopy('project-automation.yml'),
      '.github/workflows/ci-requested.yml': callerCopy('ci-requested.yml'),
    },
    core: { setFailed: (message) => failures.push(message) },
  });

  assert.equal(failures.length, 1);
  assert.match(failures[0], new RegExp(`"release-please-config\\.json" does not match the ${SHARED} copy`));
  assert.doesNotMatch(failures[0], /project-automation|ci-requested/);
});
