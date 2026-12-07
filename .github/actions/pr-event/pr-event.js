const fs = require('node:fs');
const path = require('node:path');

const PR_EVENT_WORKFLOW = 'PR event';
// A run's name is its run-name, so a PR event run is known by its workflow file.
const PR_EVENT_PATH = '.github/workflows/pr-event.yml';
const PR_ACTIONS = ['opened', 'reopened', 'ready_for_review', 'converted_to_draft', 'edited', 'closed', 'synchronize', 'labeled', 'unlabeled', 'auto_merge_enabled', 'auto_merge_disabled', 'enqueued', 'dequeued', 'review_requested', 'review_request_removed'];
const RECORD_FIELDS = { label: ['name'], requested_reviewer: ['login', 'type'], requested_team: ['slug'] };
const REASON = /^[A-Za-z_]{1,40}$/;
const EVENT_FILE = () => path.join(process.env.RUNNER_TEMP ?? '', 'pr-event.json');

class InvalidRecord extends Error {}

/** Keeps only the named string fields of a record object, which may be absent. */
function pick(record, key) {
  const value = record[key];
  if (value == null) return undefined;
  const [first, ...rest] = RECORD_FIELDS[key];
  if (typeof value !== 'object' || typeof value[first] !== 'string') throw new InvalidRecord(`${key}.${first} is not a string`);
  return Object.fromEntries([first, ...rest].filter((field) => typeof value[field] === 'string').map((field) => [field, value[field]]));
}

function parse(text) {
  let record;
  try {
    record = JSON.parse(text);
  } catch (error) {
    throw new InvalidRecord(`event.json is not JSON: ${error.message}`);
  }
  if (!Number.isSafeInteger(record?.number) || record.number <= 0) throw new InvalidRecord('number is not a positive integer');
  if (!PR_ACTIONS.includes(record.action)) throw new InvalidRecord(`action ${JSON.stringify(record.action)} is not a PR event action`);
  if (record.reason != null && !REASON.test(record.reason)) throw new InvalidRecord('reason is not a word');
  return { number: record.number, action: record.action, ...(record.reason && { reason: record.reason }), ...Object.fromEntries(Object.keys(RECORD_FIELDS).map((key) => [key, pick(record, key)]).filter(([, value]) => value)) };
}

/** Why the live PR does not fit the record, or an empty string when it does. */
function mismatch(record, pr, run) {
  if (pr.head.sha !== run.head_sha) return `its head is ${pr.head.sha}, not ${run.head_sha}`;
  if (!pr.head.repo && record.action !== 'closed') return 'its head repo was deleted';
  if (pr.head.repo && pr.head.repo.full_name !== run.head_repository?.full_name) return `its head repo is ${pr.head.repo.full_name}`;
  if ((record.action === 'closed') !== (pr.state === 'closed')) return `it is ${pr.state}`;
  if (record.action === 'ready_for_review' && pr.draft) return 'it is a draft';
  if (record.action === 'converted_to_draft' && !pr.draft) return 'it is not a draft';
  if (record.action === 'labeled' && !pr.labels.some(({ name }) => name === record.label?.name)) return `it lacks the ${record.label?.name} label`;
  return '';
}

/** Reads the saved record from the artifact, or fails the step and returns undefined when it is missing or invalid. */
function readRecord(artifact, core) {
  try {
    return parse(fs.readFileSync(path.join(artifact, 'event.json'), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') core.setFailed(`${PR_EVENT_WORKFLOW} record not downloaded: ${error.message}`);
    else if (error instanceof InvalidRecord) core.setFailed(`Invalid ${PR_EVENT_WORKFLOW} record: ${error.message}`);
    else throw error;
  }
}

/**
 * Turns a run of the PR event workflow into a pull_request event. The record comes from PR code, so only its number,
 * action and named fields are kept, and the PR itself is fetched from the API and must match the run's head.
 * Saves the event for apply and sets the name, action and number outputs. Other events pass through unchanged.
 */
async function load({ github, context, core, artifact, file = EVENT_FILE() }) {
  const run = context.payload.workflow_run;
  const output = (name, action = '', number = '') => {
    for (const [key, value] of Object.entries({ name, action, number: String(number) })) core.setOutput(key, value);
  };
  if (context.eventName !== 'workflow_run' || run?.path !== PR_EVENT_PATH) {
    const { action, pull_request: pr, issue } = context.payload;
    return output(context.eventName, action ?? '', pr?.number ?? issue?.number ?? '');
  }
  if (run.event !== 'pull_request' || run.conclusion !== 'success') {
    core.info(`The ${PR_EVENT_WORKFLOW} run came from ${run.event} and ended ${run.conclusion}; skipping.`);
    return output('skipped');
  }
  const record = readRecord(artifact, core);
  if (!record) return output('skipped');
  let pr;
  try {
    ({ data: pr } = await github.rest.pulls.get({ ...context.repo, pull_number: record.number }));
  } catch (error) {
    if (error.status !== 404) throw error;
    core.info(`PR #${record.number} of the ${record.action} event was not found; skipping.`);
    return output('skipped');
  }
  const reason = mismatch(record, pr, run);
  if (reason) {
    core.info(`PR #${record.number} does not match its ${record.action} event: ${reason}; skipping.`);
    return output('skipped');
  }
  const { number, ...fields } = record;
  fs.writeFileSync(file, JSON.stringify({ eventName: 'pull_request', payload: { ...fields, number, run_id: run.id, event_at: run.created_at, pull_request: pr, repository: context.payload.repository } }));
  output('pull_request', record.action, number);
}

/** Replaces the context's event with the one load saved, when there is one. */
function apply(context, file = EVENT_FILE()) {
  if (fs.existsSync(file)) Object.assign(context, JSON.parse(fs.readFileSync(file, 'utf8')));
  return context;
}

module.exports = { load, apply, PR_EVENT_WORKFLOW, PR_EVENT_PATH, PR_ACTIONS };
