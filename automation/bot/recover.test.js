const test = require('node:test');
const assert = require('node:assert/strict');
const { listMissed, missedEvents, createMark } = require('./recover.js');

const at = (minute) => new Date(Date.UTC(2026, 11, 20, 12, minute)).toISOString();
const attempt = (id, guid, minute, status_code, event = 'pull_request') => ({ id, guid, delivered_at: at(minute), status_code, event });

/** A fake `appGet` over pages of the delivery list, newest first, and the full deliveries by id. */
const fakeApp = (pages, full = {}) => {
  const paths = [];
  const appGet = async (path) => {
    paths.push(path);
    const page = path.match(/cursor=(\d+)/)?.[1] ?? 0;
    if (path.startsWith('/app/hook/deliveries?')) return { data: pages[page], next: Number(page) + 1 < pages.length ? `/app/hook/deliveries?per_page=100&cursor=${Number(page) + 1}` : undefined };
    return { data: full[path.split('/').pop()] };
  };
  return { appGet, paths };
};

test('listMissed keeps the deliveries whose every attempt got no answer or a 5xx, oldest first, and skips a 4xx or a later success', async () => {
  const { appGet } = fakeApp([
    [attempt(9, 'g-redelivered', 9, 202), attempt(8, 'g-proxy', 8, 502), attempt(7, 'g-down', 7, 0), attempt(6, 'g-redelivered', 6, 503), attempt(5, 'g-bad', 5, 401), attempt(4, 'g-ok', 4, 202), attempt(3, 'g-shutdown', 3, 503)],
  ]);
  assert.deepEqual(
    (await listMissed(appGet, Date.parse(at(0)))).map((d) => d.guid),
    ['g-shutdown', 'g-down', 'g-proxy'],
  );
});

test('listMissed also keeps an answered delivery that the last run left unfinished', async () => {
  const { appGet } = fakeApp([[attempt(5, 'g-done', 5, 202), attempt(4, 'g-down', 4, 0), attempt(3, 'g-cut', 3, 202)]]);
  assert.deepEqual(
    (await listMissed(appGet, 0, ['g-cut'])).map((d) => d.guid),
    ['g-cut', 'g-down'],
  );
});

test('createMark keeps the deliveries left unfinished until a recovery finishes', () => {
  let file = `${at(1)}\ng-1\n`;
  const start = (minute) =>
    createMark({
      stateFile: '/data/mark',
      lookbackMs: 0,
      startedAt: Date.parse(at(minute)),
      readFile: () => file,
      writeFile: (_, text) => {
        file = text;
      },
    });
  const failed = start(10);
  assert.deepEqual(failed.unfinished, ['g-1']);
  failed.saveUnfinished(['g-2']);
  assert.equal(file, `${at(1)}\ng-1\ng-2\n`);
  const recovered = start(20);
  recovered.save();
  assert.equal(file, `${at(20)}\n`);
  recovered.saveUnfinished(['g-2']);
  assert.equal(file, `${at(1)}\ng-2\n`);
});

test('listMissed pages back only until a page reaches past since, and keeps the oldest attempt of a delivery', async () => {
  const { appGet, paths } = fakeApp([[attempt(6, 'g-a', 6, 503)], [attempt(5, 'g-a', 5, 0), attempt(2, 'g-old', 2, 503)], [attempt(1, 'g-older', 1, 503)]]);
  const missed = await listMissed(appGet, Date.parse(at(3)));
  assert.deepEqual(missed.map((d) => [d.guid, d.id]), [['g-a', 5]]);
  assert.equal(paths.length, 2);
});

test('missedEvents reads each missed delivery back as a receiver event with its payload', async () => {
  const payload = { action: 'opened', repository: { full_name: 'o/r' } };
  const { appGet } = fakeApp([[attempt(4, 'g-b', 4, 0), attempt(3, 'g-a', 3, 503)]], {
    3: { guid: 'g-a', event: 'pull_request', request: { payload } },
    4: { guid: 'g-b', event: 'push', request: { payload: { ref: 'refs/heads/main' } } },
  });
  assert.deepEqual(await missedEvents(appGet, 0), [
    { eventName: 'pull_request', deliveryId: 'g-a', payload },
    { eventName: 'push', deliveryId: 'g-b', payload: { ref: 'refs/heads/main' } },
  ]);
});

test('createMark starts where the last run started, else the lookback before this start, and never past what GitHub keeps', () => {
  const startedAt = Date.parse(at(30));
  const writes = [];
  const writeFile = (file, text) => writes.push([file, text]);
  const mark = (stateFile, text) => createMark({ stateFile, lookbackMs: 15 * 60_000, startedAt, readFile: () => (text instanceof Error ? (() => { throw text; })() : text), writeFile });
  assert.equal(mark('/data/mark', `${at(1)}\n`).since, Date.parse(at(1)));
  assert.equal(mark('/data/mark', new Error('ENOENT')).since, Date.parse(at(15)));
  assert.equal(mark('', at(1)).since, Date.parse(at(15)));
  assert.equal(mark('/data/mark', '2020-01-01T00:00:00Z').since, startedAt - 3 * 24 * 3_600_000);
  mark('/data/mark', '').save();
  mark('', '').save();
  assert.deepEqual(writes, [['/data/mark', `${at(30)}\n`]]);
});
