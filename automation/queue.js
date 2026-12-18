const createQueue = ({ delayMs = 0, setTimer = setTimeout, clearTimer = clearTimeout } = {}) => {
  const tails = new Map();
  const waiting = new Map();
  const idOf = (key, coalesce) => `${key}\n${coalesce}`;

  const chain = (key, fn) => {
    const prev = tails.get(key) || Promise.resolve();
    const run = prev.then(fn).finally(() => {
      if (tails.get(key) === tail) tails.delete(key);
    });
    const tail = run.catch(() => {});
    tails.set(key, tail);
    return run;
  };

  const start = (id) => {
    const entry = waiting.get(id);
    if (!entry) return;
    waiting.delete(id);
    clearTimer(entry.timer);
    chain(entry.key, () => entry.fn()).then(entry.resolve, entry.reject);
  };

  const coalesced = (key, fn, coalesce) => {
    const id = idOf(key, coalesce);
    let entry = waiting.get(id);
    if (entry) clearTimer(entry.timer);
    else {
      entry = { key };
      entry.promise = new Promise((resolve, reject) => Object.assign(entry, { resolve, reject }));
      waiting.set(id, entry);
    }
    entry.fn = fn;
    entry.timer = setTimer(() => start(id), delayMs);
    return entry.promise;
  };

  return {
    add(key, fn, { coalesce } = {}) {
      return coalesce === undefined ? chain(key, fn) : coalesced(key, fn, coalesce);
    },
    isPending(key, coalesce) {
      return waiting.has(idOf(key, coalesce));
    },
    size() {
      return tails.size + waiting.size;
    },
    async drain() {
      for (const id of [...waiting.keys()]) start(id);
      while (tails.size) await Promise.all(tails.values());
    },
  };
};

module.exports = { createQueue };
