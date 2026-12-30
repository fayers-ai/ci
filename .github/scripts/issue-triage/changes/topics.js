// Topic parents for the daily triage (triage.js): plans and writes the parent issue of each topic group.
const { refOf, urlOf, hasComment } = require('../refs.js');

const TOPIC_MARKER = '<!-- triage-topic -->';
// The org project that new topic parents join.
const PROJECT_NUMBER = '1';
const EPICS_HEADER = '\n\nExisting epics:';

const isEpic = (issue) => Boolean(issue.subIssuesSummary?.total);

// Whether the direct parent of an issue is open. A parent that is not in the listing is read once.
function parentIsOpen(issue, byUrl, views, run) {
  const { url } = issue.parent;
  if (byUrl.has(url)) return true;
  if (!views.has(url)) views.set(url, JSON.parse(run(['issue', 'view', url, '--json', 'state'])));
  return views.get(url).state === 'OPEN';
}

const closedParents = (dissolved) => new Set(dissolved.filter((d) => d.close !== false).map((d) => urlOf(d.issue)));

// The epics the run does not close.
function openEpics(issues, dissolved) {
  const gone = closedParents(dissolved);
  return issues.filter((i) => isEpic(i) && !gone.has(urlOf(i)));
}

// The list of epics the model may name, cut at whole lines to `room` characters.
function epicList(issues, room) {
  let list = EPICS_HEADER;
  for (const epic of openEpics(issues, plannedDissolves(issues))) {
    const line = `\nepic ${refOf(epic)}: ${epic.title}`;
    if (list.length + line.length > room) break;
    list += line;
  }
  return list === EPICS_HEADER ? '' : list;
}

// Tells whether an issue keeps an open parent after the dissolves.
function parentCheck(issues, run, dissolved) {
  const gone = closedParents(dissolved);
  const unlinked = new Set(dissolved.flatMap((d) => (d.children || []).map(urlOf)));
  const byUrl = new Map(issues.map((i) => [urlOf(i), i]));
  const views = new Map();
  const kept = (issue) => issue.parent && !unlinked.has(urlOf(issue)) && !gone.has(issue.parent.url) && parentIsOpen(issue, byUrl, views, run);
  return { kept, unlinked };
}

// The issues that end the run with no topic group and no open parent. An epic is a group of its own.
function leftUngrouped(issues, groups, closed, run, dissolved) {
  const grouped = new Set(groups.flatMap((g) => g.items.map((it) => it.ref)));
  const { kept } = parentCheck(issues, run, dissolved);
  return issues.filter((i) => !grouped.has(refOf(i)) && !closed.has(i) && !isEpic(i) && !kept(i));
}

// A group joins the epic the model named from the list, or the one of the same title in the repo holding most of its loose members (no open parent, no sub-issues).
// Otherwise an epic member, or the open parent of a member, that holds more than half of the members is reused. Only loose members join a reused parent.
// With neither, 3+ loose members get a new parent in the repo holding most of them.
function plannedTopics(groups, issues, closed, run, dissolved = []) {
  const { kept, unlinked } = parentCheck(issues, run, dissolved);
  const epics = openEpics(issues, dissolved);
  const placed = new Set();
  const usedHomes = new Set();
  const byRef = new Map(issues.map((i) => [refOf(i), i]));
  const topics = [];
  for (const g of groups) {
    const members = g.items.map((it) => ({ issue: byRef.get(it.ref), reason: it.reason })).filter((m) => m.issue && !closed.has(m.issue) && !placed.has(urlOf(m.issue)));
    const homes = new Map();
    const hold = (url) => homes.set(url, (homes.get(url) || 0) + 1);
    for (const { issue } of members) {
      if (isEpic(issue) && !usedHomes.has(urlOf(issue))) hold(urlOf(issue));
      if (kept(issue) && !usedHomes.has(issue.parent.url)) hold(issue.parent.url);
    }
    const loose = members.filter((m) => !kept(m.issue) && !isEpic(m.issue));
    if (!loose.length) continue;
    const repos = new Map();
    for (const m of loose) repos.set(m.issue.repo, (repos.get(m.issue.repo) || 0) + 1);
    const repo = [...repos].sort((a, b) => b[1] - a[1])[0][0];
    const named = epics.find((e) => refOf(e) === g.epic);
    const epic = named && (epics.find((e) => e.repo === repo && e.title === named.title) || named);
    if (!epic && members.length < 2) continue;
    const [home, count] = [...homes].sort((a, b) => b[1] - a[1])[0] || [];
    const parent = epic ? urlOf(epic) : count > members.length / 2 ? home : null;
    if (!parent && loose.length < 3) continue;
    const links = loose.map((m) => urlOf(m.issue));
    const joined = parent ? members.filter((m) => links.includes(urlOf(m.issue)) || urlOf(m.issue) === parent || (m.issue.parent?.url === parent && !unlinked.has(urlOf(m.issue)))) : loose;
    if (parent) usedHomes.add(parent);
    for (const m of joined) placed.add(urlOf(m.issue));
    topics.push({ title: g.title, description: g.description.join(' '), members: loose, links, repo, parent });
  }
  return topics;
}

// The topic parents (made by the triage, holding TOPIC_MARKER) that need cleaning, each with the listed children to unlink.
// A parent with fewer than 2 open children that are not epics is closed (close is true) and loses all its children.
// Any other topic parent only loses its epic children. The open count comes from the parent's own sub-issue summary, so children the listing drops still count.
function plannedDissolves(issues) {
  const children = new Map();
  for (const i of issues) if (i.parent) children.set(i.parent.url, [...(children.get(i.parent.url) || []), i]);
  return issues.filter((i) => (i.body || '').includes(TOPIC_MARKER)).map((issue) => {
    const all = children.get(urlOf(issue)) || [];
    const summary = issue.subIssuesSummary || {};
    const open = Math.max((summary.total || 0) - (summary.completed || 0), all.length);
    const close = open - all.filter(isEpic).length < 2;
    return { issue, close, children: close ? all : all.filter(isEpic) };
  }).filter((d) => d.close || d.children.length);
}

const IDS_QUERY = 'query($o: String!, $r: String!, $n: Int!) { repository(owner: $o, name: $r) { issue(number: $n) { id } issueTypes(first: 20) { nodes { id name } } planningStatuses(first: 20) { nodes { id name } } } }';

// The node id of an issue, with the repo's issue types and project statuses.
function idsOf(url, run) {
  const [, owner, repo, number] = url.match(/github\.com\/([^/]+)\/([^/]+)\/issues\/(\d+)/);
  const out = run(['api', 'graphql', '-f', `query=${IDS_QUERY}`, '-f', `o=${owner}`, '-f', `r=${repo}`, '-F', `n=${number}`, '--jq', '.data.repository']);
  return JSON.parse(out);
}

// Sets the project Status of a closed topic parent to Not planned, as the issue rules say. A failure only warns.
function markNotPlanned(url, run) {
  try {
    const found = idsOf(url, run);
    const status = found.planningStatuses.nodes.find((n) => n.name === 'Not planned');
    if (!status) return;
    run(['api', 'graphql', '-f', `query=mutation { setIssueStatus(input: {issueId: ${JSON.stringify(found.issue.id)}, statusId: ${JSON.stringify(status.id)}}) { clientMutationId } }`]);
  } catch (error) {
    console.log(`::warning::Could not set the Status of ${url}: ${error.message}`);
  }
}

// Gives a new topic parent the Epic issue type. A failure only warns.
function markEpic(url, run) {
  try {
    const found = idsOf(url, run);
    const type = found.issueTypes.nodes.find((n) => n.name === 'Epic');
    if (!type) return;
    run(['api', 'graphql', '-f', `query=mutation { updateIssue(input: {id: ${JSON.stringify(found.issue.id)}, issueTypeId: ${JSON.stringify(type.id)}}) { clientMutationId } }`]);
  } catch (error) {
    console.log(`::warning::Could not set the Epic type of ${url}: ${error.message}`);
  }
}

const shortRef = (url, repo) => {
  const m = url.match(/github\.com\/([^/]+\/[^/]+)\/issues\/(\d+)/);
  return m ? `${m[1] === repo ? '' : m[1]}#${m[2]}` : url;
};

// The body of a new topic parent: what it covers, links to its children and its success criteria (last, as issue-rules requires).
function topicBody(t) {
  const children = t.links.map((u) => `- ${shortRef(u, t.repo)}`).join('\n');
  return `[LLM] ${t.description}\n\n${TOPIC_MARKER}\n\n## Issues\n\n${children}\n\n## Success criteria\n\n- Every linked issue is done or closed.`;
}

// Removes the sub-issue links of each plan. Closes the parent as not planned, with its Status, where the plan closes it.
function applyDissolves(plans, run) {
  for (const { issue, children, close = true } of plans) {
    if (children.length) run(['issue', 'edit', urlOf(issue), '--remove-sub-issue', children.map(urlOf).join(',')]);
    if (!close) continue;
    run(['issue', 'close', urlOf(issue), '--reason', 'not planned', '--comment', '[LLM] The triage job closed this topic: it holds fewer than 2 open issues that are not epics. Its sub-issues stay open.']);
    markNotPlanned(urlOf(issue), run);
  }
}

// Creates the missing parents, links each loose member once, and comments once on each issue the first time it joins a topic.
function applyTopics(topics, org, run) {
  const linked = new Set();
  for (const t of topics) {
    if (!t.parent) {
      t.created = true;
      t.parent = run(['issue', 'create', '-R', t.repo, '--title', t.title, '--body', topicBody(t)]).trim();
      markEpic(t.parent, run);
      try {
        run(['project', 'item-add', PROJECT_NUMBER, '--owner', org, '--url', t.parent]);
      } catch (error) {
        console.log(`::warning::Could not add ${t.parent} to project ${PROJECT_NUMBER}: ${error.message}`);
      }
    }
    const links = t.links.filter((u) => u !== t.parent && !linked.has(u));
    if (links.length) run(['issue', 'edit', t.parent, '--add-sub-issue', links.join(',')]);
    for (const u of links) linked.add(u);
    for (const m of t.members) {
      if (urlOf(m.issue) === t.parent || hasComment(m.issue, TOPIC_MARKER)) continue;
      run(['issue', 'comment', urlOf(m.issue), '--body', `[LLM] The triage job grouped this issue under ${t.parent}: ${m.reason}\n\n${TOPIC_MARKER}`]);
    }
  }
}

// The parents applyTopics created, as issues the tidy pass can read.
function createdParents(topics) {
  const found = topics.filter((t) => t.created).map((t) => [t, t.parent.match(/github\.com\/([^/]+\/[^/]+)\/issues\/(\d+)/)]);
  return found.filter(([, m]) => m).map(([t, m]) => ({ repo: m[1], number: Number(m[2]), title: t.title, body: topicBody(t), labels: [] }));
}

module.exports = { TOPIC_MARKER, epicList, leftUngrouped, plannedTopics, applyTopics, createdParents, plannedDissolves, applyDissolves };
