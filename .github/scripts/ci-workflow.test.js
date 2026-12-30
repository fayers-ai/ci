const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { tempDir } = require('./temp-dir.js');
const { plan } = require('../../automation/pipeline.js');
const { planArgs } = require('../../automation/plan-args.js');

process.env.SHARED_ROOT = require('./fixture/shared-root.js').sharedRootFixture();

const ciWorkflow = fs.readFileSync(path.join(__dirname, '..', 'workflows', 'ci.yml'), 'utf8');

test('ci.yml gives each pull request one group and each other run its own group', () => {
  assert.match(
    ciWorkflow,
    /^concurrency:\n {2}group: ci-\$\{\{ github\.event\.pull_request\.number \|\| github\.run_id \}\}\n {2}cancel-in-progress: true$/m,
  );
});

const read = (...parts) => fs.readFileSync(path.join(__dirname, '..', '..', ...parts), 'utf8');

test('project-automation.yml runs on a failed check run, with its own group that never cancels', () => {
  const workflow = read('.github', 'workflows', 'project-automation.yml');
  assert.match(workflow, /\n {2}check_run:\n {4}types: \[completed\]\n/);
  assert.match(workflow, /github\.event_name == 'check_run' && format\('check-run-\{0\}', github\.event\.check_run\.id\)/);
  assert.match(workflow, /\n {4}if: \(github\.event_name != 'check_run' \|\| contains\(fromJSON\('\["failure", "timed_out"\]'\), github\.event\.check_run\.conclusion\)\) && !\(github\.event\.workflow_run\.path == '\.github\/workflows\/pr-event\.yml' && github\.event\.workflow_run\.head_repository\.full_name == github\.repository\)\n/);
  assert.match(workflow, /\n {4}permissions:\n {6}actions: read\n/);
});

test('pr-automation.yml asks for no permission above what its callers grant', () => {
  const levels = { none: 0, read: 1, write: 2 };
  const grants = (file) => {
    const block = read('.github', 'workflows', file).match(/\n {4}permissions:\n((?: {6}[\w-]+: \w+\n)+)/)[1];
    return Object.fromEntries([...block.matchAll(/ {6}([\w-]+): (\w+)\n/g)].map(([, name, level]) => [name, level]));
  };
  for (const file of ['project-automation.yml', 'ci-requested.yml']) {
    const caller = grants(file);
    for (const [name, level] of Object.entries(grants('pr-automation.yml'))) {
      assert.ok(levels[level] <= levels[caller[name] ?? 'none'], `${file} ${name}: ${level}`);
    }
  }
});

test('pr-automation.yml skips a workflow_run event of a cancelled run or a push', () => {
  assert.match(read('.github', 'workflows', 'pr-automation.yml'), /\n {4}if: [^\n]*&& github\.event\.workflow_run\.conclusion != 'cancelled' && github\.event\.workflow_run\.event != 'push' &&/);
});

test('project automation and the size comment caller cancel a superseded workflow_run run of the same PR', () => {
  assert.match(read('.github', 'workflows', 'project-automation.yml'), /format\('run-\{0\}-\{1\}', github\.event\.workflow_run\.name, github\.event\.workflow_run\.pull_requests\[0\]\.number \|\| github\.event\.workflow_run\.head_sha\)/);
  assert.match(read('.github', 'workflows', 'project-automation.yml'), /cancel-in-progress: [^\n]*github\.event_name == 'workflow_run' && github\.event\.workflow_run\.path != /);
  assert.match(read('templates', 'workflows', 'size-comment.yml'), /group: size-comment-\$\{\{ github\.event\.workflow_run\.pull_requests\[0\]\.number \|\| github\.event\.workflow_run\.id \}\}\n {2}cancel-in-progress: true/);
});

test('sync-shared-files.yml runs on a change to every file of the manifest', () => {
  const sync = read('.github', 'workflows', 'sync-shared-files.yml');
  for (const { from, source = 'ci' } of JSON.parse(read('.github', 'shared-files.json'))) {
    if (source !== 'ci') continue;
    assert.ok(sync.includes(`      - ${from}\n`), from);
  }
  assert.match(sync, /include: \$\{\{ fromJSON\(needs\.plan\.outputs\.repos\) \}\}/);
  assert.match(sync, /jq -c '\.repos \+ \[\{repo: \.ci\}\]' \.github\/repos\.json/);
  const { repos } = JSON.parse(read('.github', 'repos.json'));
  for (const key of ['repo', 'package']) {
    assert.equal(new Set(repos.map((entry) => entry[key])).size, repos.length, key);
  }
  for (const { repo, 'paths-dir': dir } of repos) {
    assert.ok(dir.startsWith('src/'), repo);
  }
});

test('sync-shared-files.yml rewrites repo refs from the old repos.json copy before it writes the new one', () => {
  const sync = read('.github', 'workflows', 'sync-shared-files.yml');
  const fix = sync.indexOf('node .github/scripts/repo-refs.js --fix --from "$old" --to .github/repos.json target');
  assert.ok(sync.includes('old="target/$DIRECTORY/repos.json"'));
  assert.ok(fix > 0 && fix < sync.indexOf('node .github/scripts/shared-files.js target'));
  assert.ok(sync.includes('      - .github/scripts/repo-refs.js\n'));
});

test('sync-shared-files.yml opens its PR with the agent review tier label', () => {
  const { TIERS } = require('../actions/pr-automation/tiers.js');
  const step = read('.github', 'workflows', 'sync-shared-files.yml').split('uses: peter-evans/create-pull-request@')[1].split('\n      - ')[0];
  const label = /\n {10}labels: (\S+)\n/.exec(step)?.[1];
  assert.equal(label, 'review:agent');
  assert.ok(Object.hasOwn(TIERS, label));
});

test('sync-shared-files.yml runs when the Copilot setup steps change', () => {
  const sync = read('.github', 'workflows', 'sync-shared-files.yml');
  for (const file of ['templates/copilot-setup-steps.yml', '.github/scripts/copilot-setup-steps.js']) {
    assert.ok(sync.includes(`      - ${file}\n`), file);
  }
});

test('upgrade-smoke.yml reads repos.json and .node-version at its own commit', () => {
  const smoke = read('.github', 'workflows', 'upgrade-smoke.yml');
  assert.match(smoke, /for file in \.github\/repos\.json \.node-version \.github\/scripts\/upgrade-smoke-hooks\.sh \.github\/scripts\/upgrade-smoke-versions\.sh; do/);
  assert.match(smoke, /sh "\$RUNNER_TEMP\/upgrade-smoke-hooks\.sh" cline-hook\n/);
  assert.doesNotMatch(smoke, /hook_event_name/);
  assert.match(smoke, /raw\.githubusercontent\.com\/\$WORKFLOW_REPO\/\$WORKFLOW_SHA\/\$file/);
  assert.match(smoke, /WORKFLOW_REPO: \$\{\{ job\.workflow_repository \}\}\n\s+WORKFLOW_SHA: \$\{\{ job\.workflow_sha \}\}/);
  assert.match(smoke, /node-version-file: \$\{\{ runner\.temp \}\}\/\.node-version/);
  assert.match(smoke, /sh "\$RUNNER_TEMP\/upgrade-smoke-versions\.sh" --find "\$RUNNER_TEMP\/repos\.json"/);
});

test('upgrade-smoke.yml runs the Ubuntu steps on macOS when the plan job picks them, skips both on the release PR, under the same check names', () => {
  const smoke = read('.github', 'workflows', 'upgrade-smoke.yml');
  assert.match(smoke, /^ {2}upgrade-smoke:\n {4}name: upgrade-smoke \(ubuntu-latest\)\n {4}needs: plan\n {4}if: \$\{\{ !cancelled\(\) && github\.head_ref != 'release-please--branches--main' && needs\.plan\.outputs\.ubuntu != 'false' \}\}\n {4}runs-on: ubuntu-latest\n {4}timeout-minutes: 30\n {4}permissions: &permissions\n[\s\S]*\n {4}env: &env\n[\s\S]*\n {4}steps: &steps\n/m);
  assert.match(smoke, /^ {2}plan:\n {4}if: github\.head_ref != 'release-please--branches--main'\n/m);
  assert.ok(smoke.includes('sh "$RUNNER_TEMP/upgrade-smoke-plan.sh" > "$RUNNER_TEMP/plan"\n'));
  assert.match(smoke, /^ {2}upgrade-smoke-macos:\n {4}name: upgrade-smoke \(macos-latest shard 1\)\n {4}needs: plan\n {4}if: \$\{\{ !cancelled\(\) && github\.head_ref != 'release-please--branches--main' && needs\.plan\.outputs\.macos != 'false' \}\}\n {4}runs-on: macos-latest\n {4}timeout-minutes: &macos-timeout 30\n {4}permissions: \*permissions\n {4}env: \*env\n {4}steps: \*steps\n$/m);
});

test('upgrade-smoke.yml splits the macOS tests over macos-shards jobs and keeps the macOS check name on a job that needs them all', () => {
  const smoke = read('.github', 'workflows', 'upgrade-smoke.yml');
  assert.match(smoke, /^ {6}macos-shards:\n[\s\S]*?default: 1\n {8}type: number\n/m);
  assert.ok(smoke.includes('          if [ "$SHARDS" -gt 1 ]; then\n            export TEST_SHARD="$SHARD/$SHARDS"\n          fi\n'));
  assert.ok(smoke.includes('TEST_SHARD: ${{ matrix.shard }}/${{ inputs.macos-shards }}'));
  assert.ok(smoke.includes('shard: ${{ fromJSON(needs.plan.outputs.shards) }}'));
  assert.ok(smoke.indexOf('      - id: shards\n') > 0 && smoke.indexOf('      - id: shards\n') < smoke.indexOf('      - id: plan\n'));
  assert.match(smoke, /^ {2}upgrade-smoke-macos-result:\n {4}name: upgrade-smoke \(macos-latest\)\n {4}needs: \[plan, upgrade-smoke-macos, upgrade-smoke-macos-shards\]\n/m);
});

test('upgrade-smoke.yml jobs ask for no permission beyond the contents: read its callers grant', () => {
  const smoke = read('.github', 'workflows', 'upgrade-smoke.yml');
  const scopes = [...smoke.matchAll(/^ {4}permissions:(?: &permissions)?\n((?: {6}.+\n)+)/gm)].flatMap((m) => m[1].trim().split('\n').map((l) => l.trim()));
  assert.ok(scopes.length > 0);
  assert.deepStrictEqual([...new Set(scopes)].sort(), ['actions: read', 'contents: read']);
});

test('a failed job of a merge group run cancels the whole run through the cancel-on-failure action in this repo\'s own CI only', () => {
  const action = read('.github', 'actions', 'cancel-on-failure', 'action.yml');
  assert.match(action, /if: github\.event_name == 'merge_group'/);
  assert.match(action, /gh run cancel "\$GITHUB_RUN_ID" --repo "\$GITHUB_REPOSITORY"/);
  for (const name of ['upgrade-smoke.yml', 'name-check.yml']) {
    assert.doesNotMatch(read('.github', 'workflows', name), /cancel-on-failure|actions: write/);
  }
  const ci = read('.github', 'workflows', 'ci.yml');
  assert.match(ci, /- if: failure\(\)\n {8}uses: \.\/\.github\/actions\/cancel-on-failure\n/);
  assert.match(ci, /^ {2}test:\n(?:.*\n)*? {4}permissions:\n {6}actions: write\n {6}contents: read\n/m);
});

test('upgrade-smoke.yml macOS result warns on a job that got no runner, but not in a release merge group or after a runner started', () => {
  const smoke = read('.github', 'workflows', 'upgrade-smoke.yml');
  const step = smoke.slice(smoke.indexOf('  upgrade-smoke-macos-result:'));
  const script = step.slice(step.indexOf('        run: |\n') + '        run: |\n'.length).replace(/^ {10}/gm, '');
  const dir = tempDir('macos-result-');
  fs.writeFileSync(path.join(dir, 'gh'), '#!/bin/sh\ncase "$*" in\n  */compare/*) printf "%s\\n" "$COMMITS" ;;\n  *) printf "%b" "$JOBS" ;;\nesac\n', { mode: 0o755 });
  const run = (env) => spawnSync('bash', ['-c', script], {
    encoding: 'utf8',
    env: { PATH: `${dir}:${process.env.PATH}`, RUNNER_TEMP: dir, GITHUB_REPOSITORY: 'o/r', GITHUB_RUN_ID: '1', GITHUB_RUN_ATTEMPT: '1', GITHUB_EVENT_NAME: 'pull_request', RESULTS: 'cancelled skipped', MACOS_TIMEOUT: '30', COMMITS: 'feat: x', ...env },
  });
  const missed = 'cancelled\t\t0\t0\n';
  const started = 'cancelled\tGitHub Actions 1\t4\t1780\n';
  const lost = 'cancelled\tGitHub Actions 1\t4\t600\n';
  const failure = 'failure\tGitHub Actions 1\t4\t100\n';
  assert.strictEqual(run({ RESULTS: 'success skipped', JOBS: '' }).status, 0);
  const warned = run({ JOBS: missed });
  assert.strictEqual(warned.status, 0);
  assert.match(warned.stdout, /::warning::/);
  assert.strictEqual(run({ JOBS: missed, RESULTS: 'abandoned skipped' }).status, 0);
  assert.strictEqual(run({ JOBS: started }).status, 1);
  assert.strictEqual(run({ JOBS: missed + failure, RESULTS: 'failure skipped' }).status, 1);
  assert.strictEqual(run({ JOBS: missed + started }).status, 1);
  assert.strictEqual(run({ JOBS: lost }).status, 0);
  assert.match(run({ JOBS: lost }).stdout, /::warning::/);
  assert.strictEqual(run({ JOBS: lost + started }).status, 1);
  assert.strictEqual(run({ JOBS: lost + failure, RESULTS: 'failure skipped' }).status, 1);
  assert.strictEqual(run({ JOBS: 'cancelled\tGitHub Actions 1\t4\t1740\n' }).status, 1);
  assert.strictEqual(run({ JOBS: 'cancelled\tGitHub Actions 1\t4\t1739\n' }).status, 0);
  assert.strictEqual(run({ JOBS: missed, GITHUB_EVENT_NAME: 'merge_group', COMMITS: 'chore(main): release 1.0.0' }).status, 1);
  assert.strictEqual(run({ JOBS: missed, GITHUB_EVENT_NAME: 'merge_group' }).status, 0);
  const release = { GITHUB_EVENT_NAME: 'merge_group', COMMITS: 'chore(main): release 1.0.0' };
  assert.strictEqual(run({ JOBS: 'cancelled\tGitHub Actions 1\t4\t1739\n', ...release }).status, 0);
  assert.strictEqual(run({ JOBS: 'cancelled\tGitHub Actions 1\t4\t1740\n', ...release }).status, 1);
  assert.strictEqual(run({ JOBS: lost + missed, ...release }).status, 1);
  assert.strictEqual(run({ JOBS: '' }).status, 1);
  assert.match(smoke, /^ {4}timeout-minutes: \*macos-timeout\n/m);
  assert.ok(step.includes('MACOS_TIMEOUT: *macos-timeout\n'));
});

test('upgrade-smoke.yml runs the macos-test recipes only on macOS, before the smoke steps', () => {
  const smoke = read('.github', 'workflows', 'upgrade-smoke.yml');
  const run = smoke.indexOf("      - name: Run the macOS tests\n        if: runner.os == 'macOS' && inputs.macos-test != ''\n");
  assert.ok(smoke.includes("      - if: runner.os == 'macOS' && inputs.macos-test != ''\n        uses: fayers-ai/ci/.github/actions/setup@main\n"));
  assert.ok(run > 0 && run < smoke.indexOf('      - name: Use a temporary home'));
  assert.ok(smoke.includes('        run: |\n          read -ra recipes <<< "$RECIPES"\n          for recipe in "${recipes[@]}"; do\n            just "$recipe"\n          done\n', run));
});

test('upgrade-smoke.yml points every other tool at its main head in a merge group that holds a release commit', () => {
  const smoke = read('.github', 'workflows', 'upgrade-smoke.yml');
  const find = smoke.indexOf("      - name: Find the other tools' main heads for a release merge group\n        if: github.event_name == 'merge_group'\n");
  assert.ok(find > 0 && find < smoke.indexOf('      - name: Point the tool at the PR head'));
  assert.ok(smoke.includes(`gh api "repos/$GITHUB_REPOSITORY/compare/$BASE_SHA...$HEAD_SHA" --jq '.commits[].commit.message | split("\\n")[0]' | grep -q '^chore(main): release' || exit 0`));
  assert.ok(smoke.includes(`select(.id != $id)`));
  assert.ok(smoke.includes('sha="$(gh api "repos/$OWNER/$repo/commits/main" --jq .sha)"'));
  assert.ok(smoke.includes('done > "$RUNNER_TEMP/main-heads"'));
  assert.ok(smoke.includes('if tool is None and package != os.environ["TOOL_PACKAGE"]:'));
  assert.ok(smoke.includes('pins += [tuple(line.split()) for line in heads.read_text(encoding="utf-8").splitlines()]'));
});

test('upgrade-smoke.yml reads the llm-prompts repo from repos.json', () => {
  const smoke = read('.github', 'workflows', 'upgrade-smoke.yml');
  assert.match(smoke, /prompts_repo="\$\(jq -er '\.repos\[\] \| select\(\.id == "prompts"\) \| \.repo' "\$registry"\)"\n\s+echo "PROMPTS_REPO=\$prompts_repo"/);
});

test('upgrade-smoke.yml calls fai-prompts when the release under test has it', () => {
  const smoke = read('.github', 'workflows', 'upgrade-smoke.yml');
  assert.ok(smoke.includes('echo "PROMPTS_CMD=fai-prompts" >> "$GITHUB_ENV"'));
  assert.ok(smoke.includes('echo "PROMPTS_CMD=llm-prompts" >> "$GITHUB_ENV"'));
  assert.ok(smoke.includes('"$cmd" install claude-code'));
  assert.equal(smoke.split('run: $PROMPTS_CMD update').length - 1, 2);
  assert.doesNotMatch(smoke, /^\s+(- run: )?llm-prompts (setup|install|update)/m);
});

test('the prompt-check action reads the llm-prompts repo from its own repos.json', () => {
  const action = read('.github', 'actions', 'prompt-check', 'action.yml');
  assert.match(action, /jq -er '\.repos\[\] \| select\(\.id == "prompts"\) \| \.repo' "\$GITHUB_ACTION_PATH\/\.\.\/\.\.\/repos\.json"/);
});

test('the prompt-checks and repo-refs workflows run their action at their own commit', () => {
  for (const [name, action] of [['prompt-checks.yml', 'prompt-check'], ['repo-refs.yml', 'repo-refs']]) {
    const workflow = read('.github', 'workflows', name);
    assert.match(workflow, /repository: \$\{\{ job\.workflow_repository \}\}\n\s+ref: \$\{\{ job\.workflow_sha \}\}\n\s+path: (\S+)\n/, name);
    const dir = workflow.match(/ref: \$\{\{ job\.workflow_sha \}\}\n\s+path: (\S+)\n/)[1];
    assert.ok(workflow.includes(`uses: ./${dir}/.github/actions/${action}\n`), name);
  }
});

test('workflows take the ci repo from the workflow context', () => {
  const { ci } = JSON.parse(read('.github', 'repos.json'));
  const ref = new RegExp(`(?<![\\w.$-])${ci}(?![\\w(-]|\\.(?!git\\b))`);
  assert.ok(!ref.test('ci(sync): keep names'));
  assert.ok(ref.test(`fayers-ai/${ci}`));
  assert.ok(ref.test(`repositories: ${ci}`));
  assert.ok(ref.test(`github.com/${ci}.git`));
  assert.ok(!ref.test('ci.yml'));
  for (const name of fs.readdirSync(path.join(__dirname, '..', 'workflows'))) {
    const lines = read('.github', 'workflows', name).split('\n').filter((line) => !/^\s*(- )?uses: /.test(line));
    assert.deepEqual(lines.filter((line) => ref.test(line)), [], name);
  }
});

test('releases.yml allows only the repos in repos.json', () => {
  assert.match(read('.github', 'workflows', 'releases.yml'), /ALLOWED="\$\(jq -c '\.repos \| map\(\.repo\)' \.github\/repos\.json\)"/);
});

const constants = require('./constants');
const workflowsDir = path.join(__dirname, '..', 'workflows');
const workflows = fs.readdirSync(workflowsDir).map((name) => [name, fs.readFileSync(path.join(workflowsDir, name), 'utf8')]);

for (const [name, pattern] of [
  ['RELEASE_BRANCH', /release-please--branches--[\w-]+/g],
  ['SHARED_FILES_BRANCH', /\bbot\/[\w-]+/g],
  ['COPILOT_REVIEWER', /copilot-[\w-]+\[bot\]/g],
]) {
  test(`every workflow copy of ${name} matches constants.js`, () => {
    const copies = workflows.flatMap(([file, text]) => (text.match(pattern) || []).map((copy) => [file, copy]));
    assert.ok(copies.length > 0);
    for (const [file, copy] of copies) assert.strictEqual(copy, constants[name], file);
  });
}

test('the webhook receiver takes the same event actions as the workflow triggers', () => {
  const types = (file, event) => {
    const match = read('.github', 'workflows', file).match(new RegExp(`\\n {2}${event}:\\n(?: {4}workflows: .*\\n)? {4}types: \\[([^\\]]*)\\]`));
    return match ? match[1].split(',').map((type) => type.trim()) : [];
  };
  const triggers = (event) => [...types('pr-event.yml', event), ...types('project-automation.yml', event)];
  assert.match(read('.github', 'workflows', 'ci.yml'), /\n {2}pull_request:\n(?! {4}types:)/);
  const expected = Object.fromEntries(Object.keys(constants.WEBHOOK_ACTIONS).map((event) => [event, triggers(event)]));
  expected.pull_request.unshift(...constants.CI_PULL_REQUEST_ACTIONS);
  assert.deepStrictEqual(constants.WEBHOOK_ACTIONS, expected);
});

test('the workflow event filters match the lists the webhook receiver mirrors in constants.js', () => {
  const list = (file, pattern) => JSON.parse(read('.github', 'workflows', file).match(pattern)[1]);
  assert.deepStrictEqual(list('project-automation.yml', /contains\(fromJSON\('(\[[^\]]*\])'\), github\.event\.check_run\.conclusion\)/), constants.FAILED_CHECK_RUN_CONCLUSIONS);
  assert.deepStrictEqual(list('pr-event.yml', /contains\(fromJSON\('(\[[^\]]*\])'\), github\.event\.label\.name\)/), constants.BOT_STATE_LABELS);
});

test('every unreviewed Renovate group in default.json has a safe branch in constants.js', () => {
  const { packageRules } = JSON.parse(read('default.json'));
  const slugs = packageRules.filter((rule) => rule.groupSlug && !rule.addLabels?.includes('needs-review')).map((rule) => `renovate/${rule.groupSlug}`);
  assert.ok(slugs.length > 0);
  for (const slug of slugs) assert.ok(constants.RENOVATE_SAFE_BRANCHES.includes(slug), slug);
});

test('the Renovate preset skips every file the sync writes, and this repo updates them all', () => {
  const { renderFiles } = require('./shared-files.js');
  const { repos } = require('../repos.json');
  const disabled = JSON.parse(read('default.json')).packageRules.find((rule) => rule.enabled === false).matchFileNames;
  const synced = new Set(repos.flatMap(({ repo }) => renderFiles(repo).map(({ to }) => to)));
  assert.deepStrictEqual(disabled, [...synced].sort());
  assert.deepStrictEqual(JSON.parse(read('renovate.json')).packageRules.find((rule) => rule.enabled === true).matchFileNames, ['**']);
});

test('the Renovate preset scopes the pi extension rules to the prompts repo', () => {
  const { packageRules } = JSON.parse(read('default.json'));
  const pi = packageRules.filter((rule) => rule.groupSlug === 'pi-extensions' || rule.minimumReleaseAge);
  assert.ok(pi.length > 0);
  for (const rule of pi) assert.deepStrictEqual(rule.matchRepositories, ['fayers-ai/prompts']);
});

test('hide-outdated-copilot-reviews.yml names the Copilot reviewer without a download', () => {
  const hide = read('.github', 'workflows', 'hide-outdated-copilot-reviews.yml');
  assert.match(hide, new RegExp(`^ {10}AUTHOR: ${constants.COPILOT_REVIEWER.replace(/[[\]]/g, '\\$&')}$`, 'm'));
  assert.doesNotMatch(hide, /curl/);
});

test('hide-outdated-copilot-reviews uses the app token, skips review-requested and dequeued runs and cancels superseded runs', () => {
  const hide = read('.github', 'workflows', 'hide-outdated-copilot-reviews.yml');
  const template = read('templates', 'workflows', 'hide-outdated-copilot-reviews.yml');
  for (const secret of ['APP_CLIENT_ID', 'APP_PRIVATE_KEY', 'CI_BOT_CLIENT_ID', 'CI_BOT_PRIVATE_KEY']) {
    assert.match(hide, new RegExp(`^ {6}${secret}:\\n {8}required: false$`, 'm'), secret);
    assert.ok(template.includes(`${secret}: \${{ secrets.${secret} }}`), secret);
  }
  assert.ok(hide.includes('uses: fayers-ai/ci/.github/actions/app-token@main'));
  assert.match(hide, /^ {10}GH_TOKEN: \$\{\{ steps\.app\.outputs\.token \|\| github\.token \}\}$/m);
  for (const prefix of ['review-requested-', 'dequeued-']) {
    assert.ok(hide.includes(`!startsWith(github.event.workflow_run.display_title, '${prefix}')`), prefix);
  }
  assert.ok(
    template.includes(
      'group: hide-outdated-copilot-reviews-${{ github.event.workflow_run.head_repository.full_name }}-${{ github.event.workflow_run.head_branch }}',
    ),
  );
  assert.match(template, /^ {6}cancel-in-progress: true$/m);
});

test('hide-outdated-copilot-reviews.yml resolves outdated Copilot threads after each review or PR event', () => {
  const hide = read('.github', 'workflows', 'hide-outdated-copilot-reviews.yml');
  assert.ok(hide.includes('select((.isResolved | not) and .isOutdated and .comments.nodes[0].author.login == \\"${AUTHOR%\\[bot\\]}\\")'));
  assert.ok(hide.includes('resolveReviewThread(input: {threadId: $id})'));
  assert.match(read('templates', 'workflows', 'hide-outdated-copilot-reviews.yml'), /^ {4}workflows: \[PR event, CI\]$/m);
});

test('the size comment caller starts no run for a merge queue or push-to-main CI completion', () => {
  assert.match(read('templates', 'workflows', 'size-comment.yml'), /\n {2}workflow_run:\n {4}workflows: \[CI\]\n {4}types: \[completed\]\n {4}branches-ignore: \[main, 'gh-readonly-queue\/\*\*'\]\n/);
});

test('project automation runs for a merge queue CI run, and only the rerun job and no PR job act on it', () => {
  assert.match(read('.github', 'workflows', 'project-automation.yml'), /\n {2}workflow_run:\n {4}workflows: \[CI, PR event\]\n {4}types: \[completed\]\n {2}check_run:\n/);
  const workflow = read('.github', 'workflows', 'pr-automation.yml');
  assert.match(workflow, /\n {2}fork-pr:\n {4}if: [^\n]*&& !startsWith\(github\.event\.workflow_run\.head_branch, 'gh-readonly-queue\/'\)\n/);
  assert.match(workflow, /\n {2}rerun-unstarted:\n {4}if: github\.event_name == 'workflow_run' && github\.event\.action == 'completed' && github\.event\.workflow_run\.name == 'CI' && contains\(fromJSON\('\["merge_group", "pull_request"\]'\), github\.event\.workflow_run\.event\)\n/);
});

test('a threads-recheck repository dispatch repairs the threads label, since a resolved thread starts no run', () => {
  assert.match(read('.github', 'workflows', 'project-automation.yml'), /types: \[rebase-queue, dependencies-recheck, threads-recheck\]/);
  assert.match(read('.github', 'workflows', 'pr-automation.yml'), /github.event.action == 'threads-recheck'/);
  assert.ok(plan(planArgs('repository_dispatch', 'threads-recheck')).includes('Label PRs with unresolved review threads'));
});

test('ci.yml skips the test job for a tree the merge queue already tested, and does not run on push', () => {
  assert.doesNotMatch(ciWorkflow, /^ {2}push:/m);
  assert.match(ciWorkflow, /\n {2}tested-tree:\n {4}if: github\.event_name == 'merge_group'\n[\s\S]*uses: \.\/\.github\/actions\/tested-tree\n/);
  assert.match(ciWorkflow, /\n {2}test:\n {4}needs: tested-tree\n {4}if: always\(\) && needs\.tested-tree\.outputs\.same != 'true'\n/);
});

test('sync-shared-files.yml is callable, reads its scripts at its own commit and checks out the shared repo', () => {
  const sync = read('.github', 'workflows', 'sync-shared-files.yml');
  assert.match(sync, /^ {2}workflow_call:\n/m);
  assert.strictEqual(sync.split('repository: ${{ job.workflow_repository }}\n          ref: ${{ job.workflow_sha }}').length, 3);
  assert.match(sync, /repository: \$\{\{ github\.repository_owner \}\}\/\$\{\{ needs\.plan\.outputs\.shared \}\}\n\s+path: shared\n/);
  assert.match(sync, /SHARED_ROOT: \$\{\{ github\.workspace \}\}\/shared/);
  assert.ok(!sync.includes('github.event.repository.name'));
});

test('pr-automation checks out the shared repo for the PR template check', () => {
  const action = read('.github', 'actions', 'pr-automation', 'action.yml');
  assert.match(action, /repository: \$\{\{ github\.repository_owner \}\}\/\.github\n\s+token: \$\{\{ inputs\.github-token \}\}\n\s+path: \.shared-files\n/);
  assert.match(action, /SHARED_ROOT: \$\{\{ github\.workspace \}\}\/\.shared-files/);
});

const mainOnly = "save-cache: ${{ github.ref == 'refs/heads/main' }}";

test('every setup-uv call saves its cache only on main', () => {
  const files = [
    ['.github', 'actions', 'setup', 'action.yml'],
    ['.github', 'actions', 'prompt-check', 'action.yml'],
    ['.github', 'actions', 'repo-refs', 'action.yml'],
    ['.github', 'workflows', 'upgrade-smoke.yml'],
    ['.github', 'workflows', 'issue-sightings.yml'],
    ['.github', 'workflows', 'issue-triage.yml'],
  ];
  for (const file of files) {
    const text = read(...file);
    const uses = text.match(/uses: astral-sh\/setup-uv@/g).length;
    assert.equal(text.split(mainOnly).length - 1, uses, file.join('/'));
  }
});

test('issue-sightings.yml runs daily in the posthog-sync environment, one run at a time, with the OIDC token and no stored PostHog key', () => {
  const sightings = read('.github', 'workflows', 'issue-sightings.yml');
  assert.match(sightings, /cron: '23 7 \* \* \*'/);
  assert.match(sightings, /^permissions: \{\}$/m);
  assert.match(sightings, /concurrency:\n {2}group: issue-sightings\n {2}cancel-in-progress: false/);
  assert.match(sightings, /environment: posthog-sync\n {4}permissions:\n {6}contents: read\n {6}id-token: write\n/);
  assert.match(sightings, /\[\.repos\[\]\.repo, \.ci, \.shared\]/);
  assert.doesNotMatch(sightings, /POSTHOG/);
});

test('issue-triage.yml runs daily with an optional dry run, prompts v1-final and an app token that can write issues and the project', () => {
  const triage = read('.github', 'workflows', 'issue-triage.yml');
  assert.match(triage, /cron: '17 6 \* \* \*'/);
  assert.match(triage, /TRIAGE_DRY_RUN: \$\{\{ inputs\.dry-run \}\}/);
  assert.match(triage, /GH_REPO: \$\{\{ steps\.repos\.outputs\.prompts \}\}/);
  assert.match(triage, /^permissions: \{\}$/m);
  assert.match(triage, /concurrency:\n {2}group: issue-triage\n {2}cancel-in-progress: false/);
  assert.match(triage, /git\+https:\/\/github\.com\/\$PROMPTS\.git@v1-final"/);
  assert.match(triage, /INPUT_PERMISSION-ISSUE-FIELDS: read\n/);
  assert.match(triage, / {10}permission-issues: write\n {10}permission-organization-projects: write\n {10}permission-pull-requests: read\n/);
  assert.match(triage, /HAS_KEY: \$\{\{ secrets\.OPENROUTER_API_KEY != '' \|\| secrets\.CLAUDE_CODE_OAUTH_TOKEN != '' \}\}/);
  assert.doesNotMatch(triage, /github\.token|continue-on-error/);
});

test('setup caches the pnpm store explicitly and saves it only on main', () => {
  const setup = read('.github', 'actions', 'setup', 'action.yml');
  assert.doesNotMatch(setup, /^\s+cache:/m);
  assert.match(setup, /prune-cache: true/);
  assert.match(setup, /uses: actions\/cache\/restore@v\d+/);
  assert.match(setup, /pnpm-store-\$\{\{ runner\.os \}\}-\$\{\{ runner\.arch \}\}-\$\{\{ hashFiles\('pnpm-lock\.yaml'\) \}\}/);
  const save = setup.slice(setup.indexOf('uses: actions/cache/save@'));
  assert.match(save, /^uses: actions\/cache\/save@v\d+/);
  assert.match(setup.slice(setup.lastIndexOf('- if:', setup.indexOf('uses: actions/cache/save@'))), /github\.ref == 'refs\/heads\/main'/);
});

test('the PR event workflow skips events whose reaction can wait, to add fewer checks per PR', () => {
  const inline = read('.github', 'workflows', 'pr-event.yml');
  assert.doesNotMatch(inline, /auto_merge_enabled|auto_merge_disabled/);
  assert.match(inline, /\(github\.event\.action == 'labeled' \|\| github\.event\.action == 'unlabeled'\) && github\.event\.sender\.type == 'Bot'/);
});

test('the inline PR event job has the automate job permissions, group and inputs, and same-repo PR event runs are skipped', () => {
  const inline = read('.github', 'workflows', 'pr-event.yml').replace(/\n {2}release:\n[\s\S]*?(?=\n {2}record:)/, '');
  const grantsOf = (text) => text.match(/\n {4}permissions:\n((?: {6}\S.*\n)+)/)[1];
  assert.equal(grantsOf(inline), grantsOf(read('.github', 'workflows', 'project-automation.yml')));
  assert.match(inline, /\n {4}concurrency:\n {6}group: pr-\$\{\{ github\.repository \}\}-\$\{\{ github\.event\.pull_request\.number \}\}\n {6}queue: max\n/);
  const sameRepo = "github.event.workflow_run.path == '.github/workflows/pr-event.yml' && github.event.workflow_run.head_repository.full_name == github.repository";
  for (const file of ['project-automation.yml', 'pr-automation.yml']) {
    assert.ok(read('.github', 'workflows', file).includes(`!(${sameRepo})`), file);
  }
  assert.match(read('.github', 'actionlint.yaml'), /pr-event\.yml:\n {4}ignore:\n {6}- 'unexpected key "queue" for "concurrency" section'/);
  const defaults = read('.github', 'workflows', 'pr-automation.yml').match(/ {6}review-owners:[\s\S]*?default: \|\n((?: {10}\S.*\n)+)/)[1].replace(/^ {10}/gm, '');
  for (const line of defaults.trim().split('\n')) assert.ok(inline.includes(`            ${line}\n`), line);
  assert.ok(inline.includes('review-team: maintainers'));
});

test('the gate steps match the real Copilot code review run name', () => {
  const action = read('automation', 'pipeline.js');
  assert.ok(action.includes("'Running Copilot Code Review'"));
  assert.ok(!/'PR review', 'Copilot'|'CI', 'PR review', 'Copilot'/.test(action));
});

test('issue-scoring.yml reads repos.json from the ci repo and sets its outputs only after the jq reads succeed', () => {
  const workflow = read('.github', 'workflows', 'issue-scoring.yml');
  assert.ok(workflow.includes('repository: ${{ job.workflow_repository }}\n          ref: ${{ job.workflow_sha }}\n'));
  const run = workflow.slice(workflow.indexOf('- id: repos'), workflow.indexOf('- id: app'));
  assert.ok(run.includes('set -euo pipefail'));
  assert.ok(run.indexOf('args="$(jq') < run.indexOf('echo "args<<EOF"'));
});

test('issue-scoring.yml scores per issue, then plans dates in a job that needs it', () => {
  const workflow = read('.github', 'workflows', 'issue-scoring.yml');
  const score = workflow.slice(workflow.indexOf('\n  score:'), workflow.indexOf('\n  dates:'));
  const dates = workflow.slice(workflow.indexOf('\n  dates:'));
  assert.ok(score.includes("if: github.event_name == 'issues' && !endsWith(github.actor, '[bot]')"));
  assert.ok(score.includes('group: issue-scoring-${{ github.repository }}-${{ github.event.issue.number }}'));
  assert.ok(score.includes('fai-prompts issue score --write -R "$EVENT_REPO" "$ISSUE_NUMBER"\n'));
  assert.ok(!score.includes('others'));
  assert.ok(dates.includes('needs: score\n'));
  assert.ok(dates.includes("needs.score.result == 'success' || (github.event_name != 'issues' && needs.score.result == 'skipped')"));
  assert.ok(dates.includes('group: issue-scoring\n'));
  assert.ok(dates.includes('issue score --write --dates-only $REPO_ARGS'));
  assert.ok(dates.includes('issue score $REPO_ARGS --write --dates\n'));
  assert.ok(dates.includes('[ "$SCHEDULE" = \'43 * * * *\' ]'));
  assert.ok(workflow.includes("- cron: '43 * * * *'\n    - cron: '17 3 * * *'\n"));
});

test('the issue-scoring.yml score and dates jobs share the same setup steps', () => {
  const workflow = read('.github', 'workflows', 'issue-scoring.yml');
  const setup = (job) => job.slice(job.indexOf('- uses: actions/checkout'), job.indexOf('      - name:'));
  const score = workflow.slice(workflow.indexOf('\n  score:'), workflow.indexOf('\n  dates:'));
  const dates = workflow.slice(workflow.indexOf('\n  dates:'));
  assert.ok(setup(score).includes('- id: app'));
  assert.equal(setup(score), setup(dates));
});

test('the event-driven Actions automation stands down for the fayers-ai-bot receiver when BOT_AUTOMATION is true, except schedule', () => {
  const gate = "vars.BOT_AUTOMATION != 'true'";
  const automation = read('.github', 'workflows', 'pr-automation.yml');
  assert.match(automation, new RegExp(`\\n  fork-pr:\\n    if: ${gate.replace(/[.']/g, '\\$&')} && `));
  assert.ok(automation.includes(`if: "!cancelled() && (github.event_name == 'schedule' || ${gate}) && `));
  assert.match(automation, /\n  rerun-unstarted:\n    if: github\.event_name == 'workflow_run'/);
  assert.ok(read('.github', 'workflows', 'pr-event.yml').includes(`  record:\n    if: \${{ ${gate} && `));
  assert.ok(read('.github', 'workflows', 'blocked.yml').includes(`  unblocked:\n    if: ${gate}\n`));
});
