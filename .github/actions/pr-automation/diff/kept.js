const STATUS_DESCRIPTION_LIMIT = 140;

/** The line range of each hunk header of a patch, on its old side or its new side, as [first, last], where an empty hunk is its start line. */
function hunkRanges(patch, side) {
  return [...(patch ?? '').matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)].map((match) => {
    const [start, count] = side === 'old' ? [match[1], match[2]] : [match[3], match[4]];
    return [Number(start), Number(start) + Math.max(Number(count ?? 1) - 1, 0)];
  });
}

/** The lines of a file split into hunks, each a list of [index, line], where each `@@` line starts a hunk. */
function hunks(lines) {
  const groups = [];
  for (const [index, line] of lines.entries()) {
    if (line === '@@' || !groups.length) groups.push([]);
    groups.at(-1).push([index, line]);
  }
  return groups;
}

/** Whether a hunk of the current diff is a hunk of the old diff: it keeps one of that hunk's added or removed lines, or, with none, one of its lines. */
const sameHunk = (currentHunk, oldHunk) => {
  const changes = currentHunk.filter(([, line]) => /^[-+]/.test(line));
  return (changes.length ? changes : currentHunk.filter(([, line]) => line !== '@@')).some(([, line]) => oldHunk.some(([, oldLine]) => oldLine === line));
};

/** The lines `old` has that `current` lost, as [filename, line] pairs, the files only `current` has, and the lines only `current` has in files of `old`, as { filename, range } with the old-side range of their hunk and whether they repeat an added or removed line of `old`. */
function droppedLines(old, current) {
  const added = [...current.files].filter(([key]) => !old.files.has(key)).map(([, { filename }]) => filename);
  const dropped = [];
  const extra = [];
  for (const [key, { filename, lines }] of old.files) {
    const currentFile = current.files.get(key);
    const oldHunks = hunks(lines);
    const drop = (hunk) => dropped.push(...hunk.map(([, line]) => [filename, line]));
    const addExtra = (index, line) => extra.push({ filename, range: currentFile.ranges[index], repeat: /^[-+]/.test(line) && lines.includes(line) });
    let nextHunk = 0;
    for (const currentHunk of hunks(currentFile?.lines ?? [])) {
      const match = oldHunks.findIndex((oldHunk, index) => index >= nextHunk && sameHunk(currentHunk, oldHunk));
      if (match < 0) {
        for (const [index, line] of currentHunk) addExtra(index, line);
        continue;
      }
      oldHunks.slice(nextHunk, match).forEach(drop);
      const oldLines = oldHunks[match].map(([, line]) => line);
      let next = 0;
      for (const [index, line] of currentHunk) {
        const found = oldLines.indexOf(line, next);
        if (found < 0) {
          addExtra(index, line);
          continue;
        }
        dropped.push(...oldLines.slice(next, found).map((droppedLine) => [filename, droppedLine]));
        next = found + 1;
      }
      dropped.push(...oldLines.slice(next).map((droppedLine) => [filename, droppedLine]));
      nextHunk = match + 1;
    }
    oldHunks.slice(nextHunk).forEach(drop);
  }
  return { dropped, added, extra };
}

/** The old-side range of the hunk each line of `changedLines(file, true)` is in. */
function lineRanges({ patch }) {
  const ranges = hunkRanges(patch, 'old');
  let hunk = -1;
  return (patch?.split('\n').filter((line) => /^([-+ \\]|@@)/.test(line)) ?? [undefined]).map((line) => (line?.startsWith('@@') ? ranges[++hunk] : ranges[hunk]));
}

/** The status description of a tier result, ending with the files a push changed when the result is pending. */
const withChanged = ({ state, description }, changed) => (state === 'pending' && changed.size ? `${description}. Changed since: ${[...changed].join(', ')}`.slice(0, STATUS_DESCRIPTION_LIMIT) : description);

module.exports = { hunkRanges, lineRanges, droppedLines, withChanged };
