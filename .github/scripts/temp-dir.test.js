const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { tempDir } = require('./temp-dir.js');

test('tempDir makes a dir that is removed when the process exits', () => {
  const root = tempDir('temp-dir-test-');
  const script = `const dir = require(${JSON.stringify(path.join(__dirname, 'temp-dir.js'))}).tempDir('leak-'); require('node:fs').writeFileSync(require('node:path').join(dir, 'f'), 'x'); console.log(dir);`;
  const { stdout, status } = spawnSync(process.execPath, ['-e', script], { env: { ...process.env, TMPDIR: root }, encoding: 'utf8' });
  assert.strictEqual(status, 0);
  assert.ok(path.basename(stdout.trim()).startsWith('leak-'));
  assert.deepStrictEqual(fs.readdirSync(root), []);
});

test('no test file makes a temp dir except through tempDir', () => {
  const github = path.join(__dirname, '..');
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.name.endsWith('.test.js')) files.push(file);
    }
  };
  walk(github);
  const offenders = files.filter((file) => file !== __filename && /mkdtemp/.test(fs.readFileSync(file, 'utf8'))).map((file) => path.relative(github, file));
  assert.deepStrictEqual(offenders, []);
});
