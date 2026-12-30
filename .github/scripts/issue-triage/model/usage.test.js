const test = require('node:test');
const assert = require('node:assert/strict');
const { parseClaude, parsePi, record, reset, report, footer } = require('./usage.js');

test('Claude JSON output gives the text, tokens and a notional cost under the subscription token', () => {
  const out = JSON.stringify({ is_error: false, result: 'hi', total_cost_usd: 0.5, usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 2, cache_creation_input_tokens: 3 } });
  const { text, usage } = parseClaude(out, { CLAUDE_CODE_OAUTH_TOKEN: 't' });
  assert.equal(text, 'hi');
  assert.deepEqual(usage, { input: 15, output: 5, cost: 0.5, notional: true });
  assert.throws(() => parseClaude(JSON.stringify({ is_error: true, result: 'bad' }), {}), /bad/);
});

test('pi JSON events give the final assistant text and usage, or unknown usage when absent', () => {
  const end = (message) => JSON.stringify({ type: 'message_end', message });
  const out = [end({ role: 'user', content: 'q' }), end({ role: 'assistant', content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }], usage: { input: 7, output: 2, cacheRead: 1, cacheWrite: 0, cost: { total: 0.01 } } })].join('\n');
  assert.deepEqual(parsePi(out), { text: 'ab', usage: { input: 8, output: 2, cost: 0.01, notional: false } });
  assert.equal(parsePi(end({ role: 'assistant', content: [{ type: 'text', text: 'x' }] })).usage, null);
});

test('pi JSON events that end in an error, or at the output limit give the cause', () => {
  const parse = (message) => parsePi(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [], ...message } })).error;
  assert.match(parse({ stopReason: 'error', errorMessage: '429 rate limited' }), /error: 429 rate limited/);
  assert.match(parse({ stopReason: 'length', content: [{ type: 'text', text: 'half' }] }), /length/);
  assert.equal(parse({ stopReason: 'stop' }), undefined);
});

test('the report lists each call and totals, with notional and unknown marked', () => {
  reset();
  record('claude', { input: 15, output: 5, cost: 0.5, notional: true });
  record('m/free', null);
  const md = report();
  assert.match(md, /2 model calls/);
  assert.match(md, /\| 1 \| claude \| 15 \| 5 \| \$0\.5000 \(notional\) \|/);
  assert.match(md, /\| 2 \| m\/free \| unknown \| unknown \| unknown \|/);
  assert.match(footer(), /2 model calls, 20 tokens, \$0\.5000 \(notional\)/);
  reset();
  assert.match(footer(), /0 model calls/);
});
