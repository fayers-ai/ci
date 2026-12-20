const KEY = /^([^\s#-][^:]*?)\s*:(\s|$)/;
const MARKER = '# keep';
const RETIRED_EVENTS = ['pull_request_target', 'push'];
const isBlank = (line) => line.trim() === '';
const isComment = (line) => line.trimStart().startsWith('#');
const indentOf = (line) => line.search(/\S/);

function entries(lines, from, to) {
  const found = new Map();
  const first = lines.findIndex((line, i) => i >= from && i < to && !isBlank(line) && !isComment(line));
  if (first < 0) {
    return found;
  }
  const indent = indentOf(lines[first]);
  let entry;
  for (let i = first; i < to; i++) {
    const line = lines[i];
    if (isBlank(line) || (isComment(line) && indentOf(line) <= indent)) {
      continue;
    }
    const key = indentOf(line) === indent && !isComment(line) && line.trim().match(KEY);
    if (key) {
      const marked = lines[i - 1]?.trim() === MARKER;
      entry = { from: i, first: marked ? i - 1 : i, to: i + 1, marked };
      found.set(key[1].replace(/^(["'])(.*)\1$/, '$2'), entry);
    } else {
      entry.to = i + 1;
    }
  }
  return found;
}

const children = (lines, entry) => (entry ? entries(lines, entry.from + 1, entry.to) : new Map());
const top = (lines) => entries(lines, 0, lines.length);
const jobsOf = (lines) => children(lines, top(lines).get('jobs'));
const textOf = (lines, entry) => lines.slice(entry.from, entry.to).join('\n');

function require_(value, message) {
  if (!value) {
    throw new Error(message);
  }
  return value;
}

function replace(lines, entry, kept) {
  lines.splice(entry.first, entry.to - entry.first, ...kept);
}

function carriedBlocks(lines) {
  const blocks = [];
  const concurrency = top(lines).get('concurrency');
  if (concurrency?.marked) {
    blocks.push({ label: 'concurrency', entry: concurrency });
  }
  for (const [event, entry] of children(lines, top(lines).get('on'))) {
    if (entry.marked) {
      blocks.push({ label: `on.${event}`, event, entry });
    }
  }
  const markers = lines.filter((line) => line.trim() === MARKER).length;
  require_(markers === blocks.length, `The marker must be exactly ${MARKER} on its own line directly above an on event or the concurrency block.`);
  for (const [job, entry] of jobsOf(lines)) {
    const inputs = children(lines, entry).get('with');
    if (inputs) {
      blocks.push({ label: `${job}.with`, job, entry: inputs });
    }
  }
  return blocks.map((block) => ({ ...block, kept: lines.slice(block.entry.first, block.entry.to) }));
}

function triggerBlocks(lines) {
  const blocks = [['concurrency', top(lines).get('concurrency')]];
  for (const [event, entry] of children(lines, top(lines).get('on'))) {
    blocks.push([`on.${event}`, entry]);
  }
  return new Map(blocks.filter(([, entry]) => entry).map(([label, entry]) => [label, { marked: entry.marked, text: textOf(lines, entry) }]));
}

function keepJobInputs(out, { job, kept }) {
  const jobEntry = () => require_(jobsOf(out).get(job), `Target job ${job} is not in the template.`);
  const own = children(out, jobEntry()).get('with');
  if (own) {
    replace(out, own, []);
  }
  const uses = require_(children(out, jobEntry()).get('uses'), `Template job ${job} has no uses line.`);
  out.splice(uses.to, 0, ...kept);
}

function keepEvent(out, target, { event, kept }) {
  const on = require_(top(out).get('on'), 'Template has no on block.');
  const own = children(out, on);
  if (own.has(event)) {
    replace(out, own.get(event), kept);
    return;
  }
  const events = [...children(target, top(target).get('on')).keys()];
  const anchor = events.slice(0, events.indexOf(event)).reverse().find((key) => own.has(key));
  out.splice(anchor ? own.get(anchor).to : on.from + 1, 0, ...kept);
}

function dropRetiredEvents(lines, templateLines) {
  const kept = children(templateLines, top(templateLines).get('on'));
  const retired = [...children(lines, top(lines).get('on'))].filter(([event]) => RETIRED_EVENTS.includes(event) && !kept.has(event));
  for (const [, entry] of retired.reverse()) {
    replace(lines, entry, []);
  }
  return lines;
}

function keepWithInputs(template, target) {
  const out = template.split(/\r?\n/);
  const targetLines = dropRetiredEvents(target.split(/\r?\n/), out);
  const blocks = carriedBlocks(targetLines);
  for (const block of blocks) {
    if (block.job) {
      keepJobInputs(out, block);
    } else if (block.event) {
      keepEvent(out, targetLines, block);
    } else {
      replace(out, require_(top(out).get('concurrency'), 'Template has no concurrency block.'), block.kept);
    }
  }
  const carried = new Map(carriedBlocks(out).map(({ label, kept }) => [label, kept.join('\n')]));
  const dropped = blocks.filter(({ label, kept }) => carried.get(label) !== kept.join('\n')).map(({ label }) => label);
  const merged = triggerBlocks(out);
  for (const [label, { marked }] of triggerBlocks(targetLines)) {
    if (!marked && !merged.has(label)) {
      dropped.push(label);
    }
  }
  require_(dropped.length === 0, `The merge would drop: ${dropped.join(', ')}.`);
  return out.join('\n');
}

function keepInputsFrom(template, source) {
  const out = template.split(/\r?\n/);
  for (const block of carriedBlocks(source.split(/\r?\n/)).filter(({ job }) => job)) {
    keepJobInputs(out, block);
  }
  return out.join('\n');
}

module.exports = { keepInputsFrom, keepWithInputs };
