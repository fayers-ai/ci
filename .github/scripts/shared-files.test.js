const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { renderFiles, sync } = require('./shared-files.js');
const { tempDir } = require('./temp-dir.js');

const ROOT = path.join(__dirname, '..', '..');
process.env.SHARED_ROOT ??= require('./fixture/shared-root.js').sharedRootFixture();

test('sync writes every shared file to its place in the caller repo', () => {
  const target = tempDir('shared-files-');
  const workflow = path.join(target, '.github', 'workflows', 'project-automation.yml');
  fs.mkdirSync(path.dirname(workflow), { recursive: true });
  fs.writeFileSync(workflow, 'jobs:\n  automate:\n    with:\n      own-input: kept\n');

  const { owner, ci, repos } = JSON.parse(fs.readFileSync(path.join(ROOT, '.github', 'repos.json'), 'utf8'));
  sync(target, repos.find(({ package: pkg }) => pkg === 'cline-hooks').repo);

  const read = (file) => fs.readFileSync(path.join(target, file), 'utf8');
  assert.strictEqual(read('.github/pr-body.json'), fs.readFileSync(path.join(ROOT, '.github', 'pr-body.json'), 'utf8'));
  assert.ok(fs.existsSync(path.join(target, 'src/cline_hooks/state/tool_paths.py')));
  assert.match(read('tests/test_shared_tool_paths.py'), /^from cline_hooks\.state import tool_paths$/m);
  assert.ok(!fs.existsSync(path.join(target, 'src/cline_hooks/state/path_migration.py')));
  assert.ok(!fs.existsSync(path.join(target, 'tests/test_path_migration.py')));
  assert.match(read('release-please-config.json'), /'cline-hooks'/);
  assert.ok(read('.github/workflows/project-automation.yml').includes(`uses: ${owner}/${ci}/.github/workflows/pr-automation.yml@main`));
  assert.match(read('.github/workflows/project-automation.yml'), /own-input: kept/);
  assert.ok(read('.github/workflows/ci-requested.yml').includes(`uses: ${owner}/${ci}/.github/workflows/pr-automation.yml@main\n    with:\n      own-input: kept\n`));
  assert.strictEqual(read('src/cline_hooks/state/repos.json'), fs.readFileSync(path.join(ROOT, '.github', 'repos.json'), 'utf8'));
});

test('sync writes the caller stubs that call the ci workflows of the same name', (t) => {
  const target = tempDir('shared-files-');
  t.after(() => fs.rmSync(target, { recursive: true }));
  const { owner, ci } = JSON.parse(fs.readFileSync(path.join(ROOT, '.github', 'repos.json'), 'utf8'));
  sync(target, 'memory');
  for (const name of ['hide-outdated-copilot-reviews', 'size-comment']) {
    const stub = fs.readFileSync(path.join(target, '.github', 'workflows', `${name}.yml`), 'utf8');
    assert.ok(stub.includes(`    uses: ${owner}/${ci}/.github/workflows/${name}.yml@main\n`), name);
  }
});

test("the synced names module gives each tool's repo, package and command, and the caller's own", (t) => {
  const target = tempDir('shared-files-');
  t.after(() => fs.rmSync(target, { recursive: true }));
  sync(target, 'hooks');
  const registryFile = path.join(target, 'src/cline_hooks/state/repos.json');
  const registry = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
  registry.repos.forEach((tool) => { tool.repo = `${tool.id}-x`; });
  fs.writeFileSync(registryFile, JSON.stringify(registry));

  const names = JSON.parse(execFileSync('python3', ['-c', [
    'import json, sys',
    'sys.path.insert(0, "src")',
    'from cline_hooks.state import names',
    'print(json.dumps({key: getattr(names, key)._asdict() for key in ("PROMPTS", "HOOKS", "MEMORY", "OWN")}))',
  ].join('\n')], { cwd: target, encoding: 'utf8' }));

  assert.deepStrictEqual(names, {
    PROMPTS: { repo: 'prompts-x', package: 'llm-prompts', command: 'llm-prompts' },
    HOOKS: { repo: 'hooks-x', package: 'cline-hooks', command: 'fai-hooks' },
    MEMORY: { repo: 'memory-x', package: 'mcp-memory', command: 'mcp-memory' },
    OWN: { repo: 'hooks-x', package: 'cline-hooks', command: 'fai-hooks' },
  });
});

test('the shared files include the Copilot setup steps, and sync ignores their checkouts', (t) => {
  const target = tempDir('shared-files-');
  t.after(() => fs.rmSync(target, { recursive: true }));
  const copilot = renderFiles('memory').find(({ to }) => to === '.github/workflows/copilot-setup-steps.yml');
  assert.ok(copilot?.content.includes('          repository: ${{ github.repository_owner }}/hooks\n'));
  assert.ok(!copilot.content.includes('/memory\n'));
  sync(target, 'memory');
  assert.strictEqual(fs.readFileSync(path.join(target, '.github', 'workflows', 'copilot-setup-steps.yml'), 'utf8'), copilot.content);
  assert.match(fs.readFileSync(path.join(target, '.gitignore'), 'utf8'), /^\.deps\/$/m);
});

test('every shared file entry has a source of ci or shared, and the registry names the shared repo', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, '.github', 'shared-files.json'), 'utf8'));
  const registry = JSON.parse(fs.readFileSync(path.join(ROOT, '.github', 'repos.json'), 'utf8'));
  assert.strictEqual(registry.shared, '.github');
  for (const { from, source } of manifest) assert.ok(['ci', 'shared'].includes(source), from);
  assert.deepStrictEqual(manifest.filter(({ source }) => source === 'shared').map(({ from }) => from), [
    '.github/instructions/review.instructions.md',
    '.github/instructions/prompts.instructions.md',
    '.github/instructions/python.instructions.md',
    '.github/instructions/typescript.instructions.md',
    '.github/PULL_REQUEST_TEMPLATE.md',
    '.github/AGENTS.shared.md',
    'templates/LICENSE',
    'templates/release-please-config.json',
    'templates/renovate.json',
    'templates/paths/tool_paths.py',
    'templates/paths/tests/test_shared_tool_paths.py',
    'templates/paths/names.py',
  ]);
});

test('renderFiles reads shared files from the shared root and ci files from this repo', (t) => {
  const shared = tempDir('shared-root-');
  t.after(() => fs.rmSync(shared, { recursive: true }));
  for (const { from, source } of JSON.parse(fs.readFileSync(path.join(ROOT, '.github', 'shared-files.json'), 'utf8'))) {
    if (source !== 'shared') continue;
    fs.mkdirSync(path.dirname(path.join(shared, from)), { recursive: true });
    fs.writeFileSync(path.join(shared, from), `from the shared root: ${from}`);
  }
  const files = new Map(renderFiles('hooks', shared).map(({ to, content }) => [to, content]));
  assert.strictEqual(files.get('.github/PULL_REQUEST_TEMPLATE.md'), 'from the shared root: .github/PULL_REQUEST_TEMPLATE.md');
  assert.strictEqual(files.get('LICENSE'), 'from the shared root: templates/LICENSE');
  assert.strictEqual(files.get('.github/pr-body.json'), fs.readFileSync(path.join(ROOT, '.github', 'pr-body.json'), 'utf8'));
});

const CI_SOURCE_DIRS = ['.github/workflows/', '.github/actions/', '.github/scripts/', 'templates/workflows/'];
const CI_DATA_FILES = ['.node-version', '.github/repos.json', '.github/review.json', '.github/pr-body.json'];
const sharedFileEntries = () => JSON.parse(fs.readFileSync(path.join(ROOT, '.github', 'shared-files.json'), 'utf8'));

test('a ci source entry is CI code or CI data', () => {
  const misplaced = sharedFileEntries()
    .filter(({ source }) => source === 'ci')
    .map(({ from }) => from)
    .filter(
      (from) =>
        !CI_SOURCE_DIRS.some((dir) => from.startsWith(dir)) &&
        from !== 'templates/copilot-setup-steps.yml' &&
        !CI_DATA_FILES.includes(from),
    );
  assert.deepStrictEqual(misplaced, []);
});

test('ci holds a copy of a file shared from the .github repo only when it syncs one to itself', () => {
  const copies = sharedFileEntries()
    .filter(({ source, 'to-ci': toCi }) => source === 'shared' && !toCi)
    .map(({ from }) => from)
    .filter((from) => fs.existsSync(path.join(ROOT, from)));
  assert.deepStrictEqual(copies, []);
});

test('ci gets only the entries marked to-ci, and no copilot setup steps', () => {
  const { ci } = JSON.parse(fs.readFileSync(path.join(ROOT, '.github/repos.json'), 'utf8'));
  const expected = sharedFileEntries().filter((entry) => entry['to-ci']).map(({ from, to = from }) => to);
  assert.ok(expected.length > 0);
  assert.deepStrictEqual(renderFiles(ci).map(({ to }) => to), expected);
});

test('sync writes the release dispatch caller only to repos that have no release of their own', () => {
  const { owner, ci } = JSON.parse(fs.readFileSync(path.join(ROOT, '.github', 'repos.json'), 'utf8'));
  const has = (repo) => renderFiles(repo).find(({ to }) => to === '.github/workflows/release-dispatch.yml');
  for (const repo of ['hooks', 'memory']) {
    const { content } = has(repo);
    assert.match(content, /\n {2}push:\n {4}branches: \[main\]\n/);
    assert.ok(content.includes(`    uses: ${owner}/${ci}/.github/workflows/release-dispatch.yml@main\n`), repo);
  }
  for (const repo of ['prompts', 'core', ci]) {
    assert.strictEqual(has(repo), undefined, repo);
  }
});
