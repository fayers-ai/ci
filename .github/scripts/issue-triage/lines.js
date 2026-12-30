// Checks the issue lines of a grouped model summary. Each issue needs one list line "- #<number> ...".
// Issues the model left out are listed under "Ungrouped" with a warning. Repeated lines are dropped with a warning. Invented lines, and output with no issue line that is not a lone "Duplicates" heading, throw.
const LINE = /^\s*[-*] ((?:[\w.-]+\/[\w.-]+)?#\d+)/gm;
const DUPLICATES_ONLY = /^\s*#{1,6}\s*\**Duplicates\**\s*$/i;

// Keeps the first list line of each issue and drops later ones, with a warning.
function dropRepeats(output) {
  const seen = new Set();
  const dropped = [];
  const kept = output.split('\n').filter((line) => {
    const m = new RegExp(LINE.source).exec(line);
    if (!m) return true;
    if (!seen.has(m[1])) return seen.add(m[1]);
    dropped.push(m[1]);
    return false;
  });
  if (dropped.length) console.warn(`::warning::Dropped repeated issue lines: ${dropped.join(', ')}`);
  return kept.join('\n');
}

function checkLines(output, issues, label) {
  const refs = issues.map((i) => i.ref);
  const listed = [...output.matchAll(LINE)].map((m) => m[1]);
  const bad = listed.filter((n) => !refs.includes(n));
  const missing = refs.filter((n) => !listed.includes(n));
  if (!output || bad.length || (!listed.length && !DUPLICATES_ONLY.test(output))) {
    throw new Error(`${label} has wrong issue lines: ${bad.join(', ') || 'all'}`);
  }
  output = dropRepeats(output);
  if (!missing.length) return output;
  console.warn(`::warning::${label} left out ${missing.length} issue lines, listed as ungrouped: ${missing.join(', ')}`);
  const titles = new Map(issues.map((i) => [i.ref, i.title]));
  return `${output}\n\n## Ungrouped\n${missing.map((n) => `- ${n} ${titles.get(n) || ''}`.trimEnd()).join('\n')}`;
}

module.exports = { checkLines };
