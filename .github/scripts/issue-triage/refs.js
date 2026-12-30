// Issue id and URL helpers shared by the daily triage modules.
// An issue id is owner/repo#number. An issue without a repo has the id #number.
const refOf = (issue) => `${issue.repo || ''}#${issue.number}`;
const urlOf = (issue) => `https://github.com/${issue.repo}/issues/${issue.number}`;
const hasComment = (issue, marker) => (issue.comments || []).some((c) => (c.body || '').includes(marker));

module.exports = { refOf, urlOf, hasComment };
