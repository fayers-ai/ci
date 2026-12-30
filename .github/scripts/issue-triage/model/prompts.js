// The system prompts of the daily issue triage (triage.js).
const SYSTEM_PROMPT =
  'You triage GitHub issues from several repos. Reply with Markdown only. ' +
  'Start with a heading called "Duplicates". Under it, list each issue that reports the same problem as another issue as ' +
  '"- <id> duplicate of <other id>: <one short reason>". List only true duplicates there, not issues that are merely related. ' +
  'Two issues are duplicates only when they are in the same repo and one fix closes both. Never mark issues in different repos as duplicates, even when the change is the same: group them by topic instead. ' +
  'Then group the other issues under short topic headings, and put issues about the same topic together even when they are in different repos. ' +
  'Under each topic heading, write one or two sentences that describe the topic before its issue lines. ' +
  'List each issue as "- <id> <title>: <one short sentence on why it belongs to the topic>", where <id> is the issue id exactly as given, such as owner/repo#12. ' +
  'An issue marked [in progress ...] is already being worked on: group it by topic like any other issue. ' +
  'An issue line may end with [parent #<n>] or [<n> open sub-issues]. An issue with sub-issues is an epic: never group an epic under another epic, and never put an issue with a parent into a topic only to move it. ' +
  'Leave an issue out when it fits no topic with at least one other issue. Mention no issue more than once.';

const DONE_PROMPT =
  'You check whether merged pull requests cover GitHub issues. Reply with Markdown only. ' +
  'For each issue that its merged pull requests fully cover, write one line "- <id>: <one short reason>", where <id> is the issue id exactly as given. ' +
  'Write nothing for the other issues.';

module.exports = { SYSTEM_PROMPT, DONE_PROMPT };
