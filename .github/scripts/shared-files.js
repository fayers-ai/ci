const fs = require('node:fs');
const path = require('node:path');
const { keepWithInputs } = require('./keep-with-inputs.js');
const { copilotSetupSteps, ignoreDeps } = require('./copilot-setup-steps.js');

const ROOT = path.join(__dirname, '..', '..');
const readFrom = (root, file) => fs.readFileSync(path.join(root, file), 'utf8');
const readOwn = (file) => readFrom(ROOT, file);

function renderFiles(repo, sharedRoot = process.env.SHARED_ROOT ?? ROOT) {
  const registry = JSON.parse(readOwn('.github/repos.json'));
  const { owner, ci, repos } = registry;
  const { id, package: pkg, 'paths-dir': pathsDir } = repos.find((entry) => entry.repo === repo) ?? {};
  const values = { id, repo, owner, ci, package: pkg, 'paths-dir': pathsDir, 'paths-package': pathsDir?.replace(/^src\//, '').replaceAll('/', '.') };
  const placeholders = (text) => [...text.matchAll(/\{([\w-]+)\}/g)].map(([, key]) => key);
  const fill = (text) => text.replace(/\{([\w-]+)\}/g, (_, key) => values[key]);
  return JSON.parse(readOwn('.github/shared-files.json'))
    .filter(({ to = '', replace = {}, 'to-ci': toCi = false }) => (repo !== ci || toCi) && [to, ...Object.values(replace)].flatMap(placeholders).every((key) => values[key] !== undefined))
    .map(({ from, to = from, replace = {}, 'keep-caller-inputs': keepCallerInputs = false, source = 'ci' }) => ({
      to: fill(to),
      from,
      source,
      content: Object.entries(replace).reduce((text, [old, value]) => text.replaceAll(old, fill(value)), readFrom(source === 'shared' ? sharedRoot : ROOT, from)),
      keepCallerInputs,
    }))
    .concat(repo === ci ? [] : [{ to: '.github/workflows/copilot-setup-steps.yml', content: copilotSetupSteps(readOwn('templates/copilot-setup-steps.yml'), registry, repo), keepCallerInputs: false, from: 'templates/copilot-setup-steps.yml', source: 'ci' }]);
}

function sync(target, repo) {
  for (const { to, content, keepCallerInputs } of renderFiles(repo)) {
    const file = path.join(target, to);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, keepCallerInputs && fs.existsSync(file) ? keepWithInputs(content, fs.readFileSync(file, 'utf8')) : content);
  }
  if (repo === JSON.parse(readOwn('.github/repos.json')).ci) {
    return;
  }
  const gitignore = path.join(target, '.gitignore');
  fs.writeFileSync(gitignore, ignoreDeps(fs.existsSync(gitignore) ? fs.readFileSync(gitignore, 'utf8') : ''));
}

if (require.main === module) {
  const [target, repo] = process.argv.slice(2);
  sync(target, repo);
}

module.exports = { renderFiles, sync };
