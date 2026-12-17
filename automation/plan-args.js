/** The `{ eventName, payload, inputs }` of a pipeline plan for a relayed event, with every input filled in. `realEventName` is the event GitHub ran the workflow for. */
const planArgs = (eventName, eventAction = '', { payload = {}, realEventName = eventName, ...inputs } = {}) => ({
  eventName: realEventName,
  payload,
  inputs: { eventName, eventAction, githubToken: 'github-token', automationToken: 'automation-token', dependenciesToken: '', project: 'true', prNumber: '1', closedPrs: '', ...inputs },
});

module.exports = { planArgs };
