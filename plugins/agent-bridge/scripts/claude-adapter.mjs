#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { entryFor } from './workers.mjs';
import { createProgressTracker } from './zcode-progress.mjs';
import { effortEvidence } from './quality.mjs';
import { configuredClaude, claudeAuthentication, nativeClaudeEnv } from './claude-config.mjs';
import { classifyFailure } from './worker-recovery.mjs';
export { configuredClaude } from './claude-config.mjs';

export async function catalog(config) {
  const authentication = await claudeAuthentication(config);
  if (config.authMode === 'native') return {
    worker: 'claude', runtime: 'Claude Code', provider: config.provider, authentication,
    catalogSource: 'native-cli-aliases', catalogStatus: 'entitlement_unverified',
    models: config.configuredModels.map(model => ({ provider_id: config.provider, model,
      reasoning_levels: ['provider-default', 'low', 'medium', 'high', 'max'] })),
    note: 'CLI model aliases and supported effort flags, not account entitlement proof. Native login is reused without exporting credentials. The runtime resolves aliases; a successful inference is required to verify access.',
  };
  let models = config.configuredModels, source = 'local-config', catalogStatus = null;
  try {
    const response = await fetch(config.base + '/v1/models', {
      headers: { Authorization: 'Bearer ' + config.secret, 'x-api-key': config.secret, 'anthropic-version': '2023-06-01' },
      signal: AbortSignal.timeout(10000), redirect: 'error',
    });
    catalogStatus = response.status;
    if (response.ok) {
      const body = await response.json();
      const remote = (Array.isArray(body.data) ? body.data : []).map(x => x.id).filter(x => typeof x === 'string');
      if (remote.length) { models = remote; source = 'provider-catalog'; }
    }
  } catch { catalogStatus = 'unavailable'; }
  return { worker: 'claude', runtime: 'Claude Code', provider: config.provider, authentication, catalogSource: source, catalogStatus,
    models: models.map(model => ({ provider_id: config.provider, model,
      reasoning_levels: /glm-5\.3/i.test(model) ? ['low', 'high', 'max'] : ['provider-default'] })),
    effortTransport: 'Explicit levels use output_config.effort; provider-default leaves unverified older-model controls at the provider default.',
    note: 'Model IDs are discovered without inference. Local-config entries are not proof of account entitlement. This runs a new Claude Code session, not an existing Desktop conversation.' };
}

export function claudeInvocation(state, config, prompt) {
  const tools = state.mode === 'plan' ? 'Read,Glob,Grep' : 'Read,Glob,Grep,Edit,Write';
  let env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(ANTHROPIC_|CLAUDE_CODE_|CLAUDE_CONFIG_DIR$|MAX_THINKING_TOKENS$)/.test(key)) delete env[key];
  Object.assign(env, { ANTHROPIC_BASE_URL: config.base, ANTHROPIC_API_KEY: config.secret, ANTHROPIC_AUTH_TOKEN: config.secret,
    ANTHROPIC_MODEL: state.model, ANTHROPIC_DEFAULT_HAIKU_MODEL: state.model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: state.model, ANTHROPIC_DEFAULT_OPUS_MODEL: state.model,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    CLAUDE_CONFIG_DIR: state.resume?.runtimeProfile || path.join(state.job, 'claude-runtime'), NO_COLOR: '1',
  });
  if (state.effort !== 'provider-default') Object.assign(env, {
    CLAUDE_CODE_ALWAYS_ENABLE_EFFORT: '1', CLAUDE_CODE_EFFORT_LEVEL: state.effort,
    ANTHROPIC_CUSTOM_MODEL_OPTION: state.model,
    ANTHROPIC_CUSTOM_MODEL_OPTION_SUPPORTED_CAPABILITIES: 'effort,max_effort,thinking',
  });
  // --bare explicitly disables OAuth/keychain reads in Claude Code. Native
  // sessions retain the native profile while disabling hooks, MCP and skills.
  if (config.authMode === 'native') env = nativeClaudeEnv(config);
  const args = [...(config.authMode === 'native' ? [] : ['--bare']), '--print', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    '--setting-sources', '', '--settings', JSON.stringify({ disableAllHooks: true, autoMemoryEnabled: false }),
    '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--disable-slash-commands', '--no-chrome',
    '--model', state.model, ...(state.effort === 'provider-default' ? [] : ['--effort', state.effort]),
    '--permission-mode', 'dontAsk', '--tools', tools, '--allowedTools', tools,
    '--append-system-prompt', prompt];
  if (state.resume?.mode === 'native') args.push('--resume', state.resume.sessionId);
  return { args, env };
}

async function main() {
  const config = configuredClaude();
  const redact = value => config.secret ? value.split(config.secret).join('[redacted]') : value;
  if (process.argv[2] !== '--models') {
    const state = JSON.parse(fs.readFileSync(path.join(process.argv[2], 'state.json'), 'utf8'));
    if (state.destination && (state.destination.provider !== config.provider || state.destination.endpoint !== new URL(config.base).href.replace(/\/$/, '') || (state.destination.authMode && state.destination.authMode !== config.authMode))) throw new Error('Inference destination or authentication changed before Claude startup; prepare again.');
  }
  const available = await catalog(config);
  if (process.argv[2] === '--models') { fs.writeSync(1, JSON.stringify(available) + '\n'); return; }
  const job = process.argv[2];
  const state = JSON.parse(fs.readFileSync(path.join(job, 'state.json'), 'utf8'));
  const selected = available.models.find(x => x.provider_id === state.provider && x.model === state.model);
  if (!selected || !selected.reasoning_levels.includes(state.effort)) throw new Error('Claude model/provider/effort is unavailable; refresh list_models.');
  const prompt = fs.readFileSync(path.join(job, 'prompt.md'), 'utf8');
  const { args, env } = claudeInvocation(state, config, prompt);
  if (config.authMode !== 'native') fs.mkdirSync(env.CLAUDE_CONFIG_DIR, { recursive: true, mode: 0o700 });
  const entry = state.entry || entryFor('claude');
  const progress = createProgressTracker(job, { source: 'claude-cli', worker: 'claude' });
  const child = spawn(/\.(?:m?js|cjs)$/.test(entry) ? process.execPath : entry,
    /\.(?:m?js|cjs)$/.test(entry) ? [entry, ...args] : args,
    { cwd: state.project, env, stdio: ['pipe', 'pipe', 'pipe'] });
  process.once('SIGTERM', () => { child.kill('SIGTERM'); progress.finish(true); progress.close(); process.exit(143); });
  progress.monitoring('unsupported');
  progress.phase('waiting_for_model');
  progress.activity('process_started');
  let buffer = '', stderr = '', raw, parseError, runtimeFailure;
  const observe = message => {
    if (message.type === 'assistant' && typeof message.error === 'string') {
      const classified = classifyFailure({ error: message.error });
      if (classified.kind !== 'unknown') runtimeFailure = classified;
    }
    if (message.session_id && progress.snapshot().sessionId !== message.session_id) progress.bindSession(message.session_id);
    if (message.type && progress.snapshot().monitoring !== 'subscribed') progress.monitoring('subscribed');
    if (message.type === 'result' || (!message.type && Object.hasOwn(message, 'result'))) { raw = message; return; }
    const event = message.event || {};
    if (message.type === 'stream_event') {
      const block = event.content_block;
      if (event.type === 'content_block_start' && block?.type === 'tool_use') progress.toolStarted(block.id, block.name);
      if (event.delta?.type === 'text_delta') progress.streaming('response', event.delta.text?.length || 0);
      if (event.delta?.type === 'thinking_delta') progress.streaming('reasoning', event.delta.thinking?.length || 0);
    }
    for (const block of message.message?.content || []) {
      if (block.type === 'tool_use') progress.toolStarted(block.id, block.name);
      if (block.type === 'tool_result') progress.toolFinished(block.tool_use_id, undefined, !!block.is_error);
    }
  };
  const consume = line => {
    if (!line.trim()) return;
    try { observe(JSON.parse(line)); } catch { parseError = new Error('Claude returned an invalid event stream.'); child.kill('SIGTERM'); }
  };
  child.stdout.on('data', data => {
    buffer += data;
    let at; while ((at = buffer.indexOf('\n')) >= 0) { consume(buffer.slice(0, at)); buffer = buffer.slice(at + 1); }
    if (buffer.length > 16 * 1024 * 1024) { parseError = new Error('Claude event exceeded the output limit.'); child.kill('SIGTERM'); }
  });
  child.stderr.on('data', data => { stderr = (stderr + data).slice(-12000); });
  child.stdin.on('error', () => {});
  child.stdin.end('Complete the assigned task:\n\n' + fs.readFileSync(path.join(job, 'task.md'), 'utf8'));
  const exitCode = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  if (stderr) fs.writeSync(2, redact(stderr).slice(-12000));
  consume(buffer);
  if (parseError || !raw) { progress.finish(true); progress.close(); throw parseError || new Error('Claude returned no valid result event; inspect local stderr.log.'); }
  if (raw.session_id) progress.bindSession(raw.session_id);
  const notes = [];
  if (exitCode !== 0 || raw.is_error) notes.push('Claude failed: ' + (raw.subtype || 'nonzero exit'));
  if (raw.permission_denials?.length) {
    notes.push('Claude denied ' + raw.permission_denials.length + ' tool request(s); the host must handle the blocked actions.');
    progress.blocked('permission_denials');
  }
  const actualModels = Object.keys(raw.modelUsage || {});
  if (!(config.authMode === 'native' && ['sonnet', 'opus'].includes(state.model)) && actualModels.some(x => x.toLowerCase() !== state.model.toLowerCase())) notes.push('Claude reported a different model: ' + actualModels.join(', '));
  const response = typeof raw.result === 'string' && raw.result.trim() ? raw.result : '';
  if (!response) notes.push('Claude returned no final text.');
  const result = { jobId: state.id, worker: 'claude', sessionId: raw.session_id || state.id,
    response: redact(response || notes.join('; ')), notes,
    authentication: available.authentication, resolvedModels: actualModels,
    failure: (exitCode !== 0 || raw.is_error) ? runtimeFailure || classifyFailure(raw) : null,
    model: { providerId: state.provider, modelId: state.model, options: { reasoningLevel: state.effort } },
    effortEvidence: effortEvidence(state, { parameter: '--effort / CLAUDE_CODE_EFFORT_LEVEL', supportedLevels: selected.reasoning_levels }),
    providerLabel: 'Claude Code / configured ' + config.provider,
    usage: raw.usage ? { inputTokens: raw.usage.input_tokens, outputTokens: raw.usage.output_tokens,
      cacheReadTokens: raw.usage.cache_read_input_tokens, cacheCreationTokens: raw.usage.cache_creation_input_tokens,
      modelUsage: Object.fromEntries(Object.entries(raw.modelUsage || {}).map(([model, x]) => [model, {
        inputTokens: x.inputTokens, outputTokens: x.outputTokens, cacheReadTokens: x.cacheReadInputTokens,
        cacheCreationTokens: x.cacheCreationInputTokens,
      }])), turns: raw.num_turns } : null,
    projection: { status: notes.length ? 'error' : 'idle' } };
  fs.writeFileSync(path.join(job, 'adapter-result.json'), JSON.stringify(result), { mode: 0o600 });
  progress.finish(notes.length > 0);
  progress.close();
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(e => {
    const job = process.argv[2];
    if (job && job !== '--models' && fs.existsSync(path.join(job, 'state.json'))) {
      fs.writeFileSync(path.join(job, 'adapter-diagnostic.json'), JSON.stringify(e.failure || classifyFailure(e)), { mode: 0o600 });
    }
    fs.writeSync(2, 'Claude adapter: ' + e.message + '\n'); process.exitCode = 1;
  });
}
