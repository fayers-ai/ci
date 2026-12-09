const test = require('node:test');
const assert = require('node:assert');
const { fixText } = require('./repo-refs.js');

const OLD = { owner: 'acme', ci: 'tool-ci', repos: [{ repo: 'tool', package: 'tool' }, { repo: 'hooks-old', package: 'hooks' }] };
const NEW = { owner: 'neworg', ci: 'ci', repos: [{ repo: 'hooks', package: 'hooks' }, { repo: 'prompts', package: 'tool' }] };

test('fixText maps each old pair to its new pair as a whole token, longest name first', () => {
  const text = [
    'uses: acme/tool-ci/.github/actions/setup-just@main',
    'git+https://github.com/acme/tool.git#abc',
    'see acme/tool',
    'acme/hooks-old and acme/tool-extra stay apart',
  ].join('\n');
  assert.strictEqual(fixText(text, OLD, NEW), [
    'uses: neworg/ci/.github/actions/setup-just@main',
    'git+https://github.com/neworg/prompts.git#abc',
    'see neworg/prompts',
    'neworg/hooks and acme/tool-extra stay apart',
  ].join('\n'));
});

test('fixText gives the same result in either order of the registry repos and is idempotent', () => {
  const reversed = { ...OLD, repos: [...OLD.repos].reverse() };
  const text = 'acme/tool-ci acme/tool';
  assert.strictEqual(fixText(text, reversed, NEW), 'neworg/ci neworg/prompts');
  assert.strictEqual(fixText(fixText(text, OLD, NEW), OLD, NEW), 'neworg/ci neworg/prompts');
});

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { run } = require('./repo-refs.js');
const { tempDir } = require('./temp-dir.js');

function repo(files) {
  const dir = tempDir('repo-refs-');
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), content);
  }
  execFileSync('git', ['init', '-q', dir]);
  execFileSync('git', ['-C', dir, 'add', '.']);
  return dir;
}

function registries() {
  const dir = tempDir('repo-refs-registry-');
  fs.writeFileSync(path.join(dir, 'old.json'), JSON.stringify(OLD));
  fs.writeFileSync(path.join(dir, 'new.json'), JSON.stringify(NEW));
  return { old: path.join(dir, 'old.json'), new: path.join(dir, 'new.json') };
}

test('--fix rewrites every tracked file except CHANGELOG.md, uv.lock included', async () => {
  const dir = repo({
    'uv.lock': 'source = { git = "https://github.com/acme/hooks-old.git#abc" }\n',
    'CHANGELOG.md': 'acme/tool\n',
    'README.md': 'acme/tool\n',
  });
  fs.writeFileSync(path.join(dir, 'untracked.md'), 'acme/tool\n');
  const files = registries();
  await run(['--fix', '--from', files.old, '--to', files.new, dir]);
  const read = (name) => fs.readFileSync(path.join(dir, name), 'utf8');
  assert.strictEqual(read('uv.lock'), 'source = { git = "https://github.com/neworg/hooks.git#abc" }\n');
  assert.strictEqual(read('README.md'), 'neworg/prompts\n');
  assert.strictEqual(read('CHANGELOG.md'), 'acme/tool\n');
  assert.strictEqual(read('untracked.md'), 'acme/tool\n');
});

test('--check flags a ref to a known owner or a package name that is not a current pair', async () => {
  const dir = repo({
    'a.md': [
      'git+https://github.com/acme/tool.git',
      'gh pr view -R neworg/hooks-old',
      'gh api repos/neworg/prompts/pulls',
      '"extends": ["github>neworg/ci"]',
      'github.com/neworg/prompts-extra, github.com/acme/tool. Done',
      'uses: other/prompts/.github/actions/x@v1 and uses: owner/ci/.github/workflows/a.yml@main',
      'github.com/acme/elsewhere, github.com/x/hooks',
      'curl https://raw.githubusercontent.com/acme/tool/main/install.sh',
      'git@github.com:neworg/tool.git',
      '          repository: acme/tool',
      'gh pr list --repo neworg/ci-old',
      'fixed in acme/tool#12, see other/hooks#3',
    ].join('\n'),
    'CHANGELOG.md': 'github.com/acme/tool\n',
  });
  await assert.rejects(run(['--check', registries().new, dir], {}), {
    message: [
      'a.md:1: acme/tool', 'a.md:5: acme/tool', 'a.md:8: acme/tool', 'a.md:9: neworg/tool',
      'a.md:10: acme/tool', 'a.md:12: acme/tool',
    ].join('\n'),
  });
});

test('--check with --from also flags the old owner and old names', async () => {
  const dir = repo({ 'a.md': 'gh pr view -R acme/hooks\ngithub.com/x/tool-ci\ngithub.com/x/hooks-old\nneworg/hooks-old#1\n' });
  const files = registries();
  await assert.rejects(run(['--check', files.new, '--from', files.old, dir], {}), {
    message: ['a.md:1: acme/hooks', 'a.md:2: x/tool-ci', 'a.md:3: x/hooks-old', 'a.md:4: neworg/hooks-old'].join('\n'),
  });
});

test('--check and --fix skip tracked symlinks', async () => {
  const outside = tempDir('repo-refs-outside-');
  fs.writeFileSync(path.join(outside, 'x.md'), 'github.com/acme/tool\n');
  const dir = repo({});
  fs.symlinkSync(path.join(outside, 'x.md'), path.join(dir, 'link.md'));
  execFileSync('git', ['-C', dir, 'add', 'link.md']);
  const files = registries();
  await run(['--fix', '--from', files.old, '--to', files.new, dir]);
  await run(['--check', files.new, dir], {});
  assert.strictEqual(fs.readFileSync(path.join(outside, 'x.md'), 'utf8'), 'github.com/acme/tool\n');
});

test('--check flags a registry owner or ci name that differs from the workflow context', async () => {
  const dir = repo({ 'a.md': 'github.com/neworg/prompts\n' });
  await assert.rejects(run(['--check', registries().new, dir], { WORKFLOW_REPOSITORY: 'acme/tool-ci' }), {
    message: 'repos.json names neworg/ci, but this workflow runs as acme/tool-ci',
  });
  await run(['--check', registries().new, dir], { WORKFLOW_REPOSITORY: 'neworg/ci' });
});

test('--verify checks that each registry uses: ref resolves and each old pair redirects to its new name', async () => {
  const dir = repo({
    'w.yml': [
      'uses: neworg/ci/.github/workflows/a.yml@main',
      'uses: neworg/ci/.github/actions/missing@main',
      'uses: actions/checkout@v7',
    ].join('\n'),
  });
  const calls = [];
  const names = { 'repos/acme/tool-ci': 'neworg/ci', 'repos/acme/tool': 'neworg/prompts', 'repos/acme/hooks-old': 'acme/hooks-old' };
  const api = async (route) => {
    calls.push(route);
    if (route.includes('missing')) throw new Error('Not Found');
    return { full_name: names[route] };
  };
  const files = registries();
  await assert.rejects(run(['--verify', files.new, '--from', files.old, dir], {}, api), {
    message: [
      'w.yml:2: neworg/ci/.github/actions/missing@main does not resolve: Not Found',
      'acme/hooks-old resolves to acme/hooks-old, not neworg/hooks',
    ].join('\n'),
  });
  assert.ok(!calls.some((route) => route.includes('actions/checkout')));
});
