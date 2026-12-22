/** The repo variable that cuts a repo over to the receiver, as it also stands the Actions automation down. */
const VARIABLE = 'BOT_AUTOMATION';
const TTL_MS = 60_000;

/**
 * Whether a repo has cut over to the receiver, from `read`. Each answer is kept for `ttlMs`, so a burst of events reads
 * the variable once, and calls during a read share it. A failed read falls back to the last answer, else fails.
 */
const createSwitch = ({ read, now = Date.now, ttlMs = TTL_MS }) => {
  const cache = new Map();
  const reading = new Map();
  const refresh = async (key, fullName) => {
    try {
      const live = await read(fullName);
      cache.set(key, { live, at: now() });
      return live;
    } finally {
      reading.delete(key);
    }
  };
  return async (fullName) => {
    const key = fullName.toLowerCase();
    const hit = cache.get(key);
    if (hit && now() - hit.at < ttlMs) return hit.live;
    if (!reading.has(key)) reading.set(key, refresh(key, fullName));
    try {
      return await reading.get(key);
    } catch (error) {
      if (hit) return hit.live;
      throw error;
    }
  };
};

/** Reads the repo's BOT_AUTOMATION variable with the client `clientFor` gives for it, true when the workflows read it as true. A missing variable is false. */
const readVariable = (clientFor) => async (fullName) => {
  const [owner, repo] = fullName.split('/');
  try {
    const { data } = await (await clientFor(fullName)).rest.actions.getRepoVariable({ owner, repo, name: VARIABLE });
    // As the workflows' `vars.BOT_AUTOMATION != 'true'`: GitHub compares strings ignoring case, and trims nothing.
    return data.value.toLowerCase() === 'true';
  } catch (error) {
    if (error.status === 404) return false;
    throw error;
  }
};

module.exports = { VARIABLE, createSwitch, readVariable };
