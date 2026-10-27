// Ask Codex to resolve its own configuration. Never read auth files or persist
// configuration/account responses; return only the routing metadata we need.
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { entryFor } from './workers.mjs';

export function workerConfigOverrides(config) {
  const overrides = { 'features.multi_agent': false, 'hooks.enabled': false, web_search: 'disabled' };
  const omitNull = value => Array.isArray(value) ? value.filter(v => v !== null).map(omitNull)
    : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).filter(([, v]) => v !== null).map(([k, v]) => [k, omitNull(v)])) : value;
  // Pass complete tables. RPC config keys split on dots without TOML quote
  // parsing, so quoting names would create extra invalid MCP server entries.
  for (const section of ['mcp_servers', 'plugins', 'apps']) overrides[section] = Object.fromEntries(
    Object.entries(config[section] || {}).map(([name, value]) => [name, { ...omitNull(value), enabled: false }]));
  overrides.apps._default = { ...overrides.apps._default, enabled: false };
  return overrides;
}

export function routingFromConfig(config, account, env = process.env, requestedProvider) {
  const provider = config.model_provider || 'openai';
  if (requestedProvider && requestedProvider !== provider) throw new Error('Selected Codex provider is not the active default; refresh discovery.');
  const configured = config.model_providers?.[provider] || {};
  let base = configured.base_url;
  if (!base && provider === 'openai') {
    base = config.openai_base_url || env.OPENAI_BASE_URL;
    if (!base && account?.type === 'chatgpt') {
      // Codex's effective ChatGPT service base already includes backend-api.
      const service = config.chatgpt_base_url || 'https://chatgpt.com/backend-api';
      base = service.replace(/\/+$/, '').endsWith('/codex') ? service : service.replace(/\/+$/, '') + '/codex';
    } else if (!base && account?.type === 'apiKey') base = 'https://api.openai.com/v1';
  }
  if (!base) throw new Error('Cannot resolve the selected Codex inference destination from its effective configuration and login mode.');
  return { provider, base, authMode: provider === 'openai' || configured.requires_openai_auth === true ? account?.type || null : 'provider_config' };
}

function configurationFailure(code, stage, kind = 'startup', retryable = false) {
  const reason = kind === 'timeout' ? 'timed out' : 'failed';
  return Object.assign(new Error(`Codex configuration ${stage} ${reason} (${code}); inspect the local runtime.`), {
    failure: { kind, code, stage, retryable },
  });
}

const running = child => !!child.pid && child.exitCode === null && child.signalCode === null;
async function stopConfigurationProcess(child, lines, pending, deadline, shutdownTimeoutMs) {
  for (const request of pending.values()) clearTimeout(request.timer);
  pending.clear();
  lines.close();
  child.stdin.destroy();
  if (!running(child)) return true;
  const waitForExit = ms => new Promise(resolve => {
    if (!running(child)) return resolve();
    const finish = () => { clearTimeout(timer); child.off('exit', finish); resolve(); };
    const timer = setTimeout(finish, Math.max(0, ms));
    child.once('exit', finish);
  });
  child.kill('SIGTERM');
  await waitForExit(Math.min(shutdownTimeoutMs, Math.max(0, deadline - Date.now()) / 2));
  if (running(child)) {
    child.kill('SIGKILL');
    await waitForExit(Math.min(shutdownTimeoutMs, Math.max(0, deadline - Date.now())));
  }
  return !running(child);
}

async function configurationAttempt(project, env, { attempt, deadline, workDeadline, rpcTimeoutMs, shutdownTimeoutMs, timings }) {
  const entry = env.CODEX_WORKER_ENTRY || entryFor('codex');
  const script = /\.(?:m?js|cjs)$/.test(entry);
  const child = spawn(script ? process.execPath : entry, [...(script ? [entry] : []), 'app-server'], {
    cwd: project, env: { ...env, NO_COLOR: '1' }, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const pending = new Map(); let nextId = 0, fatal, stage = 'initialize', closing = false;
  const fail = code => {
    if (closing) return;
    fatal = configurationFailure(code, stage);
    for (const p of pending.values()) { clearTimeout(p.timer); p.reject(fatal); }
    pending.clear();
  };
  child.on('error', () => fail('codex_configuration_spawn_failed'));
  child.on('exit', () => fail('codex_configuration_runtime_exited'));
  child.stdin.on('error', () => fail('codex_configuration_transport_failed'));
  const lines = readline.createInterface({ input: child.stdout });
  lines.on('error', () => fail('codex_configuration_transport_failed'));
  lines.on('line', line => {
    let msg; try { msg = JSON.parse(line); } catch { fail('codex_configuration_protocol_invalid'); return; }
    if (!msg || typeof msg !== 'object') { fail('codex_configuration_protocol_invalid'); return; }
    if (msg.method && msg.id !== undefined) { fail('codex_configuration_interaction_required'); return; }
    const p = pending.get(msg.id); if (!p) return;
    if (!Object.hasOwn(msg, 'result') && !Object.hasOwn(msg, 'error')) {
      fail('codex_configuration_protocol_invalid'); return;
    }
    clearTimeout(p.timer); pending.delete(msg.id);
    // Do not include provider error payloads: they may contain configuration or
    // account values. Stage and a stable code are enough for safe diagnostics.
    msg.error ? p.reject(configurationFailure('codex_configuration_rpc_failed', p.stage)) : p.resolve(msg.result);
  });
  const request = (method, params) => new Promise((resolve, reject) => {
    if (fatal) return reject(fatal);
    stage = method;
    const started = Date.now();
    const remaining = workDeadline - started;
    if (remaining <= 0) return reject(configurationFailure('codex_configuration_budget_exhausted', method, 'timeout'));
    const id = ++nextId;
    const record = (status, value, callback) => {
      timings.push({ attempt, stage: method, status, durationMs: Date.now() - started });
      callback(value);
    };
    const timer = setTimeout(() => {
      pending.delete(id);
      const retryable = ['config/read', 'account/read'].includes(method);
      record('timeout', configurationFailure('codex_configuration_rpc_timeout', method, 'timeout', retryable), reject);
    }, Math.min(rpcTimeoutMs, remaining));
    pending.set(id, { stage: method, timer,
      resolve: value => record('ok', value, resolve),
      reject: error => record('failed', error, reject) });
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
  });
  try {
    await request('initialize', { clientInfo: { name: 'agent-bridge-preflight', version: JSON.parse(fs.readFileSync(new URL('../plugin.json', import.meta.url), 'utf8')).version } });
    child.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n');
    const configuration = await request('config/read', { cwd: project, includeLayers: false });
    if (!configuration?.config || typeof configuration.config !== 'object' || Array.isArray(configuration.config)) {
      throw configurationFailure('codex_configuration_protocol_invalid', 'config/read');
    }
    const { config } = configuration;
    const login = await request('account/read', { refreshToken: false });
    if (!login || !Object.hasOwn(login, 'account') || (login.account !== null && (typeof login.account !== 'object'
      || Array.isArray(login.account) || typeof login.account.type !== 'string'))) {
      throw configurationFailure('codex_configuration_protocol_invalid', 'account/read');
    }
    const { account } = login;
    return { config, account: account ? { type: account.type } : null };
  } finally {
    closing = true;
    const stopped = await stopConfigurationProcess(child, lines, pending, deadline, shutdownTimeoutMs);
    if (!stopped) throw configurationFailure('codex_configuration_cleanup_failed', 'shutdown');
  }
}

// Optional timing controls are useful to exercise timeout recovery without
// slowing tests. The normal two-argument API and routing result are unchanged.
export async function readCodexConfiguration(project, env = process.env, options = {}) {
  const positive = (value, fallback, maximum) => Math.min(Number.isFinite(value) && value > 0 ? value : fallback, maximum);
  const totalTimeoutMs = positive(options.totalTimeoutMs, 25000, 25000);
  const rpcTimeoutMs = positive(options.rpcTimeoutMs, 10000, totalTimeoutMs);
  const shutdownTimeoutMs = positive(options.shutdownTimeoutMs, 250, totalTimeoutMs / 4);
  const deadline = Date.now() + totalTimeoutMs;
  const workDeadline = deadline - 2 * shutdownTimeoutMs;
  const timings = [];
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const result = await configurationAttempt(project, env,
        { attempt, deadline, workDeadline, rpcTimeoutMs, shutdownTimeoutMs, timings });
      return { ...result, timings };
    } catch (error) {
      const safe = error.failure ? error : configurationFailure('codex_configuration_startup_failed', 'initialize');
      safe.timings = [...timings];
      if (attempt === 1 && safe.failure.kind === 'timeout'
        && ['config/read', 'account/read'].includes(safe.failure.stage)
        && safe.failure.retryable && Date.now() < workDeadline) continue;
      // The bounded recovery has finished. Callers must not turn this diagnostic
      // into an unbounded retry loop or switch accounts/providers automatically.
      safe.failure = { ...safe.failure, retryable: false };
      throw safe;
    }
  }
}
