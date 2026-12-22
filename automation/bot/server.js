const http = require('node:http');
const { createQueue } = require('../queue.js');
const { plan, withExtraSteps } = require('../pipeline.js');
const { verifySignature, toPipelineArgs, queueKey, coalesceToken } = require('../webhook.js');

/** GitHub caps a webhook payload at 25 MiB. */
const MAX_BYTES = 25 * 1024 * 1024;
const MAX_READING = 8;
const REQUEST_TIMEOUT_MS = 30_000;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const readBody = (req, maxBytes) =>
  new Promise((resolve, reject) => {
    if (Number(req.headers['content-length']) > maxBytes) return reject(new HttpError(413, 'payload too large'));
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size <= maxBytes) chunks.push(chunk);
    });
    req.on('end', () => (size > maxBytes ? reject(new HttpError(413, 'payload too large')) : resolve(Buffer.concat(chunks))));
    req.on('error', reject);
    req.on('close', () => reject(new HttpError(400, 'request aborted')));
  });

/** Reads at most `maxReading` bodies at once, as the signature is checked only after the whole body is read. */
const createBodyReader = (maxBytes, maxReading) => {
  let reading = 0;
  return async (req) => {
    if (reading >= maxReading) throw new HttpError(503, 'busy');
    reading += 1;
    try {
      return await readBody(req, maxBytes);
    } finally {
      reading -= 1;
    }
  };
};

const parseEvent = (req, raw, secret) => {
  if (!verifySignature(secret, raw, req.headers['x-hub-signature-256'])) throw new HttpError(401, 'bad signature');
  const eventName = req.headers['x-github-event'];
  const deliveryId = req.headers['x-github-delivery'];
  if (!eventName || !deliveryId) throw new HttpError(400, 'missing event headers');
  try {
    return { eventName, deliveryId, payload: JSON.parse(raw.toString('utf8')) };
  } catch {
    throw new HttpError(400, 'bad JSON');
  }
};

/**
 * Tracks the job waiting under each queue key and coalesce token. A job that replaces a waiting one carries the steps the
 * replaced job would have run as `extraSteps`, so the run of the burst covers every event in it.
 */
const createMerger = (planOf) => {
  const waiting = new Map();
  return {
    planOf,
    add(id, job, coalesced) {
      const replaced = coalesced ? waiting.get(id) : undefined;
      const merged = { ...job, id, extraSteps: replaced ? planOf(replaced) : [] };
      waiting.set(id, merged);
      return merged;
    },
    take(job) {
      if (waiting.get(job.id) === job) waiting.delete(job.id);
      return job;
    },
  };
};

/** Runs at most `max` jobs at once, in arrival order. `drain` waits for every job started or waiting. */
const createLimit = (max) => {
  const waiting = [];
  const running = new Set();
  const next = () => {
    while (running.size < max && waiting.length) {
      const { fn, resolve, reject } = waiting.shift();
      const job = Promise.resolve()
        .then(fn)
        .then(resolve, reject)
        .finally(() => {
          running.delete(job);
          next();
        });
      running.add(job);
    }
  };
  const limit = (fn) =>
    new Promise((resolve, reject) => {
      waiting.push({ fn, resolve, reject });
      next();
    });
  limit.drain = async () => {
    while (running.size || waiting.length) await Promise.all(running);
  };
  return limit;
};

/**
 * Holds the events that arrive while `recover`'s `load` reads the events missed before this start, then queues the
 * missed ones oldest first, then the held ones in arrival order. A missed event that also arrived live is queued once.
 * A failed `load` is logged, the held events still run, and the result's `ok` is false.
 */
const createHold = (acceptNow, log) => {
  let held;
  let recovering = Promise.resolve();
  const replay = async (load) => {
    held = [];
    let missed = [];
    let ok = true;
    try {
      missed = await load();
    } catch (error) {
      ok = false;
      log(`recovery failed: ${error.message}`);
    }
    const live = held;
    held = undefined;
    const liveIds = new Set(live.map((event) => event.deliveryId));
    const replayed = missed.filter((event) => !liveIds.has(event.deliveryId));
    for (const event of [...replayed, ...live]) acceptNow(event);
    return { ok, replayed: replayed.length, held: live.length };
  };
  return {
    accept(event) {
      if (!held) return acceptNow(event);
      held.push({ arrivedAt: Date.now(), ...event });
      return 'held';
    },
    recover(load) {
      recovering = replay(load);
      return recovering;
    },
    done: () => recovering,
    ids: () => (held ?? []).map((event) => [event.deliveryId, event.arrivedAt]),
  };
};

/**
 * Queues the events that `load` reads while live ones keep running, but not one that also arrived live meanwhile. A failed
 * `load` is logged, and the result's `ok` is false then or once the receiver drains.
 */
const createReplay = (acceptNow, isDraining, log) => {
  let live;
  return {
    /** `accept`, noting each live delivery it takes. */
    noting: (accept) => (event) => {
      live?.add(event.deliveryId);
      return accept(event);
    },
    async run(load) {
      live = new Set();
      try {
        const events = await load();
        if (isDraining()) return { ok: false, replayed: 0 };
        const missed = events.filter((event) => !live.has(event.deliveryId));
        for (const event of missed) acceptNow(event);
        return { ok: true, replayed: missed.length };
      } catch (error) {
        log(`recovery failed: ${error.message}`);
        return { ok: false, replayed: 0 };
      } finally {
        live = undefined;
      }
    },
  };
};

/** Answers a request with the `[status, text]` that `route` gives, or the status of its `HttpError`, else 500. */
const respond = (route, log) => (req, res) => {
  route(req).then(
    ([status, text]) => res.writeHead(status, { 'content-type': 'text/plain' }).end(text),
    (error) => {
      if (!(error instanceof HttpError)) log(`request failed: ${error.message}`);
      res.writeHead(error.status ?? 500, { 'content-type': 'text/plain', connection: 'close' }).end(error.status ? error.message : 'error');
    },
  );
};

/** Routes a request to the health check or, as a signed event, to `accept`. */
const createRoute =
  ({ accept, read, secret, isDraining }) =>
  async (req) => {
    const path = new URL(req.url, 'http://receiver').pathname;
    if (path === '/healthz' && req.method === 'GET') return [200, 'ok'];
    if (path !== '/') throw new HttpError(404, 'not found');
    if (req.method !== 'POST') throw new HttpError(405, 'method not allowed');
    if (isDraining()) throw new HttpError(503, 'shutting down');
    return [202, accept(parseEvent(req, await read(req), secret))];
  };

const dryRunInputs = (inputs, config) => ({ ...inputs, githubToken: 'dry-run', automationToken: 'dry-run', dependenciesToken: '', project: config.project, closedPrs: '' });

/**
 * The webhook receiver. A signed event of an enabled repo is answered 202 and queued in memory by PR,
 * coalesced with a waiting event of the same kind, then run through `runJob`, in order per queue key and at most `config.jobs` at once.
 * In dry run, or for a repo `isLive` says has not cut over, it logs the planned steps in place of `runJob`.
 */
const createReceiver = ({ config, runJob, isLive = async () => true, log = console.log, maxBytes = MAX_BYTES, maxReading = MAX_READING, setTimer }) => {
  const queue = createQueue({ delayMs: config.coalesceMs, setTimer });
  const limit = createLimit(config.jobs ?? 1);
  const enabled = new Set(config.repos);
  const read = createBodyReader(maxBytes, maxReading);
  const unfinished = new Map();
  let draining = false;

  const execute = async (job, key, token) => {
    if (!config.dryRun && (await isLive(job.payload.repository.full_name))) return limit(() => runJob(job));
    log(`dry run ${job.deliveryId} ${key} ${token}: ${merger.planOf(job).join(', ')}`);
  };

  const merger = createMerger((job) => plan({ ...job, inputs: dryRunInputs(job.inputs, config) }, withExtraSteps(job.extraSteps)));

  const acceptNow = ({ eventName, deliveryId, payload, arrivedAt = Date.now() }) => {
    const args = toPipelineArgs(eventName, payload);
    if (!args) return 'ignored';
    if (!enabled.has(String(payload.repository?.full_name).toLowerCase())) return 'not enabled';
    const key = queueKey(eventName, payload);
    const token = coalesceToken(eventName, payload);
    const status = queue.isPending(key, token) ? 'coalesced' : 'queued';
    const job = merger.add(`${key}\n${token}`, { deliveryId, ...args }, status === 'coalesced');
    unfinished.set(deliveryId, arrivedAt);
    queue
      .add(key, () => execute(merger.take(job), key, token), { coalesce: token })
      .catch((error) => log(`job ${deliveryId} ${key} failed: ${error.message}`))
      .finally(() => unfinished.delete(deliveryId));
    return status;
  };

  const hold = createHold(acceptNow, log);
  const replay = createReplay(acceptNow, () => draining, log);
  const route = createRoute({ accept: replay.noting(hold.accept), read, secret: config.webhookSecret, isDraining: () => draining });
  const server = http.createServer({ requestTimeout: REQUEST_TIMEOUT_MS }, respond(route, log));

  return {
    server,
    draining: () => draining,
    recover: hold.recover,
    replay: replay.run,
    /** When each delivery answered but not finished arrived, by id. */
    unfinished: () => new Map([...unfinished, ...hold.ids()]),
    /** Stops new events, closes the server and waits for every queued job. */
    async shutdown() {
      draining = true;
      await hold.done();
      const closed = new Promise((resolve) => server.close(resolve));
      server.closeIdleConnections();
      await closed;
      await queue.drain();
      await limit.drain();
    },
  };
};

module.exports = { createReceiver, MAX_BYTES };
