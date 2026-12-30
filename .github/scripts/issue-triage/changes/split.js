// Splits large issues for the daily triage (triage.js): comments a proposal once on each large issue,
// and files the proposed pieces as sub-issues once a human adds the label triage:split. Needs one model request.
const SPLIT_LABEL = 'triage:split';
const PROPOSAL_MARKER = '<!-- triage-split-proposal -->';
const FILED_MARKER = '<!-- triage-split-filed -->';
const MIN_BODY = 1500;
const MAX_CANDIDATES = 5;
const BODY_LIMIT = 4000;
const TITLES_LIMIT = 6000;
const DAY_MS = 86400000;

const refOf = (issue) => `${issue.repo}#${issue.number}`;
const urlOf = (issue) => `https://github.com/${issue.repo}/issues/${issue.number}`;
const commentWith = (issue, marker) => (issue.comments || []).find((c) => (c.body || '').includes(marker));
const normal = (title) => title.toLowerCase().replace(/\W+/g, ' ').trim();

const describeFull = (i) => `${refOf(i)} ${i.title}\n${(i.body || '').replace(/\s+/g, ' ').trim().slice(0, BODY_LIMIT)}`;
const openTitles = (open) => open.map((i) => `- ${i.title}`).join('\n').slice(0, TITLES_LIMIT);

function splitPrompt() {
  return 'You propose splits of large GitHub issues that mix several independent changes. Reply with Markdown only. ' +
    'For each issue worth splitting, write a line "## <id>", where <id> is the issue id exactly as given, then two to five lines "- <title>: <one sentence>" ' +
    'for the pieces, each a change that can be done alone. Omit a piece that an open issue in the list of open issue titles already covers. Write nothing for an issue that is one change.';
}

function parsePieces(text) {
  return [...text.matchAll(/^\s*[-*] ([^:\n]+?): (.+)$/gm)].map((m) => ({ title: m[1].trim(), description: m[2].trim() }));
}

function parseAnswer(text) {
  const out = new Map();
  for (const part of text.split(/^## /m).slice(1)) {
    const [id, ...rest] = part.split('\n');
    const pieces = parsePieces(rest.join('\n'));
    if (pieces.length > 1) out.set(id.trim(), pieces);
  }
  return out;
}

// Plans a proposal for each large issue without one, and the pieces to file for each issue that has the label and a proposal but no filed marker.
function plannedSplit(issues, closed, ask, { start = Math.floor(Date.now() / DAY_MS) * MAX_CANDIDATES } = {}) {
  const open = issues.filter((i) => !closed.has(i));
  const titles = new Set(issues.map((i) => normal(i.title)));
  const files = [];
  for (const issue of open) {
    const found = commentWith(issue, PROPOSAL_MARKER);
    if (!found || commentWith(issue, FILED_MARKER) || !(issue.labels || []).some((l) => l.name === SPLIT_LABEL)) continue;
    const pieces = parsePieces(found.body).filter((p) => !titles.has(normal(p.title)) && titles.add(normal(p.title)));
    if (pieces.length) files.push({ issue, pieces });
  }
  const wanted = open.filter((i) => (i.body || '').length >= MIN_BODY && !commentWith(i, PROPOSAL_MARKER));
  const from = wanted.length ? start % wanted.length : 0;
  const candidates = [...wanted.slice(from), ...wanted.slice(0, from)].slice(0, MAX_CANDIDATES);
  const proposals = [];
  if (candidates.length) {
    try {
      const found = parseAnswer(ask(`Propose splits for these issues.\n\n${candidates.map(describeFull).join('\n\n')}\n\nOpen issue titles:\n${openTitles(open)}`));
      for (const issue of candidates) if (found.has(refOf(issue))) proposals.push({ issue, pieces: found.get(refOf(issue)) });
    } catch (error) {
      console.log(`::warning::The split proposal check failed: ${error.message}`);
    }
  }
  return { proposals, files };
}

const lines = (pieces) => pieces.map((p) => `- ${p.title}: ${p.description}`).join('\n');

function applySplit(plan, run) {
  for (const { issue, pieces } of plan.proposals) {
    run(['issue', 'comment', urlOf(issue), '--body', `[LLM] This issue could be split into these pieces. Add the label ${SPLIT_LABEL} to file them as sub-issues.\n\n${lines(pieces)}\n\n${PROPOSAL_MARKER}`]);
  }
  for (const { issue, pieces } of plan.files) {
    const taken = new Set(JSON.parse(run(['issue', 'list', '-R', issue.repo, '--state', 'open', '--limit', '1000', '--json', 'title'])).map((i) => normal(i.title)));
    const made = pieces.filter((p) => !taken.has(normal(p.title))).map((p) => {
      const url = run(['issue', 'create', '-R', issue.repo, '--title', p.title, '--body', `[LLM] ${p.description}\n\nPart of ${refOf(issue)}.`]).trim();
      run(['issue', 'edit', urlOf(issue), '--add-sub-issue', url]);
      return `- ${url}`;
    });
    run(['issue', 'comment', urlOf(issue), '--body', `[LLM] Filed the pieces as sub-issues:\n${made.join('\n')}\n\n${FILED_MARKER}`]);
    run(['issue', 'edit', urlOf(issue), '--remove-label', SPLIT_LABEL]);
  }
}

function splitNote(plan, dry) {
  const sections = [[dry ? 'Planned split proposals' : 'Split proposals', plan.proposals], [dry ? 'Planned split filing' : 'Split filed', plan.files]];
  return sections.filter(([, items]) => items.length)
    .map(([title, items]) => `\n\n## ${title}\n${items.map((i) => `- ${refOf(i.issue)}: ${i.pieces.map((p) => p.title).join(', ')}`).join('\n')}`).join('');
}

module.exports = { splitPrompt, plannedSplit, applySplit, splitNote, PROPOSAL_MARKER, FILED_MARKER };
