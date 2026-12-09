const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { tempDir } = require('./temp-dir.js');

const script = path.join(__dirname, 'upgrade-smoke-hooks.sh');

function run(commands, args = [], env = {}) {
  const home = fs.realpathSync(tempDir('upgrade-smoke-hooks-'));
  fs.mkdirSync(path.join(home, '.claude'));
  const hooks = { PreToolUse: [{ hooks: commands.map((command) => ({ type: 'command', command })) }] };
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ hooks }));
  const result = spawnSync('sh', [script, ...args], { cwd: home, env: { ...process.env, GITHUB_ACTIONS: '', HOME: home, ...env }, encoding: 'utf8' });
  return { ...result, home };
}

test('runs each matching hook command on a PreToolUse Read payload', () => {
  const { status, stdout, home } = run(['cat > "$HOME/hit"', 'touch "$HOME/other"'], ['hit']);
  assert.strictEqual(status, 0);
  assert.match(stdout, /upgrade-smoke: ok: cat > "\$HOME\/hit"/);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(home, 'hit'), 'utf8')), {
    session_id: 'upgrade-smoke',
    transcript_path: '',
    cwd: home,
    hook_event_name: 'PreToolUse',
    tool_name: 'Read',
    tool_input: { file_path: path.join(home, 'README.md') },
  });
  assert.ok(!fs.existsSync(path.join(home, 'other')));
});

test('fails on a hook command that exits non-zero, with its output', () => {
  const { status, stderr } = run(['echo broken; exit 3']);
  assert.notStrictEqual(status, 0);
  assert.match(stderr, /broken\nupgrade-smoke: the hook command 'echo broken; exit 3' failed on a PreToolUse payload\./);
});

test('fails on a hook command whose program is missing', () => {
  const { status, stderr } = run(['FOO=1 no-such-hook-program --flag']);
  assert.notStrictEqual(status, 0);
  assert.match(stderr, /runs no-such-hook-program, which is not on PATH\./);
});

test('fails when no hook command matches', () => {
  const { status, stderr } = run(['true'], ['cline-hook']);
  assert.notStrictEqual(status, 0);
  assert.match(stderr, /has no hook commands that match 'cline-hook'\./);
});

test('keeps backslashes in a hook command', () => {
  const { status, stdout } = run(['true # a\\nb']);
  assert.strictEqual(status, 0);
  assert.ok(stdout.includes('upgrade-smoke: ok: true # a\\nb\n'));
});

test('runs a hook command whose program is quoted', () => {
  const { status, stdout } = run(["'/bin/sh' -c true"]);
  assert.strictEqual(status, 0);
  assert.match(stdout, /upgrade-smoke: ok: '\/bin\/sh' -c true/);
});

test('fails on a hook command whose program path is missing', () => {
  const { status, stderr } = run(['/no/such/hook --flag']);
  assert.notStrictEqual(status, 0);
  assert.match(stderr, /runs \/no\/such\/hook, which is missing or not executable\./);
});

test('annotates a failure as a GitHub Actions error', () => {
  const { status, stderr } = run(['exit 1'], [], { GITHUB_ACTIONS: 'true' });
  assert.notStrictEqual(status, 0);
  assert.match(stderr, /^::error::upgrade-smoke: the hook command 'exit 1' failed/m);
});

test('runs a hook command whose program starts with a tilde', () => {
  const command = `~/${path.relative(path.join(fs.realpathSync(os.tmpdir()), 'home'), '/bin/sh')} -c true`;
  const { status, stdout } = run([command]);
  assert.strictEqual(status, 0);
  assert.ok(stdout.includes(`upgrade-smoke: ok: ${command}\n`));
});
