const fs = require('node:fs');

/** GitHub keeps an App's webhook deliveries for 3 days. */
const KEPT_MS = 3 * 24 * 3_600_000;

/**
 * Whether a delivery attempt never reached a running receiver: no connection (0), or a 5xx from the receiver during
 * shutdown or from the proxy while the container was down. A 4xx was a bad request, so a replay would fail the same way.
 */
const missed = (attempt) => !attempt.status_code || attempt.status_code >= 500;

/**
 * The deliveries since `since` whose every attempt was missed, or that `unfinished` names, oldest first, one per delivery GUID. Pages through
 * `GET /app/hook/deliveries`, which lists the newest first, and stops at the first page that reaches back past `since`.
 */
const listMissed = async (appGet, since, unfinished = []) => {
  const again = new Set(unfinished);
  const attempts = new Map();
  for (let path = '/app/hook/deliveries?per_page=100'; path; ) {
    const { data, next } = await appGet(path);
    const recent = data.filter((attempt) => Date.parse(attempt.delivered_at) >= since);
    for (const attempt of recent) attempts.set(attempt.guid, [...(attempts.get(attempt.guid) ?? []), attempt]);
    path = recent.length === data.length ? next : undefined;
  }
  return [...attempts.values()]
    .filter((tries) => again.has(tries[0].guid) || tries.every(missed))
    .map((tries) => tries.reduce((first, attempt) => (attempt.delivered_at < first.delivered_at ? attempt : first)))
    .sort((a, b) => a.delivered_at.localeCompare(b.delivered_at));
};

/** The receiver events of the deliveries missed since `since` or left unfinished, oldest first, each read back from GitHub with its payload. */
const missedEvents = async (appGet, since, unfinished) => {
  const events = [];
  for (const delivery of await listMissed(appGet, since, unfinished)) {
    const { data } = await appGet(`/app/hook/deliveries/${delivery.id}`);
    events.push({ eventName: data.event, deliveryId: data.guid, payload: data.request.payload });
  }
  return events;
};

/**
 * Where recovery starts and how it records the start of this run. With `STATE_FILE` set, it starts where the last run
 * started, so a long outage is covered too; otherwise, or on the first run, `lookbackMs` before this run started. The
 * lines after the time are the delivery GUIDs the last run answered but did not finish.
 */
const createMark = ({ stateFile, lookbackMs, startedAt, readFile = fs.readFileSync, writeFile = fs.writeFileSync }) => {
  const stored = () => {
    try {
      const [time, ...unfinished] = readFile(stateFile, 'utf8').trim().split('\n');
      return { time: Date.parse(time), unfinished };
    } catch {
      return { time: Number.NaN, unfinished: [] };
    }
  };
  const last = stateFile ? stored() : { time: Number.NaN, unfinished: [] };
  const since = Math.max(startedAt - KEPT_MS, last.time || startedAt - lookbackMs);
  const write = (time, ids) => stateFile && writeFile(stateFile, `${[new Date(time).toISOString(), ...ids].join('\n')}\n`);
  let left = last.unfinished;
  return {
    since,
    unfinished: last.unfinished,
    /** Records a finished recovery. */
    save() {
      write(startedAt, []);
      left = [];
    },
    /** Records the deliveries this run leaves unfinished. It keeps the old start, as one of them can be a replay from before this run. */
    saveUnfinished: (ids) => write(since, new Set([...left, ...ids])),
  };
};

module.exports = { listMissed, missedEvents, createMark, missed };
