const test = require('node:test');
const assert = require('node:assert/strict');
const { createSwitch, readVariable } = require('./switch.js');

test('createSwitch keeps each repo answer for the TTL and falls back to it when a read fails', async () => {
  let clock = 0;
  const answers = [true, new Error('boom'), false];
  const reads = [];
  const isLive = createSwitch({
    now: () => clock,
    ttlMs: 100,
    read: async (name) => {
      reads.push(name);
      const answer = answers.shift();
      if (answer instanceof Error) throw answer;
      return answer;
    },
  });
  assert.equal(await isLive('O/R'), true);
  assert.equal(await isLive('o/r'), true);
  clock = 150;
  assert.equal(await isLive('o/r'), true);
  assert.equal(await isLive('o/r'), false);
  assert.deepEqual(reads, ['O/R', 'o/r', 'o/r']);
  const failing = createSwitch({ read: async () => Promise.reject(new Error('no answer yet')) });
  await assert.rejects(failing('o/r'), /no answer yet/);
});

test('createSwitch shares one read between the calls made during it', async () => {
  let reads = 0;
  const isLive = createSwitch({
    read: async () => {
      reads += 1;
      return true;
    },
  });
  assert.deepEqual(await Promise.all([isLive('o/r'), isLive('O/R')]), [true, true]);
  assert.equal(reads, 1);
});

test('readVariable is true only for a true BOT_AUTOMATION variable, and false when it is missing', async () => {
  const client = (result) => async () => ({
    rest: {
      actions: {
        getRepoVariable: async (args) => {
          assert.deepEqual(args, { owner: 'o', repo: 'r', name: 'BOT_AUTOMATION' });
          if (result instanceof Error) throw result;
          return { data: { value: result } };
        },
      },
    },
  });
  assert.equal(await readVariable(client('True'))('o/r'), true);
  assert.equal(await readVariable(client(' true '))('o/r'), false);
  assert.equal(await readVariable(client('false'))('o/r'), false);
  assert.equal(await readVariable(client(Object.assign(new Error('Not Found'), { status: 404 })))('o/r'), false);
  await assert.rejects(readVariable(client(Object.assign(new Error('Forbidden'), { status: 403 })))('o/r'), /Forbidden/);
});
