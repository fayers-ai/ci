const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const dockerfile = fs.readFileSync(path.join(__dirname, 'Dockerfile'), 'utf8');
const sharedFiles = JSON.parse(fs.readFileSync(path.join(ROOT, '.github', 'shared-files.json'), 'utf8'));

test('the image holds the ci files and the shared repo files that the checks read', () => {
  const copied = [...dockerfile.matchAll(/^COPY (?!--)(\S+) /gm)].map(([, source]) => source);
  const files = [...sharedFiles.filter(({ source }) => source !== 'shared').map(({ from }) => from), 'templates/copilot-setup-steps.yml'];
  assert.deepEqual(
    files.filter((file) => !copied.some((source) => file === source || file.startsWith(`${source}/`))),
    [],
  );
  const root = dockerfile.match(/^ENV .*\bSHARED_ROOT=(\S+)/m)?.[1];
  assert.ok(root, 'no SHARED_ROOT');
  assert.match(dockerfile, new RegExp(`^COPY --from=shared \\S+ ${root}$`, 'm'));
});
