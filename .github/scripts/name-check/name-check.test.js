const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { tempDir } = require('../temp-dir.js');

const SCRIPT = path.join(__dirname, 'name_check.py');
const NAMES = {
  names: ['claude-code', 'pi'],
  enums: { Frontend: ['CLAUDE_CODE', 'PI'] },
};

/** Write files into a fresh root, run the check and return the result. */
function run(files, { allowlist, args = [] } = {}) {
  const root = tempDir('name-check-');
  const all = { ...files };
  if (allowlist) all['allowlist.json'] = JSON.stringify(allowlist);
  all['names.json'] = JSON.stringify(NAMES);
  for (const [file, text] of Object.entries(all)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  const result = spawnSync(
    'python3',
    [SCRIPT, '--root', root, '--names', path.join(root, 'names.json'), '--allowlist', path.join(root, 'allowlist.json'), ...args],
    { encoding: 'utf8' },
  );
  return { code: result.status, out: result.stdout + result.stderr, root };
}

test('a clean tree passes', () => {
  const r = run({ 'a.py': 'x = "other"\n' });
  assert.equal(r.code, 0, r.out);
});

test('a hardcoded definition name in Python fails', () => {
  const r = run({ 'a.py': 'x = "claude-code"\n' });
  assert.equal(r.code, 1);
  assert.match(r.out, /a\.py: 1 hardcoded name\(s\), allowed 0/);
});

test('docstrings do not count', () => {
  const r = run({ 'a.py': '"""pi"""\ndef f():\n    "claude-code"\n' });
  assert.equal(r.code, 0, r.out);
});

test('a count equal to the allowlist passes', () => {
  const r = run({ 'a.py': 'x = "pi"\n' }, { allowlist: { 'a.py': 1 } });
  assert.equal(r.code, 0, r.out);
});

test('a count above the allowlist fails', () => {
  const r = run({ 'a.py': 'x = "pi"\ny = "pi"\n' }, { allowlist: { 'a.py': 1 } });
  assert.equal(r.code, 1);
  assert.match(r.out, /a\.py: 2 hardcoded name\(s\), allowed 1/);
});

test('a count below the allowlist fails until lowered', () => {
  const r = run({ 'a.py': 'x = 1\n' }, { allowlist: { 'a.py': 2 } });
  assert.equal(r.code, 1);
  assert.match(r.out, /a\.py: 0 hardcoded name\(s\), allowed 2.*Lower/);
});

test('--update writes the counts and then the check passes', () => {
  const r = run({ 'a.py': 'x = "pi"\n', 't.j2': '{% if AGENT == "pi" %}x{% endif %}' }, { args: ['--update', '--force-raise'] });
  assert.equal(r.code, 0, r.out);
  const written = JSON.parse(fs.readFileSync(path.join(r.root, 'allowlist.json'), 'utf8'));
  assert.deepEqual(written, { 'a.py': 1, 't.j2': 1 });
});

test('an AGENT name comparison in any template branch fails', () => {
  for (const src of [
    '{% if AGENT == "pi" %}a{% endif %}',
    "{% if 'pi' != AGENT %}a{% endif %}",
    '{% if x %}a{% else %}{{ "y" if AGENT == "other" else "z" }}{% endif %}',
    '{% if AGENT in ["pi", "x"] %}a{% endif %}',
  ]) {
    const r = run({ 't.md.j2': src });
    assert.equal(r.code, 1, src);
    assert.match(r.out, /t\.md\.j2: 1 hardcoded name\(s\)/);
  }
});

test('an unknown enum member fails even with an allowlist', () => {
  const r = run({ 't.j2': '{{ Frontend.PI }} {{ Frontend.NOPE }}' }, { allowlist: { 't.j2': 5 } });
  assert.equal(r.code, 1);
  assert.match(r.out, /t\.j2: unknown member Frontend\.NOPE/);
});

test('discovery reads entry points from the installed packages', () => {
  const root = tempDir('name-check-ep-');
  const dist = path.join(root, 'site', 'fakecore-1.0.dist-info');
  fs.mkdirSync(dist, { recursive: true });
  fs.writeFileSync(path.join(dist, 'METADATA'), 'Metadata-Version: 2.1\nName: fakecore\nVersion: 1.0\n');
  fs.writeFileSync(path.join(dist, 'entry_points.txt'), '[test.group]\nclaude = fakecore:Claude\nacme = fakecore:Acme\n');
  fs.writeFileSync(path.join(root, 'site', 'fakecore.py'), 'class Claude:\n    name = "claude-code"\nclass Acme:\n    name = "acme-tool"\n');
  fs.writeFileSync(path.join(root, 'a.py'), 'x = "acme-tool"\n');
  const result = spawnSync('python3', [SCRIPT, '--root', root, '--group', 'test.group', '--allowlist', path.join(root, 'none.json')], {
    encoding: 'utf8',
    env: { ...process.env, PYTHONPATH: path.join(root, 'site') },
  });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout + result.stderr, /a\.py: 1 hardcoded name/);
});

test('discovery fails when no names are found', () => {
  const root = tempDir('name-check-none-');
  const result = spawnSync('python3', [SCRIPT, '--root', root, '--group', 'no.such.group'], { encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /no definition names/);
});

test('an .md template is checked by default', () => {
  const r = run({ 'p/agent.md': '{% if AGENT == "pi" %}a{% endif %}' });
  assert.equal(r.code, 1);
  assert.match(r.out, /p\/agent\.md: 1 hardcoded name\(s\)/);
});

test('--suffixes replaces the template suffixes', () => {
  const r = run({ 'p/agent.md': '{% if AGENT == "pi" %}a{% endif %}' }, { args: ['--suffixes', '.j2'] });
  assert.equal(r.code, 0, r.out);
});

test('--update refuses to raise a count', () => {
  const r = run({ 'a.py': 'x = "pi"\ny = "pi"\n' }, { allowlist: { 'a.py': 1 }, args: ['--update'] });
  assert.equal(r.code, 1);
  assert.match(r.out, /a\.py: .*raise/);
  const kept = JSON.parse(fs.readFileSync(path.join(r.root, 'allowlist.json'), 'utf8'));
  assert.deepEqual(kept, { 'a.py': 1 });
});

test('--update lowers a count', () => {
  const r = run({ 'a.py': 'x = "pi"\n' }, { allowlist: { 'a.py': 3 }, args: ['--update'] });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(r.root, 'allowlist.json'), 'utf8')), { 'a.py': 1 });
});

test('--base-allowlist fails when a count is raised or added', () => {
  const base = { 'a.py': 1 };
  for (const allowlist of [{ 'a.py': 2 }, { 'a.py': 1, 'b.py': 1 }]) {
    const root = tempDir('name-check-base-');
    fs.writeFileSync(path.join(root, 'base.json'), JSON.stringify(base));
    const r = run({ 'a.py': 'x = "pi"\ny = "pi"\n', 'b.py': 'z = "pi"\n' }, { allowlist, args: ['--base-allowlist', path.join(root, 'base.json')] });
    assert.equal(r.code, 1);
    assert.match(r.out, /allowlist raises .*above the base/);
  }
});

test('--base-allowlist skips the raise check when the base file is missing', () => {
  const root = tempDir('name-check-base-');
  const r = run({ 'a.py': 'x = "pi"\n' }, { allowlist: { 'a.py': 1 }, args: ['--base-allowlist', path.join(root, 'none.json')] });
  assert.equal(r.code, 0, r.out);
});

test('--base-allowlist passes when counts stay or fall', () => {
  const root = tempDir('name-check-base-');
  fs.writeFileSync(path.join(root, 'base.json'), JSON.stringify({ 'a.py': 2, 'b.py': 1 }));
  const r = run({ 'a.py': 'x = "pi"\n' }, { allowlist: { 'a.py': 1 }, args: ['--base-allowlist', path.join(root, 'base.json')] });
  assert.equal(r.code, 0, r.out);
});

/** Commit a file as base, then move it and run the check against that base. */
function runMoved(baseText, headText, headCount = 1) {
  const root = tempDir('name-check-move-');
  const git = (...a) => spawnSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(root, 'a.py'), baseText);
  git('add', '.');
  git('commit', '-q', '-m', 'base');
  fs.mkdirSync(path.join(root, 'sub'));
  git('mv', 'a.py', 'sub/a.py');
  fs.writeFileSync(path.join(root, 'sub/a.py'), headText);
  fs.writeFileSync(path.join(root, 'names.json'), JSON.stringify(NAMES));
  fs.writeFileSync(path.join(root, 'allowlist.json'), JSON.stringify({ 'sub/a.py': headCount }));
  fs.writeFileSync(path.join(root, 'base.json'), JSON.stringify({ 'a.py': 1 }));
  git('add', '.');
  git('commit', '-q', '-m', 'move');
  const r = spawnSync(
    'python3',
    [SCRIPT, '--root', root, '--names', path.join(root, 'names.json'), '--allowlist', path.join(root, 'allowlist.json'),
      '--base-allowlist', path.join(root, 'base.json'), '--base-ref', 'HEAD~1'],
    { encoding: 'utf8' },
  );
  return { code: r.status, out: r.stdout + r.stderr };
}

const BODY = 'x = "pi"\n' + 'a = 1\n'.repeat(10);

test('--base-ref lets a moved file keep its base count', () => {
  const r = runMoved(BODY, BODY);
  assert.equal(r.code, 0, r.out);
});

test('--base-ref still fails a new hit in a moved file', () => {
  const r = runMoved(BODY, BODY + 'y = "pi"\n', 2);
  assert.equal(r.code, 1);
  assert.match(r.out, /sub\/a\.py: allowlist raises the count to 2, above the base 1/);
});

test('comments, filters and tuple comparisons in templates', () => {
  const cases = [
    ['{# {% if AGENT == "pi" %} #}x', 0],
    ['{% if AGENT|lower == "pi" %}a{% endif %}', 1],
    ['{% if AGENT | lower == "pi" %}a{% endif %}', 1],
    ['{% if AGENT in ("pi", "x") %}a{% endif %}', 1],
    ['{% if AGENT not in ["pi"] %}a{% endif %}', 1],
  ];
  for (const [src, n] of cases) {
    const r = run({ 't.j2': src });
    assert.equal(r.code, n ? 1 : 0, src + r.out);
    if (n) assert.match(r.out, /t\.j2: 1 hardcoded name/);
  }
});

test('a misspelled enum name is flagged', () => {
  const r = run({ 't.j2': '{{ Frontnd.PI }}' }, { allowlist: { 't.j2': 5 } });
  assert.equal(r.code, 1);
  assert.match(r.out, /t\.j2: unknown enum Frontnd\.PI/);
});

test('an undecodable template fails', () => {
  const root = tempDir('name-check-bin-');
  fs.writeFileSync(path.join(root, 'bad.j2'), Buffer.from([0xff, 0xfe, 0xfd]));
  fs.writeFileSync(path.join(root, 'names.json'), JSON.stringify(NAMES));
  const r = spawnSync('python3', [SCRIPT, '--root', root, '--names', path.join(root, 'names.json'), '--allowlist', path.join(root, 'a.json')], { encoding: 'utf8' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, /bad\.j2: cannot decode/);
});

test('discovery reads enums and reports load failures', () => {
  const root = tempDir('name-check-core-');
  const dist = path.join(root, 'site', 'fakecore-1.0.dist-info');
  fs.mkdirSync(dist, { recursive: true });
  fs.writeFileSync(path.join(dist, 'METADATA'), 'Metadata-Version: 2.1\nName: fakecore\nVersion: 1.0\n');
  fs.writeFileSync(path.join(dist, 'entry_points.txt'), '[test.group]\nok = fakecore:Ok\nbroken = fakecore:Missing\n');
  fs.writeFileSync(path.join(root, 'site', 'fakecore.py'), 'import enum\nclass Ok:\n    name = "ok-name"\nclass Capability(enum.Enum):\n    HOOKS = "hooks"\n');
  fs.writeFileSync(path.join(root, 't.j2'), '{{ Capability.HOOKS }} {{ Capability.NOPE }}');
  const r = spawnSync('python3', [SCRIPT, '--root', root, '--group', 'test.group', '--enum-module', 'fakecore', '--allowlist', path.join(root, 'none.json')], {
    encoding: 'utf8',
    env: { ...process.env, PYTHONPATH: path.join(root, 'site') },
  });
  const out = r.stdout + r.stderr;
  assert.equal(r.status, 1, out);
  assert.match(out, /cannot load entry point broken/);
  assert.match(out, /unknown member Capability\.NOPE/);
  assert.doesNotMatch(out, /Capability\.HOOKS/);
});

test('discovery uses fai_core.discovery when it is importable', () => {
  const root = tempDir('name-check-fai-');
  const pkg = path.join(root, 'site', 'fai_core');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, '__init__.py'), '');
  fs.writeFileSync(
    path.join(pkg, 'discovery.py'),
    'class Core:\n    name = "core-tool"\n\ndef discover(*, entry_points=None):\n    return (Core,)\n',
  );
  fs.writeFileSync(path.join(root, 'a.py'), 'x = "core-tool"\n');
  const r = spawnSync('python3', [SCRIPT, '--root', root, '--group', 'no.such.group', '--enum-module', '', '--allowlist', path.join(root, 'none.json')], {
    encoding: 'utf8',
    env: { ...process.env, PYTHONPATH: path.join(root, 'site') },
  });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /a\.py: 1 hardcoded name/);
});

test('discovery skips the fai tool kind of fai_core', () => {
  const root = tempDir('name-check-kinds-');
  const pkg = path.join(root, 'site', 'fai_core');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, '__init__.py'), '');
  fs.writeFileSync(path.join(pkg, 'kinds.py'), 'class FaiTool:\n    pass\n');
  fs.writeFileSync(
    path.join(pkg, 'discovery.py'),
    'from fai_core.kinds import FaiTool\n\nclass Core:\n    name = "core-tool"\n\nclass Fork(FaiTool):\n    name = "fork"\n\ndef discover(*, entry_points=None):\n    return (Core, Fork)\n',
  );
  fs.writeFileSync(path.join(root, 'a.py'), 'x = "core-tool"\ny = "fork"\n');
  const r = spawnSync('python3', [SCRIPT, '--root', root, '--group', 'no.such.group', '--enum-module', '', '--allowlist', path.join(root, 'none.json')], {
    encoding: 'utf8',
    env: { ...process.env, PYTHONPATH: path.join(root, 'site') },
  });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /a\.py: 1 hardcoded name/);
});

test('discovery reports an entry point whose name is not a string', () => {
  const root = tempDir('name-check-bad-');
  const dist = path.join(root, 'site', 'fakecore-1.0.dist-info');
  fs.mkdirSync(dist, { recursive: true });
  fs.writeFileSync(path.join(dist, 'METADATA'), 'Metadata-Version: 2.1\nName: fakecore\nVersion: 1.0\n');
  fs.writeFileSync(path.join(dist, 'entry_points.txt'), '[test.group]\nok = fakecore:Ok\nbad = fakecore:Bad\n');
  fs.writeFileSync(path.join(root, 'site', 'fakecore.py'), 'class Ok:\n    name = "ok-name"\nclass Bad:\n    name = 5\n');
  const r = spawnSync('python3', [SCRIPT, '--root', root, '--group', 'test.group', '--enum-module', '', '--allowlist', path.join(root, 'none.json')], {
    encoding: 'utf8',
    env: { ...process.env, PYTHONPATH: path.join(root, 'site') },
  });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, /entry point bad: name is not a string/);
});
