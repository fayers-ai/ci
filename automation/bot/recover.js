const fs = require('node:fs');

/** GitHub keeps an App's webhook deliveries for 3 days. */
const KEPT_MS = 3 * 24 * 3_600_000;

/**
 * Whether a delivery attempt never reached a running receiver: no connection (0), or a 5xx from the receiver during
 * shutdown or from the proxy while the container was down. A 4xx was a bad request, so a replay would fail the same way.
 */
const missed = (attempt) => !attempt.status_code || attempt.status_code >= 500;

/**
 * The deliveries since `since` whose every attempt was missed, oldest first, one per delivery GUID. Pages through
 * `GET /app/hook/deliveries`, which lists the newest first, and stops at the first page that reaches back past `since`.
 */
const listMissed = async (appGet, since) => {
  const attempts = new Map();
  for (let path = '/app/hook/deliveries?per_page=100'; path; ) {
    const { data, next } = await appGet(path);
    const recent = data.filter((attempt) => Date.parse(attempt.delivered_at) >= since);
    for (const attempt of recent) attempts.set(attempt.guid, [...(attempts.get(attempt.guid) ?? []), attempt]);
    path = recent.length === data.length ? next : undefined;
  }
  return [...attempts.values()]
    .filter((tries) => tries.every(missed))
    .map((tries) => tries.reduce((first, attempt) => (attempt.delivered_at < first.delivered_at ? attempt : first)))
    .sort((a, b) => a.delivered_at.localeCompare(b.delivered_at));
};

/** The receiver events of the deliveries missed since `since`, oldest first, each read back from GitHub with its payload. */
const missedEvents = async (appGet, since) => {
  const events = [];
  for (const delivery of await listMissed(appGet, since)) {
    const { data } = await appGet(`/app/hook/deliveries/${delivery.id}`);
    events.push({ eventName: data.event, deliveryId: data.guid, payload: data.request.payload });
  }
  return events;
};

/**
 * Where recovery starts and how it records the start of this run. With `STATE_FILE` set, it starts where the last run
 * started, so a long outage is covered too; otherwise, or on the first run, `lookbackMs` before this run started.
 */
const createMark = ({ stateFile, lookbackMs, startedAt, readFile = fs.readFileSync, writeFile = fs.writeFileSync }) => {
  const stored = () => {
    try {
      return Date.parse(readFile(stateFile, 'utf8').trim());
    } catch {
      return Number.NaN;
    }
  };
  return {
    since: () => Math.max(startedAt - KEPT_MS, (stateFile && stored()) || startedAt - lookbackMs),
    save: () => stateFile && writeFile(stateFile, `${new Date(startedAt).toISOString()}\n`),
  };
};

module.exports = { listMissed, missedEvents, createMark, missed };
