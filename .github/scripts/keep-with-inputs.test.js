const test = require('node:test');
const assert = require('node:assert/strict');
const { keepWithInputs } = require('./keep-with-inputs.js');

const template = `jobs:
  automate:
    permissions:
      checks: read
    uses: owner/ci/.github/workflows/pr-automation.yml@main
    secrets:
      TOKEN: \${{ secrets.TOKEN }}
`;

test('keeps the with block of the target job after the uses line', () => {
  const target = `jobs:
  automate:
    uses: owner/ci/.github/workflows/pr-automation.yml@main
    with:
      sample-input: |
        src/**
        docs/**

      other: 'x'
`;
  assert.equal(
    keepWithInputs(template, target),
    `jobs:
  automate:
    permissions:
      checks: read
    uses: owner/ci/.github/workflows/pr-automation.yml@main
    with:
      sample-input: |
        src/**
        docs/**

      other: 'x'
    secrets:
      TOKEN: \${{ secrets.TOKEN }}
`,
  );
});

test('keeps the with block of every job and reads any indentation', () => {
  const twoJobs = `jobs:
    first:
        uses: a/b/.github/workflows/one.yml@main
    second:
        uses: a/b/.github/workflows/two.yml@main
`;
  const target = `jobs:
    first:
        uses: a/b/.github/workflows/one.yml@v1
        with:
            one: 1
    second:
        with:
            two: |
                a
                b
        uses: a/b/.github/workflows/two.yml@v1
`;
  assert.equal(
    keepWithInputs(twoJobs, target),
    `jobs:
    first:
        uses: a/b/.github/workflows/one.yml@main
        with:
            one: 1
    second:
        uses: a/b/.github/workflows/two.yml@main
        with:
            two: |
                a
                b
`,
  );
});

test('returns the template when the target has no with block', () => {
  assert.equal(keepWithInputs(template, 'jobs:\n  automate:\n    uses: x/y/z.yml@main\n'), template);
});

test('returns the template when the target is empty', () => {
  assert.equal(keepWithInputs(template, ''), template);
});

const mergeError = (target, tmpl = template) => assert.throws(() => keepWithInputs(tmpl, target), Error);

test('reads a CRLF target and a job line with a comment', () => {
  const target = 'jobs: # c\r\n  automate: # x\r\n    uses: a/b.yml@v1\r\n    with:\r\n      one: 1\r\n';
  assert.match(keepWithInputs(template, target), /uses: owner[^\n]*\n {4}with:\n {6}one: 1\n {4}secrets:/);
  assert.doesNotMatch(keepWithInputs(template, target), /\r/);
});

test('keeps inputs across comments inside the with block and the job', () => {
  const target = `jobs:
    # deep comment first
  automate:
    uses: a/b.yml@v1
# column zero note
    with:
      one: 1
      # comment at key indent
      extra: 2
      script: |
        echo a
        # last line is a comment
    # trailing job comment
`;
  const result = keepWithInputs(template, target);
  assert.match(result, / {4}with:\n {6}one: 1\n {6}# comment at key indent\n {6}extra: 2\n {6}script: \|\n {8}echo a\n {8}# last line is a comment\n {4}secrets:/);
  assert.doesNotMatch(result, /column zero|trailing job/);
});

test('fails when the template job has no uses line', () => {
  mergeError('jobs:\n  automate:\n    with:\n      a: 1\n', 'jobs:\n  automate:\n    name: x\n');
});

test('fails when a target job with inputs is missing from the template', () => {
  mergeError('jobs:\n  renamed:\n    uses: a/b.yml@v1\n    with:\n      a: 1\n');
});

test('keeps inputs under a quoted with key', () => {
  assert.match(keepWithInputs(template, 'jobs:\n  automate:\n    uses: a/b.yml@v1\n    "with":\n      a: 1\n'), /"with":\n {6}a: 1\n {4}secrets:/);
});

test('takes the template for a target job and block that carry nothing to keep', () => {
  assert.equal(keepWithInputs(template, 'env:\n  A: 1\njobs:\n  renamed:\n    uses: a/b.yml@v1\n'), template);
});

const workflowTemplate = `name: X

on:
  push:
    branches: [main]
  pull_request_target:
    types: [opened, closed]
  schedule:
    - cron: '*/15 * * * *'

concurrency:
  group: a
  cancel-in-progress: false

jobs:
  automate:
    uses: owner/ci/.github/workflows/pr-automation.yml@main
`;

const markedTarget = `name: X

on:
  push:
    branches: [main]
  pull_request_target:
    types: [opened, closed]
  # keep
  issue_comment:
    types: [created]
  # keep
  pull_request_review:
    types: [submitted]
  schedule:
    - cron: '*/15 * * * *'

# keep
concurrency:
  group: a || b

jobs:
  automate:
    uses: owner/ci/.github/workflows/pr-automation.yml@main
`;

test('keeps marked events and a marked concurrency block of the target', () => {
  assert.equal(keepWithInputs(workflowTemplate, markedTarget), markedTarget);
});

test('takes the template copy of an unmarked shared event and concurrency block', () => {
  const changed = workflowTemplate
    .replace('types: [opened, closed]', 'types: [opened, closed, labeled]')
    .replace('cancel-in-progress: false', 'cancel-in-progress: true');
  const result = keepWithInputs(changed, markedTarget.replace('# keep\nconcurrency:', 'concurrency:'));
  assert.match(result, /types: \[opened, closed, labeled\]/);
  assert.match(result, /group: a\n {2}cancel-in-progress: true/);
  assert.doesNotMatch(result, /a \|\| b/);
});

test('fails when an unmarked concurrency block has no template block', () => {
  mergeError(workflowTemplate, workflowTemplate.replace(/concurrency:\n.*\n.*\n\n/, ''));
});

test('fails when an unmarked event of the target is missing from the template', () => {
  mergeError(markedTarget.replace('  # keep\n  issue_comment:', '  issue_comment:'), workflowTemplate);
});

test('takes the target copy of a marked shared event', () => {
  const target = workflowTemplate.replace('  schedule:', "  # keep\n  schedule:").replace("'*/15 * * * *'", "'0 * * * *'");
  assert.match(keepWithInputs(workflowTemplate, target), /# keep\n {2}schedule:\n {4}- cron: '0 \* \* \* \*'/);
});

test('fails when the template removed an event the target still has unmarked', () => {
  mergeError(workflowTemplate, workflowTemplate.replace(/  schedule:\n.*\n/, ''));
});

test('fails when a keep marker is not above an event or the concurrency block', () => {
  mergeError('# keep\njobs:\n  automate:\n    uses: a/b.yml@v1\n');
  mergeError(workflowTemplate.replace('  push:', '  # keep\n  push:').replace('jobs:', '# keep\njobs:'), workflowTemplate);
});

test('fails when a marked event has no on block in the template', () => {
  mergeError('on:\n  # keep\n  workflow_dispatch:\n    a: 1\njobs:\n  automate:\n    uses: a/b.yml@v1\n', 'jobs:\n  automate:\n    uses: a/b.yml@v1\n');
});

test('drops a retired event of the target that the template lacks', () => {
  const tmpl = workflowTemplate.replace(/ {2}pull_request_target:\n.*\n/, '');
  for (const target of [workflowTemplate, workflowTemplate.replace('  pull_request_target:', '  # keep\n  pull_request_target:')]) {
    const result = keepWithInputs(tmpl, target);
    assert.doesNotMatch(result, /pull_request_target|# keep/);
    assert.equal(result, tmpl);
  }
});

test('drops a push trigger the template lacks, as the receiver handles push on a cut-over repo', () => {
  const tmpl = workflowTemplate.replace(/ {2}push:\n.*\n/, '');
  const result = keepWithInputs(tmpl, workflowTemplate.replace(/ {2}pull_request_target:\n.*\n/, ''));
  assert.doesNotMatch(result, /\n {2}push:/);
});
