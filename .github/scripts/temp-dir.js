const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dirs = [];

/** Make a temp dir under the OS temp dir. It is removed when the process exits. */
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function cleanup() {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
}

process.on('exit', cleanup);

module.exports = { tempDir };
