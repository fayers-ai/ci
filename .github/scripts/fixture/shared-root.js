const fs = require('node:fs');
const path = require('node:path');
const { tempDir } = require('../temp-dir.js');

const ROOT = path.join(__dirname, '..', '..', '..');

const CONTENT = {
  '.github/PULL_REQUEST_TEMPLATE.md': '## What\n\n<!-- What changed. -->\n\n## Why\n\n<!-- Why. -->\n',
  'templates/release-please-config.json': '{"packages": {".": {"package-name": "\'__REPO__\'"}}}\n',
  'templates/paths/tests/test_shared_tool_paths.py': 'from PATHS_PACKAGE import tool_paths\n',
  'templates/paths/names.py': [
    'import json',
    'from pathlib import Path',
    'from typing import NamedTuple',
    '',
    'class Tool(NamedTuple):',
    '    repo: str',
    '    package: str',
    '    command: str',
    '',
    'registry = json.loads(Path(__file__).with_name("repos.json").read_text("utf-8"))["repos"]',
    'tools = {e["id"]: Tool(e["repo"], e["package"], e["command"]) for e in registry}',
    'PROMPTS = tools["prompts"]',
    'HOOKS = tools["hooks"]',
    'MEMORY = tools["memory"]',
    'OWN = tools["__ID__"]',
    '',
  ].join('\n'),
};

// A fixture of the shared files that live in the .github repo, so no test reads the live checkout.
function sharedRootFixture() {
  const root = tempDir('shared-root-');
  const entries = JSON.parse(fs.readFileSync(path.join(ROOT, '.github', 'shared-files.json'), 'utf8'));
  for (const { from, source } of entries) {
    if (source !== 'shared') continue;
    fs.mkdirSync(path.dirname(path.join(root, from)), { recursive: true });
    fs.writeFileSync(path.join(root, from), CONTENT[from] ?? `fixture of ${from}\n`);
  }
  return root;
}

module.exports = { sharedRootFixture };
