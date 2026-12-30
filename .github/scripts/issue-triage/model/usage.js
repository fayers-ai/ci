// Counts the model calls of one triage run with their tokens and cost. The Claude CLI and pi (--mode json) print usage next to the answer, and parseClaude and parsePi split the two.
const calls = [];

function parseClaude(stdout, env = {}) {
  const data = JSON.parse(stdout);
  if (data.is_error) throw new Error(`Claude failed: ${data.result}`);
  const u = data.usage;
  const usage = u && { input: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0), output: u.output_tokens || 0, cost: data.total_cost_usd ?? null, notional: Boolean(env.CLAUDE_CODE_OAUTH_TOKEN) };
  return { text: data.result, usage: usage || null };
}

function parsePi(stdout) {
  let message;
  for (const line of stdout.split('\n')) {
    if (!line.startsWith('{')) continue;
    const event = JSON.parse(line);
    if (event.type === 'message_end' && event.message?.role === 'assistant') message = event.message;
  }
  if (!message) throw new Error('pi gave no assistant message');
  const text = message.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  const u = message.usage;
  const usage = u && { input: (u.input || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0), output: u.output || 0, cost: u.cost?.total ?? null, notional: false };
  const result = { text, usage: usage || null };
  if (['error', 'aborted', 'length'].includes(message.stopReason)) result.error = `pi gave no full answer, ${message.stopReason}: ${message.errorMessage || 'no error message'}`;
  return result;
}

const record = (model, usage) => calls.push({ model, usage });
const count = () => calls.length;
const reset = () => { calls.length = 0; };

const money = (usage) => (usage?.cost == null ? 'unknown' : `$${usage.cost.toFixed(4)}${usage.notional ? ' (notional)' : ''}`);

function report() {
  const rows = calls.map((c, i) => `| ${i + 1} | ${c.model} | ${c.usage ? c.usage.input : 'unknown'} | ${c.usage ? c.usage.output : 'unknown'} | ${money(c.usage)} |`);
  return `${calls.length} model calls.\n\n| Call | Model | Input tokens | Output tokens | Cost |\n| --- | --- | --- | --- | --- |\n${rows.join('\n')}\n`;
}

function footer() {
  const known = calls.filter((c) => c.usage);
  const tokens = known.reduce((n, c) => n + c.usage.input + c.usage.output, 0);
  const costs = known.filter((c) => c.usage.cost != null);
  const cost = costs.reduce((n, c) => n + c.usage.cost, 0);
  const label = money({ cost, notional: costs.some((c) => c.usage.notional) });
  const unknown = calls.length - known.length;
  return `${calls.length} model calls, ${tokens} tokens, ${costs.length ? label : 'cost unknown'}${unknown ? `, usage unknown for ${unknown}` : ''}`;
}

module.exports = { parseClaude, parsePi, record, reset, count, report, footer };
