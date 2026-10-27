#!/usr/bin/env node
// Thin local client for the installed Z Code app-server. No model/API credentials are read here.
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { workerEnv } from './bridge.mjs';
import { zcodeDestination } from './destination.mjs';
import { createProgressTracker } from './zcode-progress.mjs';
import { effortEvidence } from './quality.mjs';
import { diagnoseZcodeFailure, parseZcodeCatalog, zcodeCatalogResult, zcodeControlRequest, zcodeError, zcodeRuntimeMetadata } from './zcode-catalog.mjs';

const catalogOnly = process.argv[2] === '--models';
const job = catalogOnly ? null : process.argv[2];
const state = catalogOnly ? {
  project: fs.realpathSync(process.argv[3]), mode: 'plan',
  entry: fs.realpathSync(process.env.ZCODE_WORKER_ENTRY || '/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs'),
} : JSON.parse(fs.readFileSync(job + '/state.json', 'utf8'));
const prompt = catalogOnly ? null : fs.readFileSync(job + '/prompt.md', 'utf8');
const progress = catalogOnly ? null : createProgressTracker(job);
const runtimeEnv = workerEnv(state.entry);
const runtime = zcodeRuntimeMetadata(runtimeEnv, state.entry);
const timings = [];
let stage = 'runtime_start';
const child = spawn(process.execPath, [state.entry, 'app-server', '--stdio', '--cwd', state.project], {
  cwd: state.project, env: runtimeEnv, stdio: ['pipe', 'pipe', 'pipe'],
});
process.once('SIGTERM', () => { progress?.close(); child.kill('SIGTERM'); process.exit(143); });
process.once('SIGINT', () => { progress?.close(); child.kill('SIGTERM'); process.exit(130); });
child.stderr.on('data', data => fs.writeSync(2, data));
let nextId = 0, terminalReason, sessionId, fatal;
const pending = new Map();
const notes = [];
const trace = catalogOnly ? null : fs.openSync(job + '/protocol-events.jsonl', 'a', 0o600);
const log = data => { if (trace !== null) fs.writeSync(trace, JSON.stringify({ at: new Date().toISOString(), ...data }) + '\n'); };
const send = data => child.stdin.write(JSON.stringify(data) + '\n');
const fail = error => {
  fatal = error;
  for (const p of pending.values()) { clearTimeout(p.timer); p.reject(error); }
  pending.clear();
};
function request(method, params, timeout = 30000) {
  if (fatal) return Promise.reject(fatal);
  stage = method;
  const id = ++nextId;
  const started = Date.now();
  return new Promise((resolve, reject) => {
    // timeout === null disables the internal timer: a running prompt is bounded
    // only by an explicit task budget or cancellation, not by a control-RPC limit.
    const finish = (status, value, callback) => {
      timings.push({ method, status, durationMs: Date.now() - started });
      callback(value);
    };
    const timer = timeout === null ? undefined : setTimeout(() => {
      pending.delete(id);
      finish('timeout', zcodeError('control_rpc_timeout', method, method + ' timed out; no prompt was replayed.',
        { retryable: ['session/read', 'session/usage', 'runtime/capabilities'].includes(method) }), reject);
    }, timeout);
    pending.set(id, { resolve: value => finish('ok', value, resolve), reject: error => finish('error', error, reject), timer });
    send({ id, method, params });
  });
}
child.on('error', fail);
child.on('exit', code => fail(new Error('Z Code app-server exited: ' + code)));
child.stdin.on('error', fail);
readline.createInterface({ input: child.stdout }).on('line', line => {
  try {
    const msg = JSON.parse(line);
    if (msg.method && msg.id !== undefined) {
      if (msg.method === 'session/requestRuntimePreferences') {
        send({ id: msg.id, result: { nativeSearchEnhancementsEnabled: false, memoryEnabled: false, askUserQuestionAutoResolutionEnabled: false } });
      } else if (msg.method === 'interaction/requestProviderRuntimeHeaders') {
        const error = zcodeError('native_account_bridge_required', 'native_authentication',
          'Z Code requires its native account service to authorize this request. Bridge cannot supply account headers or substitute a paid API provider.');
        log({ type: 'authentication_blocked', ...error.diagnostic });
        progress?.blocked(msg.method);
        send({ id: msg.id, error: { code: -32601, message: error.message } });
        fail(error);
      } else {
        // A worker cannot approve its own permission requests or answer on the user's behalf.
        notes.push('Host interaction required: ' + msg.method);
        log({ type: 'interaction_blocked', method: msg.method });
        progress?.blocked(msg.method);
        send({ id: msg.id, error: { code: -32601, message: 'This worker cannot authorize interactive requests. Return the blocker to the host.' } });
      }
    } else if (msg.id !== undefined) {
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id); if (p.timer) clearTimeout(p.timer);
      if (msg.error) p.reject(Object.assign(new Error(msg.error.message), { code: msg.error.code })); else p.resolve(msg.result);
    } else if (msg.method === 'session/event') {
      progress?.observe(msg.params || {});
    } else if (msg.method === 'state.updated') {
      const p = msg.params || {};
      log({ type: 'state', reason: p.reason, sessionId: p.sessionId });
      if (p.sessionId === sessionId) {
        progress?.state(p.reason);
        if (['prompt_completed', 'prompt_failed'].includes(p.reason)) terminalReason = p.reason;
      }
    }
  } catch (e) { fail(new Error('Invalid app-server response: ' + e.message)); }
});
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
function textOf(message) {
  if (typeof message.content === 'string') return message.content;
  const parts = message.parts || message.content || [];
  if (!Array.isArray(parts)) return '';
  return parts.filter(p => p.type === 'text').map(p => p.text || p.content || '').join('\n');
}
async function execute() {
  const tools = state.mode === 'plan' ? ['Read', 'Glob', 'Grep'] : ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash'];
  const collectSession = process.argv[3] === '--collect' ? process.argv[4] : null;
  const resumeSession = process.argv[3] === '--resume' ? process.argv[4] : null;
  const reopened = collectSession || resumeSession;
  let initial = await request(reopened ? 'session/resume' : 'session/create', {
    workspace: { workspacePath: state.project, workspaceKey: state.project },
    ...(reopened ? { sessionId: reopened } : { mode: state.mode, titleGenerationEnabled: false }),
    mcpServers: [], toolAllowlist: tools,
    offPeakToolEnabled: false, dynamicWorkflowEnabled: false,
  });
  sessionId = initial.session?.sessionId;
  if (!sessionId) throw new Error('app-server returned no session ID');
  log({ type: 'session_ready', sessionId, collectOnly: !!collectSession, resumed: !!resumeSession });
  progress?.bindSession(sessionId);
  stage = 'model_catalog';
  let catalog = parseZcodeCatalog(initial);
  if (!catalog.available.length) {
    // A single read permits runtimes that hydrate settings after session/create.
    // No configuration is rewritten and no inference is attempted.
    try {
      const refreshed = await zcodeControlRequest(request, 'session/read', { sessionId, messageLimit: 1 }, { timeoutMs: 3000 });
      initial = refreshed;
      catalog = parseZcodeCatalog(refreshed);
    } catch (error) {
      // Older runtimes may lack session/read during initialization. Preserve a
      // valid empty catalog but report the failed refresh in timing diagnostics.
      if (error.diagnostic?.code !== 'control_rpc_timeout' && error.code !== -32601) throw error;
      log({ type: 'catalog_refresh_unavailable', ...diagnoseZcodeFailure(error, 'session/read') });
    }
  }
  stage = 'model_catalog';
  const { available } = catalog;
  if (catalogOnly) {
    fs.writeSync(1, JSON.stringify(zcodeCatalogResult(catalog, runtime, timings)) + '\n');
    return;
  }
  if (!available.length) {
    const diagnosis = zcodeCatalogResult(catalog, runtime).diagnostics;
    throw zcodeError(diagnosis.possibleCause || diagnosis.code, diagnosis.stage, diagnosis.nextAction);
  }
  const matches = available.filter(x => x.ref.modelId.toLowerCase() === state.model.toLowerCase() && (!state.provider || x.ref.providerId === state.provider));
  const selected = matches.length === 1 ? matches[0] : null;
  if (!selected) throw zcodeError(matches.length > 1 ? 'ambiguous_provider' : 'requested_model_unavailable', stage,
    'Requested model is unavailable or provider is ambiguous: ' + state.model);
  if (!selected.reasoning?.levels?.some(x => x.value === state.effort)) throw zcodeError('unsupported_effort', stage, 'Unsupported reasoning effort: ' + state.effort);
  const selection = { ...selected.ref, options: { reasoningLevel: state.effort } };
  let runtimeConfirmed = null;
  if (collectSession) terminalReason = initial.session?.status === 'error' ? 'prompt_failed' : 'prompt_completed';
  else {
    if (state.destination && zcodeDestination(state.provider, workerEnv(state.entry)).endpoint !== state.destination.endpoint) throw new Error('Inference destination changed before sending the task; prepare again.');
    const acknowledged = await request('session/setModel', { sessionId, model: selection, persistAsWorkspaceLastUsed: false });
    const echoed = acknowledged.settings?.model?.current;
    if (echoed?.providerId === selection.providerId && echoed?.modelId === selection.modelId && typeof echoed.options?.reasoningLevel === 'string') runtimeConfirmed = echoed.options.reasoningLevel;
    log({ type: 'selected_model', sessionId, model: selection, providerLabel: selected.providerLabel });
    progress.selectModel(selection);
    // Without a deliveryKind subscription the app-server emits no session/event
    // notifications, even while the model is streaming and tools are running.
    try {
      const subscribed = await request('session/subscribe', { sessionId, deliveryKind: 'desktop-continuous', includeSnapshot: false });
      progress.monitoring('subscribed');
      for (const event of subscribed.events || []) progress.observe(event);
      log({ type: 'progress_subscribed', sessionId });
    } catch (e) {
      if (e.code !== -32601) throw e;
      progress.monitoring('unsupported');
      log({ type: 'progress_unavailable', reason: 'session_subscription_unsupported' });
    }
    // The prompt request stays open as long as the turn runs; the supervisor's
    // explicit task budget (or cancellation) bounds it, so no internal timer.
    await request('session/send', { sessionId, content: prompt, modelSelection: selection }, null);
    log({ type: 'send_acknowledged', resumed: !!resumeSession });
  }
  while (!terminalReason) {
    if (fatal) throw fatal;
    await pause(200);
  }
  log({ type: 'collecting_snapshot' });
  const snapshot = await zcodeControlRequest(request, 'session/read', { sessionId, messageLimit: 30 });
  log({ type: 'snapshot_collected', messages: snapshot.messages?.length });
  let usage = null;
  try { usage = await zcodeControlRequest(request, 'session/usage', { sessionId }); } catch (e) { log({ type: 'usage_unavailable', message: e.message }); }
  const assistant = (snapshot.messages || []).filter(m => (m.info?.role || m.role) === 'assistant');
  const response = assistant.map(textOf).filter(Boolean).at(-1) || '';
  const error = terminalReason === 'prompt_failed' || notes.length > 0;
  const result = { sessionId, response: response || notes.join('\n') || 'Worker returned without a final text response.',
    usage, model: selection, providerLabel: selected.providerLabel, authentication: runtime.authentication, timings,
    effortEvidence: effortEvidence(state, { parameter: 'session/send.modelSelection.options.reasoningLevel',
      supportedLevels: selected.reasoning.levels.map(x => x.value), runtimeConfirmed,
      confirmationSource: runtimeConfirmed ? 'session/setModel.settings.model.current' : null }),
    projection: { ...snapshot.projection, status: error || !response ? 'error' : snapshot.projection?.status || 'idle' }, notes };
  fs.writeFileSync(job + '/adapter-result.json', JSON.stringify(result), { mode: 0o600 });
  fs.writeSync(1, JSON.stringify(result) + '\n');
  log({ type: 'result_written' });
  progress.finish(error || !response);
}
try {
  await execute();
} catch (e) {
  progress?.finish(true);
  const diagnostic = { worker: 'zcode', ...diagnoseZcodeFailure(e, stage), authentication: runtime.authentication, timings };
  if (job) fs.writeFileSync(job + '/adapter-diagnostic.json', JSON.stringify(diagnostic), { mode: 0o600 });
  log({ type: 'adapter_error', message: e.message, diagnostic });
  fs.writeSync(2, 'Z Code protocol adapter: ' + JSON.stringify({ message: e.message, diagnostic }) + '\n');
  process.exitCode = 1;
} finally {
  progress?.close();
  if (sessionId && !fatal) {
    try { await request('session/close', { sessionId }, 5000); } catch (e) { log({ type: 'close_error', message: e.message }); }
  }
  for (const p of pending.values()) clearTimeout(p.timer);
  pending.clear(); child.stdin.end(); child.kill('SIGTERM');
  if (trace !== null) fs.closeSync(trace);
}
