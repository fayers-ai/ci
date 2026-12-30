const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tempDir } = require('../temp-dir.js');
const { askClaude, askModel, triageModels, askPi, piModelsConfig, buildBatches, parseSummary, listRepos, main, triage, MAX_BATCH_ISSUES } = require('./triage.js');

const issues = [1, 2, 3].map((number) => ({ number, title: `Issue ${number}`, body: 'text', labels: [] }));
const echo = (_model, prompt) => [...prompt.matchAll(/^(?:- )?#(\d+) /gm)].map((m) => `- #${m[1]} ok`).join('\n');

test('one request covers all issues that fit in a batch', () => {
  const calls = [];
  const result = triage(issues, ['a'], (model, prompt) => {
    calls.push(model);
    return echo(model, prompt);
  });
  assert.equal(calls.length, 1);
  assert.equal(result.model, 'a');
  for (const n of [1, 2, 3]) assert.match(result.summary, new RegExp(`#${n} `));
});

test('large issue sets split into batches plus one merge request', () => {
  const big = [1, 2, 3].map((number) => ({ number, title: 't', body: 'x'.repeat(1200), labels: [] }));
  const many = Array.from({ length: 90 }, (_, i) => ({ ...big[0], number: i + 1 }));
  assert.ok(buildBatches(many).length > 1);
  let calls = 0;
  triage(many, ['a'], (model, prompt) => {
    calls += 1;
    return echo(model, prompt);
  });
  assert.equal(calls, buildBatches(many).length + 1);
});

test('falls back to the next model after an error', () => {
  const result = triage(issues, ['a', 'b'], (model, prompt) => {
    if (model === 'a') throw new Error('rate limited');
    return echo(model, prompt);
  });
  assert.equal(result.model, 'b');
});

test('an output that drops all issue lines or invents an issue is rejected, never returned', () => {
  for (const out of ['All: #1 #2 #3', '- #1 a\n- #2 b\n- #3 c\n- #999 d']) {
    assert.throws(() => triage(issues, ['a', 'b'], () => out), /No model gave a full summary/);
  }
});

test('an output that drops some issues lists them as ungrouped', () => {
  const { summary } = triage(issues, ['a'], () => '- #1 only');
  assert.match(summary, /## Ungrouped\n- #2 Issue 2\n- #3 Issue 3$/);
});

test('ungrouped issues are never a topic', () => {
  const { groups } = parseSummary('## Hooks\n- #1 a: x\n\n## Ungrouped\n- #2 Issue 2\n- #3 Issue 3');
  assert.deepEqual(groups.map((g) => g.title), ['Hooks']);
});

test('all models failing throws', () => {
  assert.throws(() => triage(issues, ['a', 'b'], () => { throw new Error('model removed'); }), /model removed/);
});

test('a run never sends more than the free 20 requests per minute', () => {
  let calls = 0;
  assert.throws(() => triage(issues, Array(30).fill('a'), () => { calls += 1; return ''; }));
  assert.ok(calls <= 20);
});

const piEvent = (text) => JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }], usage: { input: 3, output: 4, cost: { total: 0.002 } } } });

// Puts fake gh and pi programs first on PATH. pi answers the tidy request with tidyOutput and any other with piOutput. Returns the gh call log path.
function fakeTools(t, ghCases, piOutput, tidyOutput = piOutput) {
  const bin = tempDir('triage-test-');
  const log = path.join(bin, 'gh.log');
  const cases = ghCases.includes('timeline') ? ghCases : `  *timeline*) ;;\n${ghCases}`;
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\necho "$*" >> '${log}'\ncase "$*" in\n${cases}\nesac\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'fai-prompts'), `#!/bin/sh\necho "$*" >> '${path.join(bin, 'fai-prompts.log')}'\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'pi'), `#!/bin/sh\nin=$(cat)\necho "$in" >> '${path.join(bin, 'pi.log')}'\nif echo "$in" | grep -q 'Label these issues'; then cat <<'EOF'\n${piEvent(tidyOutput)}\nEOF\nelse cat <<'EOF'\n${piEvent(piOutput)}\nEOF\nfi\n`, { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  t.after(() => {
    process.env.PATH = oldPath;
  });
  return log;
}

const SCORE_RULES = JSON.stringify({ kinds: [{ name: 'Breaks feature', definition: 'd' }], modifiers: [{ name: 'Every session', definition: 'd' }], effort: [{ name: 'Several areas', definition: 'd' }] });
const repoEnv = () => ({ ...process.env, GH_REPO: 'org/a', TRIAGE_MODEL: 'm', TRIAGE_MERGE: 'false', TRIAGE_SCORE_RULES: SCORE_RULES });

test('a failed pin fails the run and keeps the summary issue for the next run to pin', (t) => {
  const log = fakeTools(t, `  *--search*) echo '[{"number":9,"title":"Daily issue triage summary"}]' ;;
  api*) echo org/a ;;
  *--limit*) echo '[{"number":1,"title":"a","body":"","labels":[]}]' ;;
  *pin*) exit 1 ;;`, '- org/a#1 a: ok');
  assert.throws(() => main(repoEnv()), /issue pin 9/);
  const calls = fs.readFileSync(log, 'utf8');
  assert.match(calls, /^issue edit 9 /m);
  assert.match(calls, /^issue pin 9$/m);
  assert.doesNotMatch(calls, /^issue close/m);
});

test('repos are listed from the org at run time, without archived repos or repos without issues', (t) => {
  const log = fakeTools(t, 'api*) echo org/b; echo org/a ;;', '');
  assert.deepEqual(listRepos('org'), ['org/a', 'org/b']);
  const call = fs.readFileSync(log, 'utf8');
  assert.match(call, /orgs\/org\/repos/);
  assert.match(call, /--paginate/);
  assert.match(call, /\.archived \| not/);
  assert.match(call, /\.has_issues/);
});

test('one run reads issues from every org repo and groups them in one request', (t) => {
  const log = fakeTools(t, `  *--search*) echo '[]' ;;
  api*) printf 'org/a\\norg/b\\n' ;;
  *"-R org/a"*) echo '[{"number":1,"title":"hook bug","body":"","labels":[]}]' ;;
  *"-R org/b"*) echo '[{"number":1,"title":"same hook bug","body":"","labels":[]}]' ;;
  *create*) echo https://github.com/org/a/issues/5 ;;`, '## Hooks\n- org/a#1 hook bug: x\n- org/b#1 same hook bug: y');
  const stepSummary = path.join(tempDir('triage-step-'), 'summary.md');
  main({ ...repoEnv(), GITHUB_STEP_SUMMARY: stepSummary });
  assert.match(fs.readFileSync(stepSummary, 'utf8'), /1 model calls\.[\s\S]*\| 1 \| .* \| 3 \| 4 \| \$0\.0020 \|/);
  const calls = fs.readFileSync(log, 'utf8');
  assert.match(calls, /^issue list -R org\/a /m);
  assert.match(calls, /^issue list -R org\/b /m);
  const create = calls.slice(calls.indexOf('issue create'));
  assert.match(create, /org\/a#1 hook bug/);
  assert.match(create, /org\/b#1 same hook bug/);
  assert.match(create, /2 open issues in 2 repos/);
  assert.match(create, /1 model calls, 7 tokens, \$0\.0020/);
});

test('same issue number in two repos counts as two issues, each listed once', () => {
  const cross = [{ repo: 'org/a', number: 1, title: 'x', body: '', labels: [] }, { repo: 'org/b', number: 1, title: 'x', body: '', labels: [] }];
  const both = '## G\n- org/a#1 x: ok\n- org/b#1 x: ok';
  assert.equal(triage(cross, ['a'], () => both).summary, both);
  for (const out of ['- org/a#1 x\n- org/b#1 x\n- org/c#1 x']) {
    assert.throws(() => triage(cross, ['a'], () => out), /No model gave a full summary/);
  }
});

test('the summary issue itself is left out, and a repo that fails to list aborts the run', (t) => {
  const log = fakeTools(t, `  *--search*) echo '[{"number":9,"title":"Daily issue triage summary"}]' ;;
  api*) printf 'org/a\\norg/b\\n' ;;
  *"-R org/a"*) echo '[{"number":9,"title":"Daily issue triage summary","body":"","labels":[]},{"number":2,"title":"t","body":"","labels":[]}]' ;;
  *"-R org/b"*) exit 1 ;;`, '- org/a#2 t: ok');
  assert.throws(() => main(repoEnv()));
  assert.doesNotMatch(fs.readFileSync(log, 'utf8'), /issue (create|edit|pin)/);
});

test('issues opened by a bot are left out of the triage', (t) => {
  const listed = [{ number: 1, title: 'a', body: '', labels: [] }, { number: 2, title: 'Dependency Dashboard', body: '', labels: [], author: { is_bot: true } }];
  fakeTools(t, `  *--search*) echo '[]' ;;
  api*) echo org/a ;;
  *--limit*) echo '${JSON.stringify(listed)}' ;;`, '- org/a#1 a: ok');
  main(repoEnv());
});

test('no open issues rewrites the existing summary with an explicit empty result', (t) => {
  const log = fakeTools(t, `  *--search*) echo '[{"number":9,"title":"Daily issue triage summary"}]' ;;
  api*) echo org/a ;;
  *--limit*) echo '[]' ;;`, '');
  main(repoEnv());
  const calls = fs.readFileSync(log, 'utf8');
  assert.match(calls, /^issue edit 9 --body No open issues/m);
});

test('a summary issue created in this run is closed when pinning fails', (t) => {
  const log = fakeTools(t, `  *--search*) echo '[]' ;;
  api*) echo org/a ;;
  *--limit*) echo '[{"number":1,"title":"a","body":"","labels":[]}]' ;;
  *create*) echo https://github.com/org/a/issues/7 ;;
  *pin*) exit 1 ;;`, '- org/a#1 a: ok');
  assert.throws(() => main(repoEnv()), /issue pin/);
  assert.match(fs.readFileSync(log, 'utf8'), /^issue close https:\/\/github.com\/org\/a\/issues\/7$/m);
});

test('issues with a linked PR or an In Progress status are marked in the prompt', () => {
  const pr = { repository: { name: 'a', owner: { login: 'org' } }, number: 4 };
  const marked = [
    { repo: 'org/a', number: 1, title: 'x', body: '', labels: [], closedByPullRequestsReferences: [pr] },
    { repo: 'org/a', number: 2, title: 'y', body: '', labels: [], projectItems: [{ status: { name: 'In Progress' } }] },
    { repo: 'org/a', number: 3, title: 'z', body: '', labels: [] },
  ];
  const text = buildBatches(marked)[0].map((i) => i.text).join('\n');
  assert.match(text, /org\/a#1 x \[in progress: PR org\/a#4\]/);
  assert.match(text, /org\/a#2 y \[in progress: In Progress\]/);
  assert.doesNotMatch(text, /org\/a#3 z \[in progress/);
});

const url = (n, repo = 'org/a') => `https://github.com/${repo}/issues/${n}`;

test('only duplicates close, as duplicates of the oldest, with the reason and labels moved, never one with sub-issues; a dry run only plans it', (t) => {
  const listed = [
    { number: 1, title: 'a', body: '', labels: [], createdAt: '2026-01-01T00:00:00Z' },
    { number: 2, title: 'b', body: '', labels: [{ name: 'bug' }], createdAt: '2026-02-01T00:00:00Z' },
    { number: 3, title: 'c', body: '', labels: [], createdAt: '2026-03-01T00:00:00Z' },
    { number: 4, title: 'd', body: '', labels: [], createdAt: '2026-04-01T00:00:00Z', subIssuesSummary: { total: 1 } },
  ];
  const cases = `  *--search*) echo '[]' ;;
  api*) echo org/a ;;
  *--limit*) echo '${JSON.stringify(listed)}' ;;`;
  const out = '## Duplicates\n- org/a#1 duplicate of org/a#2: same crash\n- org/a#4 duplicate of org/a#1: same\n## A\n- org/a#2 b: crash\n## B\n- org/a#3 c: other';
  const dryLog = fakeTools(t, cases, out);
  t.mock.method(console, 'log', () => {});
  main({ ...repoEnv(), TRIAGE_MERGE: 'true', TRIAGE_DRY_RUN: 'true' });
  assert.doesNotMatch(fs.readFileSync(dryLog, 'utf8'), /issue (close|edit)/);
  const log = fakeTools(t, cases, out);
  main({ ...repoEnv(), TRIAGE_MERGE: 'true' });
  const calls = fs.readFileSync(log, 'utf8');
  assert.equal(calls.match(/^issue close /gm).length, 1);
  assert.match(calls, new RegExp(`^issue close ${url(2)} --duplicate-of ${url(1)} --comment \\[LLM\\] .*same crash$`, 'm'));
  assert.match(calls, new RegExp(`^issue edit ${url(1)} --add-label bug$`, 'm'));
});

test('a duplicate pair in different repos is dropped with a warning and both issues stay open in one topic', (t) => {
  const listed = [
    { number: 1, title: 'a', body: '', labels: [], createdAt: '2026-01-01T00:00:00Z' },
    { number: 2, title: 'b', body: '', labels: [], createdAt: '2026-02-01T00:00:00Z' },
  ];
  const cases = `  *--search*) echo '[]' ;;
  api*) printf 'org/a\\norg/b\\n' ;;
  *--limit*) echo '${JSON.stringify(listed)}' ;;`;
  const out = '## Duplicates\n- org/b#2 duplicate of org/a#1: same change\n## Other\n- org/a#1 a: x\n- org/b#1 a: y\n';
  const log = fakeTools(t, cases, out);
  const logs = [];
  t.mock.method(console, 'log', (m) => logs.push(String(m)));
  main({ ...repoEnv(), TRIAGE_MERGE: 'true' });
  const calls = fs.readFileSync(log, 'utf8');
  assert.doesNotMatch(calls, /^issue close /m);
  assert.ok(logs.some((l) => /::warning::.*different repos/.test(l)));
  assert.match(calls, new RegExp(`--add-sub-issue ${url(1)},${url(1, 'org/b')},${url(2, 'org/b')}$`, 'm'));
});

test('an in-progress issue is grouped like any other, and never closed even as a duplicate', (t) => {
  const listed = [
    { number: 1, title: 'a', body: '', labels: [], createdAt: '2026-01-01T00:00:00Z' },
    { number: 2, title: 'b', body: '', labels: [], createdAt: '2026-02-01T00:00:00Z', projectItems: [{ status: { name: 'In Progress' } }] },
    { number: 3, title: 'c', body: '', labels: [], createdAt: '2026-03-01T00:00:00Z' },
  ];
  const cases = `  *--search*) echo '[]' ;;
  api*) echo org/a ;;
  *--limit*) echo '${JSON.stringify(listed)}' ;;
  *create*) echo ${url(9)} ;;`;
  const grouped = fakeTools(t, cases, '## Topic\nAbout t.\n- org/a#1 a: x\n- org/a#2 b: y\n- org/a#3 c: z');
  main({ ...repoEnv(), TRIAGE_MERGE: 'true' });
  const calls = fs.readFileSync(grouped, 'utf8');
  assert.match(calls, new RegExp(`^issue comment ${url(2)} `, 'm'));
  assert.match(calls, new RegExp(`^issue edit ${url(9)} --add-sub-issue`, 'm'));
  const dup = fakeTools(t, cases, '## Duplicates\n- org/a#2 duplicate of org/a#1: same\n## Topic\n- org/a#1 a: x\n- org/a#3 c: z');
  main({ ...repoEnv(), TRIAGE_MERGE: 'true' });
  assert.doesNotMatch(fs.readFileSync(dup, 'utf8'), /^issue close/m);
});

// The fake pi answers every request with the same text, so one line serves as summary line and type-and-flags answer.
const tidyCases = (issue, listed) => `  *--search*) echo '[]' ;;
  *mutation*) ;;
  *issueFields*) echo '[{"name":"Priority flags","id":"F1","options":[{"name":"Breaks feature","id":"o1"}]},{"name":"Effort flags","id":"F2","options":[]},{"name":"Est lines","id":"F3"}]' ;;
  *issueTypes*) echo '{"types":[{"name":"Bug","id":"T1"}],"issues":[${JSON.stringify(issue)}]}' ;;
  api*) echo org/a ;;
  *--limit*) echo '${JSON.stringify(listed)}' ;;`;
const tidyOut = '- org/a#1: type=Bug; flags=Breaks feature; effort=none; lines=50';
const tidyListed = [{ number: 1, title: 'a', body: '', labels: [], projectItems: [{ status: { name: 'In Progress' } }] }];

test('an open issue with no type or flags gets them, an in-progress one too, and no project status is written', (t) => {
  const log = fakeTools(t, tidyCases({ number: 1, id: 'I1', issueType: null, issueFieldValues: { nodes: [] } }, tidyListed), tidyOut);
  main({ ...repoEnv(), TRIAGE_MERGE: 'true' });
  const calls = fs.readFileSync(log, 'utf8');
  assert.match(calls, /updateIssue\(input: \{id: "I1", issueTypeId: "T1"\}\)/);
  assert.match(calls, /setIssueFieldValue\(input: \{issueId: "I1", issueFields: \[\{fieldId: "F1", multiSelectOptionIds: \["o1"\]\}, \{fieldId: "F3", numberValue: 50\}\]\}\)/);
  assert.doesNotMatch(calls, /Done|setIssueStatus|issue close/);
  assert.match(calls, /## Set type and flags\n- org\/a#1: type Bug, flags Breaks feature/);
});

test('each issue that got flags is scored with the issue score command, and an issue that already has flags is not', (t) => {
  const bare = { number: 1, id: 'I1', issueType: null, issueFieldValues: { nodes: [] } };
  const log = fakeTools(t, tidyCases(bare, tidyListed), tidyOut);
  const scoreLog = path.join(path.dirname(log), 'fai-prompts.log');
  main({ ...repoEnv(), TRIAGE_MERGE: 'true' });
  assert.equal(fs.readFileSync(scoreLog, 'utf8'), 'issue score --write -R org/a 1\n');
  const held = { ...bare, issueType: { name: 'Bug' }, issueFieldValues: { nodes: [{ __typename: 'IssueFieldMultiSelectValue', field: { name: 'Priority flags' }, options: [{ name: 'Breaks feature' }] }] } };
  const again = fakeTools(t, tidyCases(held, tidyListed), tidyOut);
  main({ ...repoEnv(), TRIAGE_MERGE: 'true' });
  assert.equal(fs.existsSync(path.join(path.dirname(again), 'fai-prompts.log')), false);
});

test('an issue that already has a type and flags is written nothing, and a dry run writes nothing', (t) => {
  const set = { number: 1, id: 'I1', issueType: { name: 'Bug' }, issueFieldValues: { nodes: [{ field: { name: 'Priority flags' }, options: [{ name: 'Harm' }] }] } };
  const log = fakeTools(t, tidyCases(set, tidyListed), tidyOut);
  main({ ...repoEnv(), TRIAGE_MERGE: 'true' });
  assert.doesNotMatch(fs.readFileSync(log, 'utf8'), /mutation/);
  const dryLog = fakeTools(t, tidyCases({ ...set, issueType: null, issueFieldValues: { nodes: [] } }, tidyListed), tidyOut);
  t.mock.method(console, 'log', () => {});
  main({ ...repoEnv(), TRIAGE_MERGE: 'true', TRIAGE_DRY_RUN: 'true' });
  assert.doesNotMatch(fs.readFileSync(dryLog, 'utf8'), /mutation|issue (create|edit|pin)/);
});

test('a topic group makes a new parent over its loose issues in the repo holding most of them, with links to its children, and comments on each issue once', (t) => {
  const issue = (number, extra = {}) => ({ number, title: `t${number}`, body: '', labels: [], ...extra });
  const log = fakeTools(t, `  *--search*) echo '[]' ;;
  api*) printf 'org/a\\norg/b\\n' ;;
  "issue create"*) echo ${url(9, 'org/b')} ;;
  *"view ${url(7, 'org/z')}"*) echo '{"state":"OPEN"}' ;;
  *"-R org/a"*) echo '${JSON.stringify([issue(1), issue(4, { parent: { url: url(7, 'org/z') } })])}' ;;
  *"-R org/b"*) echo '${JSON.stringify([issue(2), issue(3, { comments: [{ body: 'grouped <!-- triage-topic -->' }] })])}' ;;`, '## Duplicates\n## Hooks\nHook runs fail.\n- org/a#1 t1: crash one\n- org/b#2 t2: crash two\n- org/b#3 t3: crash three\n- org/a#4 t4: crash four');
  main({ ...repoEnv(), TRIAGE_MERGE: 'true' });
  const calls = fs.readFileSync(log, 'utf8');
  assert.match(calls, /^issue create -R org\/b --title Hooks --body \[LLM\] Hook runs fail\.\n\n<!-- triage-topic -->\n\n## Issues\n\n- org\/a#1\n- #2\n- #3\n\n## Success criteria\n\n- .+$/m);
  assert.match(calls, new RegExp(`^project item-add 1 --owner org --url ${url(9, 'org/b')}$`, 'm'));
  assert.match(calls, new RegExp(`^issue edit ${url(9, 'org/b')} --add-sub-issue ${url(1)},${url(2, 'org/b')},${url(3, 'org/b')}$`, 'm'));
  assert.match(calls, new RegExp(`^issue comment ${url(1)} --body \\[LLM\\] .*${url(9, 'org/b')}: crash one$`, 'm'));
  assert.match(calls, new RegExp(`^issue comment ${url(2, 'org/b')} `, 'm'));
  assert.doesNotMatch(calls, new RegExp(`^issue comment ${url(3, 'org/b')} `, 'm'));
  assert.doesNotMatch(calls, /^issue close/m);
});

test('a group mostly in one open epic reuses it and links only its loose issues, never moving an issue that has a parent', (t) => {
  const under = (n, parent) => ({ number: n, title: `t${n}`, body: '', labels: [], parent: { url: parent } });
  const loose = { number: 4, title: 't4', body: '', labels: [] };
  const listed = [{ ...under(1, url(8, 'org/z')), subIssuesSummary: { total: 2 } }, under(2, url(1)), under(3, url(1)), loose, under(5, url(6, 'org/z'))];
  const log = fakeTools(t, `  *--search*) echo '[]' ;;
  api*) echo org/a ;;
  *"view ${url(8, 'org/z')}"*) echo '{"state":"OPEN"}' ;;
  *"view ${url(6, 'org/z')}"*) echo '{"state":"OPEN"}' ;;
  *--limit*) echo '${JSON.stringify(listed)}' ;;`, '## Duplicates\n## Hooks\nHooks.\n- org/a#1 epic: all\n- org/a#2 t2: a\n- org/a#3 t3: b\n- org/a#4 t4: c\n- org/a#5 t5: d');
  main({ ...repoEnv(), TRIAGE_MERGE: 'true' });
  const calls = fs.readFileSync(log, 'utf8');
  assert.doesNotMatch(calls, /^issue create -R/m);
  assert.match(calls, new RegExp(`^issue edit ${url(1)} --add-sub-issue ${url(4)}$`, 'm'));
  assert.equal(calls.match(/--add-sub-issue/g).length, 1);
  assert.doesNotMatch(calls, new RegExp(`^issue comment ${url(5)} `, 'm'));
  assert.match(calls, new RegExp(`^issue comment ${url(4)} `, 'm'));
});

test('a group with no loose issue leaves the epic free for a later group, and only the newly linked issue is commented and noted', (t) => {
  const under = (n) => ({ number: n, title: `t${n}`, body: '', labels: [], parent: { url: url(1) } });
  const listed = [{ number: 1, title: 'Docs', body: '', labels: [], subIssuesSummary: { total: 4 } }, under(2), under(3), under(4), under(5), { number: 6, title: 't6', body: '', labels: [] }];
  const log = fakeTools(t, `  *--search*) echo '[]' ;;
  api*) echo org/a ;;
  *--limit*) echo '${JSON.stringify(listed)}' ;;`, '## Duplicates\n## Children\n- org/a#2 t2: a\n- org/a#3 t3: b\n## Mixed\n- org/a#4 t4: c\n- org/a#5 t5: d\n- org/a#6 t6: e');
  main({ ...repoEnv(), TRIAGE_MERGE: 'true' });
  const calls = fs.readFileSync(log, 'utf8');
  assert.match(calls, new RegExp(`^issue edit ${url(1)} --add-sub-issue ${url(6)}$`, 'm'));
  assert.deepEqual(calls.match(/^issue comment \S+/gm), [`issue comment ${url(6)}`]);
  const out = [];
  t.mock.method(console, 'log', (m) => out.push(m));
  main({ ...repoEnv(), TRIAGE_MERGE: 'true', TRIAGE_DRY_RUN: 'true' });
  assert.match(out.join('\n'), /## Planned topic parents\n- Mixed: org\/a#6 -> https:\/\/github\.com\/org\/a\/issues\/1\n/);
});

test('a single loose issue joins the listed epic the model names, preferring the same title in its repo, and a name not listed is ignored', (t) => {
  const epic = (n, title) => ({ number: n, title, body: '', labels: [], subIssuesSummary: { total: 2 } });
  const loose = (n, extra = {}) => ({ number: n, title: `t${n}`, body: '', labels: [], ...extra });
  const under = (n) => loose(n, { parent: { url: url(5) } });
  const log = fakeTools(t, `  *--search*) echo '[]' ;;
  api*) printf 'org/a\\norg/b\\n' ;;
  *"-R org/a"*) echo '${JSON.stringify([epic(1, 'Docs'), epic(5, 'Other'), under(6), under(7), loose(8)])}' ;;
  *"-R org/b"*) echo '${JSON.stringify([epic(1, 'Docs'), loose(2)])}' ;;`, '## Duplicates\n## Docs work\nEpic: org/a#1\n- org/b#2 t2: a\n## More\nEpic: org/a#8\n- org/a#6 t6: b\n- org/a#7 t7: c\n- org/a#8 t8: d');
  main({ ...repoEnv(), TRIAGE_MERGE: 'true' });
  const calls = fs.readFileSync(log, 'utf8');
  assert.match(fs.readFileSync(path.join(path.dirname(log), 'pi.log'), 'utf8'), /^epic org\/a#1: Docs$/m);
  assert.doesNotMatch(calls, /^issue create -R/m);
  assert.deepEqual(calls.split('\n').filter((l) => l.includes('--add-sub-issue')), [
    `issue edit ${url(1, 'org/b')} --add-sub-issue ${url(2, 'org/b')}`,
    `issue edit ${url(5)} --add-sub-issue ${url(8)}`,
  ]);
});

test('a group of epics or of only two loose issues gets no new parent', (t) => {
  const epic = (n) => ({ number: n, title: `t${n}`, body: '', labels: [], subIssuesSummary: { total: 1 } });
  const loose = (n) => ({ number: n, title: `t${n}`, body: '', labels: [] });
  const log = fakeTools(t, `  *--search*) echo '[]' ;;
  api*) echo org/a ;;
  *--limit*) echo '${JSON.stringify([epic(1), epic(2), loose(3), loose(4)])}' ;;`, '## Duplicates\n## Hooks\nHooks.\n- org/a#1 e1: a\n- org/a#2 e2: b\n## Pair\n- org/a#3 t3: c\n- org/a#4 t4: d');
  main({ ...repoEnv(), TRIAGE_MERGE: 'true' });
  assert.doesNotMatch(fs.readFileSync(log, 'utf8'), /^issue create -R|--add-sub-issue/m);
});

const botParent = (number, total) => ({ number, title: `topic ${number}`, body: 'x\n<!-- triage-topic -->', labels: [], author: { is_bot: true }, subIssuesSummary: { total } });
const child = (number, parent, extra = {}) => ({ number, title: `t${number}`, body: '', labels: [], parent: { url: url(parent) }, ...extra });
const cleanupSetup = (t) => {
  const listed = [botParent(10, 2), child(11, 10), child(12, 10, { subIssuesSummary: { total: 1 } }), botParent(30, 2), child(31, 30), child(32, 30), { number: 20, title: 'Dashboard', body: '', labels: [], author: { is_bot: true } }];
  const ids = (ns) => ns.map((n) => `- org/a#${n} t: ok`).join('\n');
  return fakeTools(t, `  *--search*) echo '[]' ;;
  api*) echo org/a ;;
  *--limit*) printf '%s\n' '${JSON.stringify(listed)}' ;;`, `## Duplicates\n## Gone\nGone.\n${ids([10, 11, 12])}\n## Kept\nKept.\n${ids([30, 31, 32])}`);
};

test('a topic of two loose issues gets no parent, and the warning names only issues left with no group and no open parent', (t) => {
  const loose = (n, extra = {}) => ({ number: n, title: `t${n}`, body: '', labels: [], ...extra });
  const listed = [loose(1), loose(2, { parent: { url: url(7, 'org/z') } }), loose(3, { subIssuesSummary: { total: 1 } }), loose(4), loose(5)];
  fakeTools(t, `  *--search*) echo '[]' ;;
  api*) echo org/a ;;
  *"view ${url(7, 'org/z')}"*) echo '{"state":"OPEN"}' ;;
  *--limit*) echo '${JSON.stringify(listed)}' ;;`, '## Duplicates\n## Hooks\n- org/a#4 t4: a\n- org/a#5 t5: b');
  const out = [];
  t.mock.method(console, 'log', (m) => out.push(String(m)));
  t.mock.method(console, 'warn', (m) => out.push(String(m)));
  main({ ...repoEnv(), TRIAGE_MERGE: 'true', TRIAGE_DRY_RUN: 'true', TRIAGE_SCORE_RULES: '' });
  assert.deepEqual(out.filter((l) => l.startsWith('::warning::')), ['::warning::Issues with no group and no open parent: org/a#1']);
});

test('a bot-made topic parent with fewer than 2 open non-epic children is emptied and closed as not planned, and healthy parents stay', (t) => {
  const log = cleanupSetup(t);
  main({ ...repoEnv(), TRIAGE_MERGE: 'true' });
  const calls = fs.readFileSync(log, 'utf8');
  assert.match(calls, new RegExp(`^issue edit ${url(10)} --remove-sub-issue ${url(11)},${url(12)}$`, 'm'));
  assert.match(calls, new RegExp(`^issue close ${url(10)} --reason not planned --comment \\[LLM\\] .+$`, 'm'));
  assert.equal(calls.match(/^issue close/gm).length, 1);
  assert.doesNotMatch(calls, /^issue create -R|--add-sub-issue/m);
});

test('a second run over a group already under a topic parent with commented members changes nothing', (t) => {
  const done = { comments: [{ body: 'grouped <!-- triage-topic -->' }] };
  const listed = [botParent(10, 2), child(11, 10, done), child(12, 10, done)];
  const log = fakeTools(t, `  *--search*) echo '[{"number":9,"title":"Daily issue triage summary"}]' ;;
  api*) echo org/a ;;
  *view*) echo '{"state":"OPEN"}' ;;
  *--limit*) printf '%s\n' '${JSON.stringify(listed)}' ;;`, '## Duplicates\n## Hooks\nHooks.\n- org/a#10 topic: p\n- org/a#11 t: a\n- org/a#12 t: b');
  main({ ...repoEnv(), TRIAGE_MERGE: 'true' });
  assert.doesNotMatch(fs.readFileSync(log, 'utf8'), /^issue (create|close|comment|edit [^\n]*--(add|remove)-sub-issue)/m);
});

test('a topic parent whose listed children are fewer than its open sub-issues is not closed', (t) => {
  const log = fakeTools(t, `  *--search*) echo '[]' ;;
  api*) echo org/a ;;
  *--limit*) printf '%s\n' '${JSON.stringify([botParent(10, 3), child(11, 10)])}' ;;`, '## Duplicates\n- org/a#11 t: ok');
  main({ ...repoEnv(), TRIAGE_MERGE: 'true' });
  assert.doesNotMatch(fs.readFileSync(log, 'utf8'), /^issue close/m);
});

test('a dry run lists the topic parents it would dissolve and writes nothing', (t) => {
  const log = cleanupSetup(t);
  const out = [];
  t.mock.method(console, 'log', (m) => out.push(m));
  main({ ...repoEnv(), TRIAGE_MERGE: 'true', TRIAGE_DRY_RUN: 'true' });
  assert.doesNotMatch(fs.readFileSync(log, 'utf8'), /^issue (close|edit|comment|create)/m);
  assert.match(out.join('\n'), /## Planned topic parent cleanups\n- org\/a#10: .*org\/a#11, org\/a#12/);
});

test('a new topic parent gets the Epic type in the same tidy pass, after the topics are written, and issues that have a type keep it', (t) => {
  const state = (n, type) => ({ number: n, id: `I${n}`, issueType: type && { name: type }, issueFieldValues: { nodes: [{ __typename: 'IssueFieldMultiSelectValue', field: { name: 'Priority flags' }, options: [{ name: 'x' }] }] } });
  const listed = [1, 2, 3].map((n) => ({ number: n, title: `t${n}`, body: '', labels: [] }));
  const log = fakeTools(t, `  *--search*) echo '[]' ;;
  *mutation*) ;;
  *issueFields*) echo '[{"name":"Priority flags","id":"F1","options":[{"name":"Breaks feature","id":"o1"}]},{"name":"Effort flags","id":"F2","options":[]},{"name":"Est lines","id":"F3"}]' ;;
  *issueTypes*) echo '{"types":[{"name":"Epic","id":"TE"}],"issues":${JSON.stringify([state(1, 'Bug'), state(2, 'Bug'), state(3, 'Bug'), { ...state(9, null), issueFieldValues: { nodes: [] } }])}}' ;;
  "issue create"*) echo ${url(9)} ;;
  api*) echo org/a ;;
  *--limit*) echo '${JSON.stringify(listed)}' ;;`, '## Duplicates\n## Hooks\nHooks.\n- org/a#1 t1: a\n- org/a#2 t2: b\n- org/a#3 t3: c', '- org/a#9: type=Bug; flags=Breaks feature; effort=none; lines=50');
  main({ ...repoEnv(), TRIAGE_MERGE: 'true' });
  const calls = fs.readFileSync(log, 'utf8').split('\n');
  const typed = calls.findIndex((c) => /updateIssue\(input: \{id: "I9", issueTypeId: "TE"\}\)/.test(c));
  assert.ok(typed > calls.findIndex((c) => c.startsWith('issue edit') && c.includes('--add-sub-issue')));
  assert.equal(calls.filter((c) => /updateIssue/.test(c)).length, 1);
  assert.ok(calls.some((c) => /setIssueFieldValue\(input: \{issueId: "I9", issueFields: \[\{fieldId: "F1", multiSelectOptionIds: \["o1"\]\}/.test(c)));
  assert.equal(fs.readFileSync(path.join(path.dirname(log), 'fai-prompts.log'), 'utf8'), 'issue score --write -R org/a 9\n');
});

test('an issue that merged PRs may cover gets one maybe-done comment and a summary line, and stays open', (t) => {
  const pr = `'{"url":"https://github.com/org/a/pull/5","title":"fix","body":""}'`;
  const listed = [{ number: 1, title: 'a', body: '', labels: [] }, { number: 2, title: 'b', body: '', labels: [], comments: [{ body: '<!-- triage-maybe-done -->' }] }];
  const log = fakeTools(t, `  *--search*) echo '[]' ;;
  *issues/1/timeline*) echo ${pr} ;;
  *issues/2/timeline*) echo ${pr} ;;
  api*) echo org/a ;;
  *--limit*) echo '${JSON.stringify(listed)}' ;;`, '## A\n- org/a#1 a: the fix PR covers it\n## B\n- org/a#2 b: same');
  main({ ...repoEnv(), TRIAGE_MERGE: 'true' });
  const calls = fs.readFileSync(log, 'utf8');
  assert.match(calls, new RegExp(`^issue comment ${url(1)} --body \\[LLM\\] Maybe done: the fix PR covers it`, 'm'));
  assert.doesNotMatch(calls, new RegExp(`^issue comment ${url(2)} `, 'm'));
  assert.doesNotMatch(calls, /^issue close/m);
  assert.match(calls, /## Maybe done\n- org\/a#1: the fix PR covers it/);
});

test('input too large for the budget fails before any request', () => {
  const big = Array.from({ length: 2000 }, (_, i) => ({ number: i + 1, title: 't', body: 'x'.repeat(1200), labels: [] }));
  let calls = 0;
  assert.throws(() => triage(big, ['a'], () => { calls += 1; return ''; }), /above the budget/);
  assert.equal(calls, 0);
});

test('a dry run prints the summary to the log and job summary and writes nothing to GitHub', (t) => {
  const log = fakeTools(t, `  *--search*) echo '[]' ;;
  api*) echo org/a ;;
  *--limit*) echo '[{"number":1,"title":"a","body":"","labels":[]}]' ;;`, '- org/a#1 a: ok');
  const summaryFile = path.join(path.dirname(log), 'step-summary.md');
  const out = [];
  t.mock.method(console, 'log', (m) => out.push(m));
  main({ ...repoEnv(), TRIAGE_DRY_RUN: 'true', GITHUB_STEP_SUMMARY: summaryFile });
  assert.doesNotMatch(fs.readFileSync(log, 'utf8'), /issue (create|edit|pin)/);
  assert.match(out.join('\n'), /- org\/a#1 a: ok/);
  assert.match(fs.readFileSync(summaryFile, 'utf8'), /- org\/a#1 a: ok/);
});

test('a batch never holds more issues than the model can list within its output limit', () => {
  const many = Array.from({ length: 120 }, (_, i) => ({ number: i + 1, title: 't', body: 'x', labels: [] }));
  for (const batch of buildBatches(many)) assert.ok(batch.length <= MAX_BATCH_ISSUES);
});

test('askPi raises the output cap, turns thinking off and retries a 429 once', () => {
  const runs = [];
  const sleeps = [];
  const exec = (_cmd, args, opts) => {
    const dir = opts.env.PI_CODING_AGENT_DIR;
    runs.push({ args, models: JSON.parse(fs.readFileSync(path.join(dir, 'models.json'), 'utf8')) });
    if (runs.length === 1) throw Object.assign(new Error('failed'), { stderr: '429 rate limited' });
    return JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } });
  };
  assert.equal(askPi('openrouter/free', 'p', {}, { exec, sleep: (ms) => sleeps.push(ms) }), 'ok');
  assert.equal(runs.length, 2);
  assert.equal(sleeps.length, 1);
  assert.equal(runs[0].args[runs[0].args.indexOf('--thinking') + 1], 'off');
  assert.ok(runs[0].models.providers.openrouter.modelOverrides['openrouter/free'].maxTokens > 4096);
  const other = () => { throw new Error('boom'); };
  assert.throws(() => askPi('m', 'p', {}, { exec: other, sleep: () => sleeps.push(1) }), /boom/);
  assert.equal(sleeps.length, 1);
});

test('pi config tags OpenRouter requests with the run trace id and the model as span name', () => {
  const config = piModelsConfig('a/b:free', { GITHUB_RUN_ID: '123' });
  const [entry] = config.providers.openrouter.models;
  assert.equal(entry.id, 'a/b:free');
  assert.deepEqual(entry.samplingParams, { trace: { trace_id: '123', span_name: 'a/b:free' } });
  assert.deepEqual(piModelsConfig('m', {}).providers.openrouter.models[0].samplingParams, { trace: { span_name: 'm' } });
});

test('askClaude runs the Claude Code CLI with no tools, the system prompt and the prompt on stdin', () => {
  const calls = [];
  const exec = (cmd, args, opts) => { calls.push({ cmd, args, opts }); return JSON.stringify({ result: 'out', usage: { input_tokens: 1, output_tokens: 1 } }); };
  assert.equal(askClaude('p', { CLAUDE_CODE_OAUTH_TOKEN: 't' }, { exec }), 'out');
  assert.equal(calls[0].cmd, 'claude');
  assert.ok(calls[0].args.includes('--print'));
  assert.equal(calls[0].args[calls[0].args.indexOf('--tools') + 1], '');
  assert.equal(calls[0].opts.input, 'p');
  assert.equal(calls[0].opts.env.CLAUDE_CODE_OAUTH_TOKEN, 't');
});

test('Claude comes first only when the token is set, and OpenRouter models stay as the fallback', () => {
  assert.deepEqual(triageModels({ TRIAGE_MODEL: 'a', TRIAGE_FALLBACK_MODEL: 'b' }), ['a', 'b']);
  assert.deepEqual(triageModels({ CLAUDE_CODE_OAUTH_TOKEN: 't', TRIAGE_MODEL: 'a', TRIAGE_FALLBACK_MODEL: 'b' }), ['claude', 'a', 'b']);
  assert.deepEqual(triageModels({ CLAUDE_CODE_OAUTH_TOKEN: 't' }), ['claude']);
});

test('a failed Claude run falls back to the OpenRouter model', () => {
  const asked = [];
  const ask = (model, prompt, env) => askModel(model, prompt, env, {
    claude: () => { throw new Error('usage limit'); },
    pi: (m, p) => { asked.push(m); return echo(m, p); },
  });
  const result = triage(issues, ['claude', 'a'], ask);
  assert.equal(result.model, 'a');
  assert.deepEqual(asked, ['a']);
});

const IDS = '{"issue":{"id":"I9"},"issueTypes":{"nodes":[{"id":"TE","name":"Epic"}]},"planningStatuses":{"nodes":[{"id":"S1","name":"Not planned"}]}}';

test('the topic pass keeps topics flat: no epic under a topic parent, one home per run, thin parents closed, closed parents ignored', (t) => {
  const loose = (n, extra = {}) => ({ number: n, title: `t${n}`, body: '', labels: [], ...extra });
  const under = (n, parent, extra = {}) => loose(n, { parent: { url: url(parent) }, ...extra });
  const listed = [
    loose(1, { subIssuesSummary: { total: 3 } }), under(2, 1), under(3, 1), under(5, 1), loose(4), loose(6),
    botParent(30, 3), under(31, 30), under(32, 30), under(33, 30, { subIssuesSummary: { total: 1 } }),
    botParent(40, 1), under(41, 40),
    loose(50, { parent: { url: url(7, 'org/z') } }), loose(51), loose(52),
  ];
  const log = fakeTools(t, `  *"api graphql"*) echo '${IDS}' ;;
  *--search*) echo '[]' ;;
  api*) echo org/a ;;
  "issue create"*) echo ${url(9)} ;;
  *"view ${url(1)}"*) echo '{"state":"OPEN"}' ;;
  *"view ${url(7, 'org/z')}"*) echo '{"state":"CLOSED"}' ;;
  *--limit*) printf '%s\n' '${JSON.stringify(listed)}' ;;`,
  '## Duplicates\n## One\nOne.\n- org/a#1 e: a\n- org/a#2 t: b\n- org/a#6 t: c\n## Two\nTwo.\n- org/a#3 t: d\n- org/a#5 t: e\n- org/a#4 t: f\n## Three\nThree.\n- org/a#50 t: g\n- org/a#51 t: h\n- org/a#52 t: h\n## Rest\nRest.\n- org/a#30 p: i\n- org/a#31 t: j\n- org/a#32 t: k\n- org/a#33 e: l\n- org/a#40 p: m\n## Four\nFour.\n- org/a#6 t: n\n- org/a#51 t: o');
  main({ ...repoEnv(), TRIAGE_MERGE: 'true' });
  const calls = fs.readFileSync(log, 'utf8');
  // The model sees each issue's parent and open sub-issue count.
  const sent = fs.readFileSync(path.join(path.dirname(log), 'pi.log'), 'utf8');
  assert.match(sent, /\[3 open sub-issues\]/);
  assert.match(sent, /\[parent #1\]/);
  const lines = (re) => calls.split('\n').filter((l) => re.test(l));
  // The shared home takes its loose issue once, and is not reused by the next group.
  assert.deepEqual(lines(/--add-sub-issue/), [`issue edit ${url(1)} --add-sub-issue ${url(6)}`, `issue edit ${url(9)} --add-sub-issue ${url(50)},${url(51)},${url(52)}`]);
  // An issue under a closed parent counts as loose: the new topic parent is an Epic with success criteria and links to its children.
  assert.equal(lines(/^issue create -R/).length, 1);
  assert.match(calls, /^issue create -R [\s\S]*## Issues\n\n- #50\n- #51\n- #52\n\n## Success criteria\n\n- .+$/m);
  assert.match(calls, /<!-- triage-topic -->\n\n## Issues/);
  assert.match(calls, /updateIssue\(input: \{id: "I9", issueTypeId: "TE"\}\)/);
  // The epic child leaves the healthy topic parent, which stays open. The thin parent loses its child and closes with Status Not planned.
  assert.deepEqual(lines(/--remove-sub-issue/), [`issue edit ${url(30)} --remove-sub-issue ${url(33)}`, `issue edit ${url(40)} --remove-sub-issue ${url(41)}`]);
  assert.deepEqual(lines(/^issue close/).map((l) => l.split(' ')[2]), [url(40)]);
  assert.match(calls, /setIssueStatus\(input: \{issueId: "I9", statusId: "S1"\}\)/);
  // The epic child that was just unlinked is not told it was grouped under that parent.
  assert.doesNotMatch(calls, new RegExp(`^issue comment ${url(33)} `, 'm'));
});
