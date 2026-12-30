// Daily issue triage: reads every open issue in every non-archived repo of the org, asks a free OpenRouter model through pi in print mode
// to group them across repos, and edits one summary issue in the repo GH_REPO names. Run by .github/workflows/issue-triage.yml. Bot-authored issues are skipped. Only true duplicates are closed, as duplicates of the oldest. The issues of a topic group with no open parent become sub-issues of one parent issue:
// an existing epic the model names from the list in its prompt or that holds most of the group, else, from 3 issues, a new issue added to org project 1. Each issue gets one comment the first time it joins a group.
// An issue whose merged PRs the model says cover it gets one "maybe done" comment and stays open.
// Env: GH_TOKEN (must reach every org repo), GH_REPO (the repo of the summary issue, which gh also reads), TRIAGE_ORG (default: owner of GH_REPO), OPENROUTER_API_KEY, TRIAGE_MODEL, TRIAGE_FALLBACK_MODEL (OpenRouter model ids),
// CLAUDE_CODE_OAUTH_TOKEN (optional, from `claude setup-token`: when set, the Claude Code CLI is tried first and the OpenRouter models are the fallback).
// Issues with a linked PR or an In progress / In review project status, or with sub-issues, are never closed, but are grouped and tidied like any other issue.
// Open issues with no type or no score flags get them from one more model request. Issues that hold flags keep them. The only Status written is Not planned on a topic parent it closes. Large issues get one split proposal comment. A human adds the label triage:split to have the pieces filed as sub-issues, deduped against open issues.
// Each model call is counted with its tokens and cost (see usage.js) in the log, GITHUB_STEP_SUMMARY and the summary issue footer.
// TRIAGE_MERGE=false writes to no issue but the summary. TRIAGE_DRY_RUN=true prints the summary and the planned changes to the log and GITHUB_STEP_SUMMARY and writes nothing to GitHub.
const { execFileSync } = require('node:child_process');
const { askClaude, askModel, triageModels, askPi, piModelsConfig } = require('./model/ask.js');
const usage = require('./model/usage.js');
const { DONE_PROMPT } = require('./model/prompts.js');
const { tidyPrompt, plannedTidy, applyTidy, scoreTidied, tidyNote } = require('./changes/tidy.js');
const { splitPrompt, plannedSplit, applySplit, splitNote } = require('./changes/split.js');
const { checkLines } = require('./lines.js');
const { refOf, urlOf, hasComment } = require('./refs.js');
const { TOPIC_MARKER, epicList, leftUngrouped, plannedTopics, applyTopics, plannedDissolves, applyDissolves, createdParents } = require('./changes/topics.js');
const fs = require('node:fs');

const SUMMARY_TITLE = 'Daily issue triage summary';
const BODY_LIMIT = 1200;
const BATCH_LIMIT = 40000;
// A batch lists at most this many issues to keep the summary short enough for the output limit.
const MAX_BATCH_ISSUES = 25;
// Free OpenRouter models allow 20 requests per minute and 50 per day. One run, fallback included, stays within both.
const MAX_REQUESTS = 20;
const ISSUE_LIMIT = 1000;

function linkedPrs(issue) {
  return (issue.closedByPullRequestsReferences || []).map((pr) => `${pr.repository.owner.login}/${pr.repository.name}#${pr.number}`);
}

// The project status names, plus the linked PRs, of an issue that is already being worked on. Empty when it is not.
function progressOf(issue) {
  const statuses = (issue.projectItems || []).map((p) => p.status?.name).filter((n) => /^in (progress|review)$/i.test(n || ''));
  const prs = linkedPrs(issue);
  return statuses.length || prs.length ? [...new Set(statuses), ...prs.map((p) => `PR ${p}`)].join(', ') : '';
}

function describe(issue) {
  const body = (issue.body || '').replace(/\s+/g, ' ').trim().slice(0, BODY_LIMIT);
  const labels = (issue.labels || []).map((l) => l.name).join(', ');
  const progress = progressOf(issue);
  const parent = issue.parent && /\/issues\/(\d+)$/.exec(issue.parent.url);
  const subs = issue.subIssuesSummary ? issue.subIssuesSummary.total - (issue.subIssuesSummary.completed || 0) : 0;
  const tree = `${parent ? ` [parent #${parent[1]}]` : ''}${subs > 0 ? ` [${subs} open sub-issues]` : ''}`;
  return `${refOf(issue)} ${issue.title}${labels ? ` [${labels}]` : ''}${progress ? ` [in progress: ${progress}]` : ''}${tree}\n${body}`;
}

function buildBatches(issues) {
  const batches = [];
  let current = [];
  let size = 0;
  for (const issue of issues) {
    const text = describe(issue);
    if (current.length && (size + text.length > BATCH_LIMIT || current.length >= MAX_BATCH_ISSUES)) {
      batches.push(current);
      current = [];
      size = 0;
    }
    current.push({ ref: refOf(issue), text });
    size += text.length;
  }
  if (current.length) batches.push(current);
  return batches;
}

// Returns the grouped summary, or throws when any request fails or the text drops an issue.
function requestsNeeded(issues) {
  const batches = buildBatches(issues).length;
  return batches > 1 ? batches + 1 : batches;
}

function summarize(issues, ask) {
  const batches = buildBatches(issues);
  const titles = new Map(issues.map((i) => [refOf(i), i.title]));
  const parts = batches.map((batch) => {
    const text = batch.map((i) => i.text).join('\n\n');
    const out = ask(`Group these issues.\n\n${text}${epicList(issues, BATCH_LIMIT - text.length)}`).trim();
    return checkLines(out, batch.map((i) => ({ ref: i.ref, title: titles.get(i.ref) })), 'Model output');
  });
  if (parts.length === 1) return parts[0];
  const text = parts.join('\n\n');
  const out = ask(`Merge these partial triage summaries into one grouped summary. Keep every issue line and Epic line.\n\n${text}${epicList(issues, BATCH_LIMIT - text.length)}`).trim();
  return checkLines(out, issues.map((i) => ({ ref: refOf(i), title: i.title })), 'Merged output');
}

// Tries each model in turn with one shared request budget. Throws when none gives a full summary.
function triage(issues, models, askModel) {
  const needed = requestsNeeded(issues);
  if (needed > MAX_REQUESTS) throw new Error(`Triage needs ${needed} requests, above the budget of ${MAX_REQUESTS}`);
  let requests = 0;
  const errors = [];
  for (const model of models) {
    const ask = (prompt) => {
      if (requests >= MAX_REQUESTS) throw new Error(`Request budget of ${MAX_REQUESTS} used up`);
      requests += 1;
      return askModel(model, prompt);
    };
    try {
      return { summary: summarize(issues, ask), model, requests };
    } catch (error) {
      errors.push(`${model}: ${error.message}`);
      console.log(`::warning::Model ${model} failed: ${error.message}`);
    }
  }
  throw new Error(`No model gave a full summary.\n${errors.join('\n')}`);
}

function gh(args) {
  return execFileSync('gh', args, { encoding: 'utf8' });
}

function faiPrompts(args) {
  return execFileSync('fai-prompts', args, { encoding: 'utf8' });
}

function findSummaryNumber() {
  const found = JSON.parse(gh(['issue', 'list', '--state', 'open', '--search', `"${SUMMARY_TITLE}" in:title`, '--json', 'number,title']));
  const match = found.find((i) => i.title === SUMMARY_TITLE);
  return match ? match.number : null;
}

// Full names of the org repos that are not archived and have issues turned on.
function listRepos(org) {
  const out = gh(['api', '--paginate', `orgs/${org}/repos?type=all&per_page=100`,
    '--jq', '.[] | select((.archived | not) and .has_issues) | .full_name']);
  return out.split('\n').map((l) => l.trim()).filter(Boolean).sort();
}

function listIssues(repo) {
  const listed = JSON.parse(gh(['issue', 'list', '-R', repo, '--state', 'open', '--limit', String(ISSUE_LIMIT), '--json', 'number,title,body,labels,assignees,closedByPullRequestsReferences,projectItems,createdAt,subIssuesSummary,parent,comments,author']));
  if (listed.length >= ISSUE_LIMIT) throw new Error(`${repo} has ${ISSUE_LIMIT} or more open issues. The triage cannot read them all.`);
  return listed.filter((i) => !(i.author?.is_bot) || (i.body || '').includes(TOPIC_MARKER)).map((i) => ({ ...i, repo }));
}

const REF = '((?:[\\w.-]+\\/[\\w.-]+)?#\\d+)';
const DUPLICATE_LINE = new RegExp(`^\\s*[-*] ${REF} duplicate of ${REF}[^:]*:?\\s*(.*)$`, 'i');

const ITEM_LINE = new RegExp(`^\\s*[-*] ${REF}`);
const EPIC_LINE = /^[\s*_-]*Epic[*_]*:/i;
const DONE_MARKER = '<!-- triage-maybe-done -->';

// The duplicate pairs and the topic groups from the summary. A topic is a heading, its Epic line and description lines, then its issue lines.
function parseSummary(summary) {
  const duplicates = [];
  const groups = [];
  let group = null;
  for (const line of summary.split('\n')) {
    const heading = line.match(/^#{1,6}\s+(.*\S)/);
    const dup = line.match(DUPLICATE_LINE);
    const item = line.match(ITEM_LINE);
    if (heading) {
      const title = heading[1].replace(/[*_`]/g, '').trim();
      group = /^(duplicates|ungrouped)$/i.test(title) ? null : { title, description: [], items: [] };
      if (group) groups.push(group);
    } else if (dup) {
      duplicates.push({ ref: dup[1], of: dup[2], reason: dup[3].trim() });
    } else if (item && group) {
      const at = line.lastIndexOf(': ');
      group.items.push({ ref: item[1], reason: at < 0 ? '' : line.slice(at + 2).trim() });
    } else if (group && EPIC_LINE.test(line)) {
      group.epic = line.match(new RegExp(REF))?.[1];
    } else if (group && !group.items.length && line.trim()) {
      group.description.push(line.trim());
    }
  }
  return { duplicates, groups };
}

// Each pair keeps the oldest issue. An issue with sub-issues, being worked on, or already closed by another pair is never closed.
// A pair in different repos is never a duplicate, as each repo needs its own fix. It goes to `crossRepo` instead.
function plannedDuplicates(duplicates, issues, crossRepo = []) {
  const byRef = new Map(issues.map((i) => [refOf(i), i]));
  const closed = new Set();
  const plans = [];
  for (const d of duplicates) {
    const pair = [byRef.get(d.ref), byRef.get(d.of)];
    if (!pair[0] || !pair[1] || pair[0] === pair[1]) continue;
    if (pair[0].repo !== pair[1].repo) {
      console.log(`::warning::${d.ref} and ${d.of} are in different repos, so they are not duplicates. Both stay open.`);
      crossRepo.push(d);
      continue;
    }
    const [keep, close] = pair.sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || '') || a.number - b.number);
    if (closed.has(close) || closed.has(keep) || close.subIssuesSummary?.total || progressOf(close)) continue;
    closed.add(close);
    plans.push({ keep, close, reason: d.reason });
  }
  return plans;
}

// Puts each dropped cross-repo pair into a topic group, so both issues stay grouped.
function groupCrossRepo(groups, pairs) {
  for (const d of pairs) {
    const reason = d.reason || 'related to the same problem';
    const found = groups.find((g) => g.items.some((it) => it.ref === d.ref || it.ref === d.of));
    const group = found || { title: 'Same problem in different repos', description: ['These issues need a separate fix in each repo.'], items: [] };
    if (!found) groups.push(group);
    for (const ref of [d.ref, d.of]) if (!groups.some((g) => g.items.some((it) => it.ref === ref))) group.items.push({ ref, reason });
  }
}

// Closes each duplicate with the reason and adds its labels that the kept issue's repo uses to the kept issue.
function closeDuplicates(plans, issues) {
  for (const { keep, close, reason } of plans) {
    gh(['issue', 'close', urlOf(close), '--duplicate-of', urlOf(keep), '--comment', `[LLM] Duplicate of ${urlOf(keep)}: ${reason}`]);
    const known = new Set(issues.filter((i) => i.repo === keep.repo).flatMap((i) => (i.labels || []).map((l) => l.name)));
    const have = new Set((keep.labels || []).map((l) => l.name));
    const labels = (close.labels || []).map((l) => l.name).filter((n) => known.has(n) && !have.has(n));
    if (labels.length) gh(['issue', 'edit', urlOf(keep), '--add-label', labels.join(',')]);
  }
}

// The merged PRs that mention or close an issue.
function mergedPrs(issue) {
  const out = gh(['api', '--paginate', `repos/${issue.repo}/issues/${issue.number}/timeline`, '--jq',
    '.[] | select(.event == "cross-referenced") | .source.issue | select(.pull_request.merged_at != null) | {url: .html_url, title, body}']);
  return out.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
}

// Asks the model once which issues their merged PRs cover. Each issue with merged PRs and no maybe-done comment yet is a candidate.
function maybeDone(issues, closed, ask) {
  const candidates = issues.filter((i) => !closed.has(i) && !hasComment(i, DONE_MARKER)).map((issue) => ({ issue, prs: mergedPrs(issue) })).filter((c) => c.prs.length);
  const asked = [];
  let size = 0;
  for (const c of candidates) {
    const text = `${describe(c.issue)}\nMerged PRs:\n${c.prs.map((p) => `- ${p.url} ${p.title}: ${(p.body || '').replace(/\s+/g, ' ').slice(0, BODY_LIMIT / 2)}`).join('\n')}`;
    if (size + text.length > BATCH_LIMIT) break;
    asked.push({ ...c, text });
    size += text.length;
  }
  if (!asked.length) return [];
  const byRef = new Map(asked.map((c) => [refOf(c.issue), c]));
  const found = new Map();
  for (const line of ask(`Check these issues.\n\n${asked.map((c) => c.text).join('\n\n')}`).split('\n')) {
    const item = line.match(ITEM_LINE);
    const at = line.lastIndexOf(': ');
    if (item && byRef.has(item[1])) found.set(item[1], { ...byRef.get(item[1]), reason: at < 0 ? '' : line.slice(at + 2).trim() });
  }
  return [...found.values()];
}

function commentDone(done) {
  for (const d of done) {
    gh(['issue', 'comment', urlOf(d.issue), '--body', `[LLM] Maybe done: ${d.reason.replace(/\.$/, '')}. Merged PRs: ${d.prs.map((p) => p.url).join(', ')}. Close this issue if they cover it.\n\n${DONE_MARKER}`]);
  }
}

function planNote(plans, topics, done, dry, dissolves) {
  const dups = plans.map((p) => `- ${refOf(p.close)} duplicate of ${refOf(p.keep)}: ${p.reason}`);
  const parents = topics.map((t) => `- ${t.title}: ${t.members.map((m) => refOf(m.issue)).join(', ')} -> ${t.parent || `new issue in ${t.repo}`}`);
  const cleanups = dissolves.map((d) => `- ${refOf(d.issue)}: ${d.children.length ? d.children.map(refOf).join(', ') : 'no open children'}`);
  const maybe = done.map((d) => `- ${refOf(d.issue)}: ${d.reason} (${d.prs.map((p) => p.url).join(', ')})`);
  return [[dry ? 'Planned duplicate closes' : 'Closed as duplicates', dups], [dry ? 'Planned topic parent cleanups' : 'Topic parents closed', cleanups], [dry ? 'Planned topic parents' : 'Topic parents', parents], ['Maybe done', maybe]]
    .filter(([, lines]) => lines.length).map(([title, lines]) => `\n\n## ${title}\n${lines.join('\n')}`).join('');
}

function main(env = process.env) {
  const current = env.GH_REPO;
  const org = env.TRIAGE_ORG || (current || '').split('/')[0];
  if (!org) throw new Error('Set TRIAGE_ORG or GH_REPO.');
  const dry = env.TRIAGE_DRY_RUN === 'true';
  usage.reset();
  const summaryNumber = findSummaryNumber();
  const issues = [];
  const repos = listRepos(org);
  // A repo that cannot be read aborts the run, so the summary never covers only part of the org.
  for (const repo of repos) issues.push(...listIssues(repo).filter((i) => !(repo === current && i.number === summaryNumber)));
  let body;
  let duplicates = [];
  let topics = [];
  let dissolves = [];
  let done = [];
  let [tidy, split] = [[], null];
  if (!issues.length) {
    console.log('No open issues to triage.');
    body = `No open issues in ${repos.length} repos of \`${org}\`. The daily triage job rewrites this issue.\n`;
  } else {
    const { summary, model, requests } = triage(issues, triageModels(env), (m, prompt) => askModel(m, prompt, env));
    const merge = env.TRIAGE_MERGE !== 'false';
    let closed = new Set();
    // Plans the type and flags of the open issues and of the topic parents made this run, with one model request. Topic parents are Epics.
    const planTidy = (extra) => {
      if (requests + 2 > MAX_REQUESTS || !env.TRIAGE_SCORE_RULES) return [];
      try {
        const rules = JSON.parse(env.TRIAGE_SCORE_RULES);
        const all = [...issues, ...extra];
        const epics = new Set(all.filter((i) => (i.body || '').includes(TOPIC_MARKER)).map(refOf));
        const label = (prompt) => {
          const reply = askModel(model, prompt, env, { system: tidyPrompt(rules) });
          if (!reply) throw new Error('The model gave no labels');
          return reply;
        };
        return plannedTidy(all, closed, label, describe, gh, { rules, epics });
      } catch (error) {
        console.log(`::warning::The type and flags check failed: ${error.message}`);
        return [];
      }
    };
    const parsed = parseSummary(summary);
    if (merge) {
      const crossRepo = [];
      duplicates = plannedDuplicates(parsed.duplicates, issues, crossRepo);
      groupCrossRepo(parsed.groups, crossRepo);
      dissolves = plannedDissolves(issues);
      closed = new Set([...duplicates.map((d) => d.close), ...dissolves.filter((d) => d.close).map((d) => d.issue)]);
      topics = plannedTopics(parsed.groups, issues, closed, gh, dissolves);
      if (requests < MAX_REQUESTS) {
        try {
          done = maybeDone(issues, closed, (prompt) => askModel(model, prompt, env, { system: DONE_PROMPT }));
        } catch (error) {
          console.log(`::warning::The maybe-done check failed: ${error.message}`);
        }
      }
      if (requests + 3 <= MAX_REQUESTS) split = plannedSplit(issues, closed, (prompt) => askModel(model, prompt, env, { system: splitPrompt() }));
      if (dry) tidy = planTidy([]);
    }
    const left = leftUngrouped(issues, parsed.groups, closed, gh, dissolves);
    if (left.length) console.log(`::warning::Issues with no group and no open parent: ${left.map(refOf).join(', ')}`);
    if (!dry) {
      closeDuplicates(duplicates, issues);
      applyDissolves(dissolves, gh);
      applyTopics(topics, org, gh);
      if (merge) tidy = planTidy(createdParents(topics));
      commentDone(done);
      applyTidy(tidy, gh);
      scoreTidied(tidy, faiPrompts);
      if (split) applySplit(split, gh);
    }
    body = `${summary}${planNote(duplicates, topics, done, dry, dissolves)}${tidyNote(tidy, dry)}${split ? splitNote(split, dry) : ''}\n\n---\nSummary of ${issues.length} open issues in ${repos.length} repos of \`${org}\` from \`${model}\`. The daily triage job rewrites this issue.\n`;
  }
  if (usage.count()) {
    body += `\nUsage: ${usage.footer()}.\n`;
    console.log(usage.report());
    if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${usage.report()}\n`);
  }
  if (dry) {
    console.log(`Dry run. Nothing is written to GitHub.\n\n${body}`);
    if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${body}\n`);
    return;
  }
  if (!issues.length && !summaryNumber) return;
  let target = String(summaryNumber);
  if (summaryNumber) gh(['issue', 'edit', target, '--body', body]);
  else target = gh(['issue', 'create', '--title', SUMMARY_TITLE, '--body', body]).trim();
  try {
    gh(['issue', 'pin', target]);
  } catch (error) {
    // A summary created this run is closed, so the next run does not find a duplicate that was never pinned.
    if (!summaryNumber) gh(['issue', 'close', target]);
    throw error;
  }
}

module.exports = { askClaude, askModel, triageModels, askPi, piModelsConfig, buildBatches, parseSummary, listRepos, main, summarize, triage, MAX_REQUESTS, MAX_BATCH_ISSUES };

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.log(`::error::${error.message}`);
    process.exitCode = 1;
  }
}
