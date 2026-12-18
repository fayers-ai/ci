const createQueue = () => {
  const tails = new Map();
  return {
    add(key, fn) {
      const prev = tails.get(key) || Promise.resolve();
      const run = prev.then(fn).finally(() => {
        if (tails.get(key) === tail) tails.delete(key);
      });
      const tail = run.catch(() => {});
      tails.set(key, tail);
      return run;
    },
    size() {
      return tails.size;
    },
  };
};

module.exports = { createQueue };
