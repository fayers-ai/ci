const STATUS_DESCRIPTION_LIMIT = 140;

/** The line range of each hunk header of a patch, on its old side or its new side, as [first, last], where an empty hunk is its start line. */
function hunkRanges(patch, side) {
  return [...(patch ?? '').matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)].map((match) => {
    const [start, count] = side === 'old' ? [match[1], match[2]] : [match[3], match[4]];
    return [Number(start), Number(start) + Math.max(Number(count ?? 1) - 1, 0)];
  });
}

/** The lines `old` has that `current` lost, as [filename, line] pairs, the files only `current` has, and the lines only `current` has in files of `old`, as { filename, range } with the old-side range of their hunk. */
function droppedLines(old, current) {
  const added = [...current.files].filter(([key]) => !old.files.has(key)).map(([, { filename }]) => filename);
  const dropped = [];
  const extra = [];
  for (const [key, { filename, lines }] of old.files) {
    let next = 0;
    const currentFile = current.files.get(key);
    for (const [index, line] of (currentFile?.lines ?? []).entries()) {
      const found = lines.indexOf(line, next);
      if (found < 0) {
        extra.push({ filename, range: currentFile.ranges[index] });
        continue;
      }
      dropped.push(...lines.slice(next, found).map((droppedLine) => [filename, droppedLine]));
      next = found + 1;
    }
    dropped.push(...lines.slice(next).map((droppedLine) => [filename, droppedLine]));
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
