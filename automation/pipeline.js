const path = require('node:path');

const ACTIONS = path.join(__dirname, '..', '.github', 'actions');
const load = (...parts) => require(path.join(ACTIONS, ...parts));
const automation = (file) => load('pr-automation', file);

const REVIEW_WORKFLOWS = ['CI', 'Running Copilot Code Review'];

const ACTION = ({ inputs }) => inputs.eventAction;
const isEvent = ({ inputs }, ...names) => names.includes(inputs.eventName);
const isAction = (args, ...actions) => actions.includes(ACTION(args));
const onPr = (args, ...actions) => isEvent(args, 'pull_request') && (actions.length === 0 || isAction(args, ...actions));
const onPrComment = (args) => isEvent(args, 'issue_comment') && Boolean(args.payload.issue?.pull_request);
const workflowName = ({ payload }) => payload.workflow_run?.name;
/** A review thread resolved or unresolved, or a reply in one, which only the receiver gets. */
const onThread = (args) => isEvent(args, 'pull_request_review_thread', 'pull_request_review_comment');
const onReviewWorkflow = (args) => isEvent(args, 'workflow_run') && REVIEW_WORKFLOWS.includes(workflowName(args));
const hasToken = ({ inputs }) => inputs.automationToken !== '';
const withToken = (when) => (args) => hasToken(args) && when(args);

/** Whether CI sets the unblocked status itself, so the label steps leave it alone. */
const checksUnblocked = (args) => isEvent(args, 'push', 'pull_request') || (isEvent(args, 'workflow_run') && isAction(args, 'completed'));

/** Whether the dependency check searches the other repos, with the dependencies token. */
const usesDependenciesToken = (inputs) => ['closed', 'reopened'].includes(inputs.eventAction);

/** The token the dependency check searches the other repos with. */
const dependencyToken = (inputs) => (usesDependenciesToken(inputs) && inputs.dependenciesToken) || inputs.automationToken;

const gateWhen = (args) =>
  onPr(args, 'opened', 'reopened', 'synchronize', 'ready_for_review', 'converted_to_draft', 'edited', 'reconcile', 'labeled', 'unlabeled', 'review_requested', 'review_request_removed', 'auto_merge_enabled') ||
  onPrComment(args) ||
  isEvent(args, 'pull_request_review') ||
  onThread(args) ||
  onReviewWorkflow(args);

const labelBlockedWhen = (args) =>
  (onPr(args) && !isAction(args, 'closed') && !(isAction(args, 'reconcile') && args.payload.action !== 'completed')) ||
  isEvent(args, 'pull_request_review') ||
  onThread(args) ||
  (isEvent(args, 'workflow_run') && isAction(args, 'completed'));

const labelConflictsWhen = (args) =>
  isEvent(args, 'push', 'schedule') ||
  onPr(args, 'opened', 'reopened', 'synchronize', 'edited', 'reconcile') ||
  (isEvent(args, 'workflow_run') && workflowName(args) === 'CI') ||
  (isEvent(args, 'check_run') && args.payload.check_run?.conclusion !== 'cancelled');

const holdAutoMergeWhen = (args) =>
  isEvent(args, 'pull_request_review') ||
  (isEvent(args, 'workflow_run', 'pull_request') && args.eventName === 'workflow_run' && workflowName(args) === 'Running Copilot Code Review');

const projectWhen = (args) =>
  args.inputs.project === 'true' &&
  !args.payload.repository?.private &&
  (isEvent(args, 'schedule', 'issues', 'pull_request', 'pull_request_review') || onThread(args) || onPrComment(args) || onReviewWorkflow(args));

const dependenciesWhen = (args) =>
  isEvent(args, 'push', 'pull_request') ||
  (isEvent(args, 'issues') && isAction(args, 'closed', 'reopened')) ||
  (isEvent(args, 'repository_dispatch') && isAction(args, 'dependencies-recheck')) ||
  (isEvent(args, 'workflow_run') && isAction(args, 'completed'));

const replayWhen = (args) => !['', '[]'].includes(args.inputs.closedPrs);

const checkRunFailedWhen = (args) => isEvent(args, 'check_run') && args.payload.check_run?.conclusion !== 'cancelled';

async function labelPrByArea({ github, context, core, exec, inputs }) {
  const { labelArea } = automation('label-pr.js');
  const target = { ...context.repo, issue_number: Number(inputs.prNumber) };
  let yaml;
  try {
    yaml = (await github.rest.repos.getContent({ ...context.repo, path: '.github/labeler.yml', mediaType: { format: 'raw' } })).data;
  } catch (error) {
    if (error.status === 404) return;
    throw error;
  }
  const config = JSON.parse((await exec.getExecOutput('yq', ['-o=json', '.'], { input: Buffer.from(yaml), silent: true })).stdout);
  const labels = (await github.paginate(github.rest.issues.listLabelsOnIssue, { ...target, per_page: 100 })).map(({ name }) => name);
  await labelArea({ github, core, target, labels, config });
}

/** A parent can sit in another repo of the owner, so the parent steps use the owner-wide token that issue close and reopen events get, when there is one. */
const parentClient = ({ github, getOctokit, inputs }) => (inputs.dependenciesToken ? getOctokit(inputs.dependenciesToken) : github);

const reopenParents = async (args) => {
  const { reopenParent, reopenParentsWithOpenSubIssues } = load('pr-automation', 'close-parent', 'close-parent.js');
  const reopen = args.context.eventName === 'schedule' ? reopenParentsWithOpenSubIssues : reopenParent;
  await reopen({ client: parentClient(args), context: args.context, core: args.core });
};

/**
 * The steps of PR automation, in run order. Each has:
 * - name: the log group of the step.
 * - client: whose token the step's `github` uses, `github` for the github-token input or `automation` for the automation-token input.
 * - when: a predicate over `{ eventName, payload, inputs }`, the GitHub event name and payload and the action inputs.
 * - run: `({ github, context, core, ...extras })` calling the module of the step.
 * - relay: false when the step reads the event as GitHub gave it, not as the pr-event action relays it.
 * - continueOnError: the step logs its failure and the run goes on.
 * - always: the step runs after an earlier step failed.
 */
const STEPS = [
  { name: 'Request a Copilot review', client: 'automation', relay: true, when: withToken((args) => onPr(args, 'opened', 'ready_for_review', 'labeled', 'unlabeled', 'reconcile')), run: (args) => automation('copilot-review.js').requestReview(args) },
  { name: 'Codeowner review gate', client: 'github', relay: true, continueOnError: true, when: gateWhen, run: (args) => automation('codeowner-review.js').gate(args) },
  { name: 'Refresh answered Copilot review waits', client: 'github', relay: true, continueOnError: true, when: (args) => isEvent(args, 'schedule'), run: (args) => automation('codeowner-review.js').recover(args) },
  { name: 'Enable squash auto-merge', client: 'automation', relay: true, when: withToken((args) => onPr(args, 'opened', 'reopened', 'ready_for_review')), run: (args) => automation('auto-merge.js').enable(args) },
  { name: 'Resume auto-merge after an owner approval', client: 'automation', relay: true, continueOnError: true, when: withToken((args) => onPrComment(args) || isEvent(args, 'pull_request_review')), run: (args) => automation('auto-merge.js').resumeAutoMerge(args) },
  { name: 'Label breaking PR', client: 'github', relay: true, when: (args) => onPr(args, 'opened', 'reopened', 'edited', 'reconcile'), run: (args) => automation('label-pr.js').label(args) },
  { name: 'Check the PR template', client: 'github', relay: true, continueOnError: true, always: true, when: (args) => onPr(args) && !isAction(args, 'closed'), run: (args) => load('pr-template', 'check-pr-template.js').check({ ...args, status: true }) },
  { name: 'Label blocked PR', client: 'github', relay: true, continueOnError: true, when: labelBlockedWhen, run: (args) => automation('label-pr.js').labelBlocked({ ...args, syncStatus: !checksUnblocked(args) }) },
  { name: 'Label PRs with unresolved review threads', client: 'github', relay: false, continueOnError: true, when: (args) => isEvent(args, 'schedule') || (isEvent(args, 'repository_dispatch') && isAction(args, 'threads-recheck')), run: (args) => automation('label-pr.js').labelThreadsOpen(args) },
  { name: 'Copy the PR-only checks to the merge group', client: 'github', relay: true, when: (args) => isEvent(args, 'merge_group'), run: (args) => automation('merge-group.js').passMergeGroup(args) },
  { name: 'Remove a blocked PR from the merge queue', client: 'automation', relay: true, when: withToken((args) => args.inputs.prNumber !== '' && !isAction(args, 'closed')), run: (args) => automation('merge-group.js').dequeueBlocked(args) },
  { name: 'Label a PR the merge queue removed', client: 'automation', relay: true, continueOnError: true, when: withToken((args) => onPr(args, 'enqueued', 'dequeued', 'converted_to_draft')), run: (args) => automation('queue/queue-label.js').syncQueueLabel(args) },
  { name: 'Requeue a PR that left the merge queue', client: 'automation', relay: true, continueOnError: true, when: withToken((args) => onPr(args, 'dequeued')), run: (args) => automation('queue-alerts.js').requeue(args) },
  { name: 'Requeue a PR after its merge conflict clears', client: 'automation', relay: true, continueOnError: true, when: withToken((args) => onPr(args, 'unlabeled')), run: (args) => automation('queue-alerts.js').requeueAfterConflict(args) },
  { name: 'Alert on auto-merge PRs missing a required status', client: 'automation', relay: false, continueOnError: true, when: withToken((args) => isEvent(args, 'schedule')), run: (args) => automation('queue-alerts.js').alertMissingStatuses(args) },
  { name: 'Label conflicting PR', client: 'github', relay: true, when: labelConflictsWhen, run: (args) => automation('label-conflicts.js').labelConflicts({ ...args, syncStatus: !checksUnblocked(args) }) },
  { name: 'Cancel the other runs of a PR whose required check failed', client: 'automation', relay: false, when: withToken(checkRunFailedWhen), run: (args) => automation('cancel/cancel-runs.js').cancelFailedRuns(args) },
  { name: 'Clear state labels on a closed PR', client: 'github', relay: true, when: (args) => onPr(args, 'closed'), run: (args) => automation('label-conflicts.js').clearStateLabels(args) },
  { name: 'Replay missed closed events', client: 'github', relay: false, continueOnError: true, when: withToken(replayWhen), run: (args) => automation('closed-sweep.js').replayClosed({ ...args, automationToken: args.inputs.automationToken, dependenciesToken: args.inputs.dependenciesToken, numbers: args.inputs.closedPrs, project: args.inputs.project === 'true' && !args.context.payload.repository?.private }) },
  { name: 'Check dependencies', client: 'github', relay: true, continueOnError: true, always: true, when: dependenciesWhen, run: (args) => load('check-dependencies', 'check-dependencies.js').check({ ...args, token: dependencyToken(args.inputs) }) },
  { name: 'Hold auto-merge on a Copilot review without approval', client: 'automation', relay: true, when: withToken(holdAutoMergeWhen), run: (args) => automation('copilot-review.js').holdAutoMerge(args) },
  { name: 'Sync project status', client: 'automation', relay: true, when: withToken(projectWhen), run: (args) => automation('sync-project-status.js').sync(args) },
  { name: 'Label PR by area', client: 'github', relay: false, when: (args) => onPr(args), run: labelPrByArea },
  { name: 'Delete the branch of a PR closed unmerged', client: 'automation', relay: true, always: true, when: withToken((args) => onPr(args, 'closed')), run: (args) => automation('delete-branch.js').deleteClosedBranch({ ...args, client: args.github }) },
  { name: 'Ask for a check of a parent when all its sub-issues are closed', client: 'automation', relay: false, continueOnError: true, always: true, when: withToken((args) => isEvent(args, 'issues') && isAction(args, 'closed')), run: (args) => load('pr-automation', 'close-parent', 'close-parent.js').closeCompletedParent({ ...args, client: parentClient(args) }) },
  { name: 'Reopen the parent of a reopened issue and parents with an open sub-issue', client: 'automation', relay: false, continueOnError: true, always: true, when: withToken((args) => isEvent(args, 'schedule') || (isEvent(args, 'issues') && isAction(args, 'reopened'))), run: reopenParents },
];

/** The steps with those named in `extra` forced to run, for a burst of events on one PR that runs once with the latest event: the steps the earlier events needed run too. */
const withExtraSteps = (extra = [], steps = STEPS) => (extra.length ? steps.map((step) => (extra.includes(step.name) ? { ...step, when: () => true } : step)) : steps);

/** The names of the steps that run for an event. */
const plan = (args, steps = STEPS) => steps.filter((step) => step.when(args)).map((step) => step.name);

/** A copy of the context for one step, so the pr-event relay of a step does not reach the next. */
const copyContext = (context) => Object.assign(Object.create(Object.getPrototypeOf(context)), context);

function stepArgs({ step, context, core, exec, getOctokit, inputs }) {
  const { retryRateLimits } = load('rate-limit', 'rate-limit.js');
  const client = (token) => retryRateLimits(getOctokit(token));
  const github = client(step.client === 'automation' ? inputs.automationToken : inputs.githubToken);
  const removeClient = step.client === 'github' && inputs.automationToken ? client(inputs.automationToken) : github;
  return { github, context: copyContext(context), core, exec, inputs, getOctokit: client, teamClient: removeClient, removeClient };
}

/** The exit code `core.setFailed` sets in Actions. The receiver passes one per job, so jobs can run side by side. */
const PROCESS_EXIT = { get: () => process.exitCode, set: (code) => Object.assign(process, { exitCode: code }) };

/** Runs one step. A failure of a continue-on-error step is logged and its exit code dropped. Returns the failure of any other step. */
async function runStep(step, options) {
  const { core, apply, exit = PROCESS_EXIT } = options;
  const exitCode = exit.get();
  let failure;
  core.startGroup(step.name);
  try {
    const args = stepArgs({ step, ...options });
    if (step.relay !== false) apply(args.context);
    await step.run(args);
  } catch (error) {
    failure = error;
  }
  core.endGroup();
  if (!step.continueOnError) return failure ?? (exit.get() !== exitCode ? new Error(`${step.name} failed`) : undefined);
  if (failure) core.error(`${step.name}: ${failure.message}`);
  exit.set(exitCode);
  return undefined;
}

/** Runs the steps that fit the event. After a failed step only the `always` steps run, and the first failure is thrown at the end. */
async function run({ context, core, exec, getOctokit, inputs, steps = STEPS, apply = load('pr-event', 'pr-event.js').apply, exit }) {
  const args = { eventName: context.eventName, payload: context.payload, inputs };
  let failure;
  for (const step of steps) {
    if (!step.when(args) || (failure && !step.always)) continue;
    const error = await runStep(step, { context, core, exec, getOctokit, inputs, apply, exit });
    failure ??= error;
  }
  if (failure) throw failure;
}

module.exports = { STEPS, plan, run, withExtraSteps, dependencyToken, usesDependenciesToken };
