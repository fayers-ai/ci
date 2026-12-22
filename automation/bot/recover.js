const fs = require('node:fs');

/** GitHub keeps an App's webhook deliveries for 3 days. */
const KEPT_MS = 3 * 24 * 3_600_000;

/**
 * Whether a delivery attempt never reached a running receiver: no connection (0), or a 5xx from the receiver during
 * shutdown or from the proxy while the container was down. A 4xx was a bad request, so a replay would fail the same way.
 */
const missed = (attempt) => !attempt.status_code || attempt.status_code >= 500;

/** How far a scan reaches back past the start of the one before, for a delivery that was still under way or not yet listed. */
const OVERLAP_MS = 60_000;
const READS_AT_ONCE = 8;

/**
 * The deliveries since `since` whose every attempt was missed, and those `unfinished` maps to when they arrived, oldest
 * first, one per delivery GUID. Pages through `GET /app/hook/deliveries`, which lists the newest first, and stops at the
 * first page that reaches back past them all. GitHub's `status=failure` filter leaves out a delivery with no connection.
 */
const listMissed = async (appGet, since, unfinished = new Map()) => {
  const from = Math.min(since, ...[...unfinished.values()].map((arrivedAt) => arrivedAt - OVERLAP_MS));
  const attempts = new Map();
  for (let path = '/app/hook/deliveries?per_page=100'; path; ) {
    const { data, next } = await appGet(path);
    const recent = data.filter((attempt) => Date.parse(attempt.delivered_at) >= from);
    for (const attempt of recent) attempts.set(attempt.guid, [...(attempts.get(attempt.guid) ?? []), attempt]);
    path = recent.length === data.length ? next : undefined;
  }
  return [...attempts.values()]
    .map((tries) => ({ tries, first: tries.reduce((first, attempt) => (attempt.delivered_at < first.delivered_at ? attempt : first)) }))
    .filter(({ tries, first }) => unfinished.has(first.guid) || (Date.parse(first.delivered_at) >= since && tries.every(missed)))
    .map(({ first }) => first)
    .sort((a, b) => a.delivered_at.localeCompare(b.delivered_at));
};

/** The receiver events of the deliveries `listMissed` gives but those in `skip`, oldest first, each read back from GitHub with its payload. */
const missedEvents = async (appGet, since, unfinished, skip = new Map()) => {
  const deliveries = (await listMissed(appGet, since, unfinished)).filter(({ guid }) => !skip.has(guid));
  const events = [];
  while (deliveries.length) {
    const read = async ({ id, delivered_at }) => {
      const { data } = await appGet(`/app/hook/deliveries/${id}`);
      return { eventName: data.event, deliveryId: data.guid, payload: data.request.payload, arrivedAt: Date.parse(delivered_at) };
    };
    events.push(...(await Promise.all(deliveries.splice(0, READS_AT_ONCE).map(read))));
  }
  return events;
};

/** Reads the mark: its time, then one `<GUID> <arrival time>` line per delivery left unfinished. A line without a time, from an older version, counts as arrived at the mark. */
const parseMark = (text) => {
  const [time, ...lines] = text.trim().split('\n');
  const since = Date.parse(time);
  return { since, unfinished: new Map(lines.map((line) => line.split(' ')).map(([guid, arrivedAt]) => [guid, Date.parse(arrivedAt ?? time)])) };
};

/**
 * Where recovery starts: the start of the last finished scan, kept in `STATE_FILE` when it is set so a long outage is
 * covered too, else `lookbackMs` before `startedAt`. It also keeps the deliveries the last run answered but did not finish.
 */
const createMark = ({ stateFile, lookbackMs, startedAt, log = console.log, readFile = fs.readFileSync, writeFile = fs.writeFileSync }) => {
  const stored = () => {
    try {
      return parseMark(readFile(stateFile, 'utf8'));
    } catch {
      return {};
    }
  };
  const last = stateFile ? stored() : {};
  let since = Math.max(startedAt - KEPT_MS, last.since || startedAt - lookbackMs);
  let unfinished = last.unfinished ?? new Map();
  const iso = (time) => new Date(time).toISOString();
  const write = (ids) => {
    if (!stateFile) return;
    try {
      writeFile(stateFile, `${[iso(since), ...[...ids].map(([guid, arrivedAt]) => `${guid} ${iso(arrivedAt)}`)].join('\n')}\n`);
    } catch (error) {
      log(`could not save the recovery mark: ${error.message}`);
    }
  };
  return {
    since: () => since,
    unfinished: () => unfinished,
    /** Records that every delivery before `time` was recovered. */
    advance(time) {
      since = time;
      unfinished = new Map();
      write(unfinished);
    },
    /** Records the deliveries this run leaves unfinished, by GUID with their arrival time. */
    saveUnfinished: (ids) => write(new Map([...unfinished, ...ids])),
  };
};

/**
 * Gives `scan(replay)`, which hands `replay` a loader of the deliveries missed since the mark, and moves the mark up to the
 * start of the scan when it succeeds. A failed scan keeps the mark, so the next one reads the same deliveries again. Scans
 * overlap, so each skips the deliveries since the mark that an earlier one replayed.
 */
const createScan = ({ appGet, mark, now = Date.now }) => {
  let replayed = new Map();
  return async (replay) => {
    const startedAt = now();
    let events = [];
    const result = await replay(async () => {
      events = await missedEvents(appGet, mark.since(), mark.unfinished(), replayed);
      return events;
    });
    if (result.ok) {
      mark.advance(startedAt - OVERLAP_MS);
      replayed = new Map([...replayed, ...events.map(({ deliveryId, arrivedAt }) => [deliveryId, arrivedAt])].filter(([, arrivedAt]) => arrivedAt >= mark.since()));
    }
    return result;
  };
};

module.exports = { listMissed, missedEvents, createMark, createScan, missed };
