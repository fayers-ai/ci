// Runs one model call through the Claude Code CLI or pi and records its usage.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SYSTEM_PROMPT } = require('./prompts.js');
const { parseClaude, parsePi, record } = require('./usage.js');

// OpenRouter Broadcast groups requests by the trace fields: one trace per run, one span per model.
function piModelsConfig(model, env, extra = {}) {
  const trace = { ...(env.GITHUB_RUN_ID && { trace_id: env.GITHUB_RUN_ID }), span_name: model };
  return { providers: { openrouter: { ...extra, models: [{ id: model, api: 'openai-completions', maxTokens: MAX_OUTPUT_TOKENS, samplingParams: { trace } }] } } };
}

const RETRY_DELAY_MS = 20000;
const MAX_OUTPUT_TOKENS = 16384;
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// Pi's own retries are off so one failed request cannot spend the daily limit several times. A 429 comes from a shared upstream pool, so askPi retries it once after a short delay.
function askPi(model, prompt, env = process.env, { exec = execFileSync, sleep = sleepSync, system = SYSTEM_PROMPT } = {}) {
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-triage-'));
  fs.writeFileSync(path.join(agentDir, 'settings.json'), JSON.stringify({ retry: { enabled: false } }));
  // The built-in output limit of openrouter/free is 4096 tokens, too few for a summary.
  const override = { maxTokens: MAX_OUTPUT_TOKENS };
  fs.writeFileSync(path.join(agentDir, 'models.json'),
    JSON.stringify(piModelsConfig(model, env, { modelOverrides: { [model]: override, 'openrouter/free': override } })));
  const run = () => exec(
    'pi',
    ['--print', '--mode', 'json', '--no-session', '--no-tools', '--no-extensions', '--no-skills', '--no-prompt-templates',
      '--no-context-files', '--no-mcp', '--provider', 'openrouter', '--model', model, '--thinking', 'off', '--system-prompt', system],
    { input: prompt, encoding: 'utf8', env: { ...env, PI_CODING_AGENT_DIR: agentDir }, maxBuffer: 16 * 1024 * 1024 },
  );
  try {
    try {
      return finish(model, run());
    } catch (error) {
      if (!/\b429\b/.test(`${error.message} ${error.stdout || ''} ${error.stderr || ''}`)) throw error;
      sleep(RETRY_DELAY_MS);
      return finish(model, run());
    }
  } finally {
    fs.rmSync(agentDir, { recursive: true });
  }
}

function finish(model, stdout) {
  const { text, usage, error } = parsePi(stdout);
  record(model, usage);
  if (error) throw new Error(error);
  return text;
}

const CLAUDE_MODEL = 'claude';

// Claude Code is the only app that may use a subscription token, so the request goes through its CLI, with no tools.
function askClaude(prompt, env = process.env, { exec = execFileSync, system = SYSTEM_PROMPT } = {}) {
  const stdout = exec('claude', ['--print', '--output-format', 'json', '--tools', '', '--system-prompt', system],
    { input: prompt, encoding: 'utf8', env, maxBuffer: 16 * 1024 * 1024 });
  const { text, usage } = parseClaude(stdout, env);
  record(CLAUDE_MODEL, usage);
  return text;
}

function askModel(model, prompt, env = process.env, { claude = askClaude, pi = askPi, system = SYSTEM_PROMPT } = {}) {
  return model === CLAUDE_MODEL ? claude(prompt, env, { system }) : pi(model, prompt, env, { system });
}

function triageModels(env) {
  return [env.CLAUDE_CODE_OAUTH_TOKEN && CLAUDE_MODEL, env.TRIAGE_MODEL, env.TRIAGE_FALLBACK_MODEL].filter(Boolean);
}

module.exports = { askClaude, askModel, triageModels, askPi, piModelsConfig };
