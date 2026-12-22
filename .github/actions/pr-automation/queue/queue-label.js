const { ensureLabel, addLabels, removeLabel } = require('../label-pr.js');

const PENDING_MERGE_QUEUE_LABEL = { name: 'pending:merge-queue', color: 'fbca04', description: 'Removed from the merge queue and waiting to enter it again' };

/** Adds the label when the merge queue removes a PR, and removes it when the PR enters the queue again. A draft PR gets none and loses it. A PR that is closed or merged, by the payload or by a live read, gets none, since the queue's `dequeued` event comes with the merge. `clearStateLabels` clears it on close. */
async function syncQueueLabel({ github, context, core }) {
  const { action, pull_request: pr } = context.payload;
  if (pr.state !== 'open') return;
  const { data: live } = await github.rest.pulls.get({ ...context.repo, pull_number: pr.number });
  if (live.state !== 'open') return;
  const target = { ...context.repo, issue_number: pr.number };
  const has = pr.labels.some(({ name }) => name === PENDING_MERGE_QUEUE_LABEL.name);
  if (live.draft) {
    if (has) await removeLabel(github, core, target, PENDING_MERGE_QUEUE_LABEL.name);
    return;
  }
  if (action === 'dequeued' && !has) {
    await ensureLabel(github, core, target, PENDING_MERGE_QUEUE_LABEL);
    await addLabels(github, core, target, [PENDING_MERGE_QUEUE_LABEL.name]);
  } else if (action === 'enqueued' && has) {
    await removeLabel(github, core, target, PENDING_MERGE_QUEUE_LABEL.name);
  }
}

module.exports = { syncQueueLabel, PENDING_MERGE_QUEUE_LABEL };
