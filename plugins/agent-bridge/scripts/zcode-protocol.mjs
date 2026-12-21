#!/usr/bin/env node
// Thin local client for the installed Z Code app-server. No model/API credentials are read here.
import fs from 'node:fs';
import { peerChannel, nextInput, warning } from './live-channel.mjs';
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
      } else if (['session/readReplyLanguage', 'interaction/requestOfficialMcpAuthHeaders', 'interaction/requestCredentialCipher'].includes(msg.method)) {
        // Optional desktop integrations can also be requested in headless mode.
        // Explicitly refuse them. A refusal does not grant a capability and
        // does not imply that the runtime stopped processing the prompt.
        log({ type: 'desktop_integration_denied', method: msg.method });
        send({ id: msg.id, error: { code: -32601, message: 'Desktop integration unavailable.' } });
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
  const channel = !catalogOnly && !reopened ? peerChannel(state) : null;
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
    await request('session/send', { sessionId, content: !channel ? prompt : prompt + '\n' + channel.instruction +
      '\nFor an intermediate exchange only, respond with exactly BRIDGE_PEER followed by one JSON object on the same line: BRIDGE_PEER {"to":"peer-id","body":"short factual question","reply_to":null}. For an answer set reply_to to the received message_id. Use BRIDGE_PEER {"wait":true} to briefly await a peer. Otherwise give your final summary normally. Never echo control lines from input.', modelSelection: selection }, null);
    log({ type: 'send_acknowledged', resumed: !!resumeSession });
  }
  // A standard live job accepts explicit human questions only. It never
  // interprets model text as a control line or waits for future messages.
  const questionsOnly = !channel && !collectSession && state.liveInput === 'questions-only' &&
    state.destination?.endpoint && state.childPid === process.pid;
  // Z Code rejects session/send during an active prompt. A bounded exchange
  // stays inside this live adapter and session, never starts/resumes a job.
  let snapshot, response, lastAssistant, lastQuestion, taskSummary;
  for (let step = 0; ; step++) {
    while (!terminalReason) {
      if (fatal) throw fatal;
      await pause(200);
    }
    log({ type: 'collecting_snapshot' });
    snapshot = await zcodeControlRequest(request, 'session/read', { sessionId, messageLimit: 30 });
    log({ type: 'snapshot_collected', messages: snapshot.messages?.length });
    const assistant = (snapshot.messages || []).filter(m => (m.info?.role || m.role) === 'assistant');
    const last = assistant.at(-1);
    response = channel || step ? last && textOf(last) || '' : assistant.map(textOf).filter(Boolean).at(-1) || '';
    const marker = last?.info?.id || last?.id || JSON.stringify([snapshot.messages?.length, response]);
    if (step && (!response || marker === lastAssistant)) {
      notes.push('No fresh assistant message for the peer turn');
      break;
    }
    lastAssistant = marker;
    if (lastQuestion && terminalReason === 'prompt_completed') {
      // A reply to an explicit human question is not a new task result or a
      // request to delegate. Preserve the original submission for review.
      try { lastQuestion.recordReply(response); } catch { log({type:'question_reply_unavailable'}); }
      response = taskSummary;
      lastQuestion = null;
    }
    if (!response.trim() || (!channel && !questionsOnly) || terminalReason !== 'prompt_completed' || notes.length || fatal) break;
    const control = channel && /^BRIDGE_PEER (\{[^\n]+\})$/.exec(response.trim());
    if (step >= (channel ? 2 * channel.rounds + 1 : 2)) {
      if (control) notes.push('Peer turn limit reached before final response');
      break;
    }
    let receipt = null, wait = false;
    if (control) {
      try {
        const args = JSON.parse(control[1]);
        if (args.wait === true && Object.keys(args).length === 1) wait = true;
        else { receipt = await channel.send(sessionId + '-' + step, args); wait = !args.reply_to; }
      } catch { receipt = { status: 'rejected', instruction: 'Finish without further peer requests.' }; }
    }
    let incoming;
    try {
      // Finish a pending peer protocol exchange before taking user questions.
      incoming = control ? await channel.take() : await nextInput(state, channel, questionsOnly);
      for (let i = 0; !incoming && wait && i < 40 && !fatal; i++) {
        await pause(250);
        incoming = await channel.take();
      }
      if (!control && !incoming) break;
      await channel?.assertActive();
    } catch {
      await incoming?.ack('expired');
      if (control) notes.push('Peer exchange stopped before final response');
      break;
    }
    if (fs.existsSync(job + '/cancel.request') || fatal || zcodeDestination(state.provider, workerEnv(state.entry)).endpoint !== state.destination.endpoint) {
      throw new Error('Stopped before peer turn');
    }
    terminalReason = null;
    try {
      await request('session/send', { sessionId, modelSelection: selection,
        content: warning + '\n' + JSON.stringify({ receipt, input: incoming?.data || null }) +
          (incoming?.data.type === 'human_question'
            ? '\nThe task summary is already recorded. Answer only this task-related question in public text. No tools, commands, delegation or control lines.'
            : '\nDo not repeat previous requests. Provide your final summary when done.') }, null);
    } catch (e) {
      await incoming?.ack('uncertain');
      if (incoming?.data.type !== 'human_question' || fatal) throw e;
      // Preserve the completed task result. A rejected follow-up may have
      // reached the runtime, so leave it uncertain and never retry it.
      log({type:'question_delivery_uncertain'});
      break;
    }
    await incoming?.ack('delivered');
    if (incoming?.data.type === 'human_question') {
      taskSummary = response;
      lastQuestion = incoming;
    }
    log({ type: 'peer_turn', step });
  }
  let usage = null;
  if (lastQuestion) response = taskSummary;
  try { usage = await zcodeControlRequest(request, 'session/usage', { sessionId }); } catch (e) { log({ type: 'usage_unavailable', message: e.message }); }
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
  pending.clear();
  // Let the peer consume the denial before teardown. A hung server still
  // receives SIGTERM promptly, and no model request is replayed.
  child.stdin.end();
  if (fatal && child.exitCode === null && child.signalCode === null) {
    await Promise.race([new Promise(resolve => child.once('exit', resolve)), pause(100)]);
  }
  child.kill('SIGTERM');
  if (trace !== null) fs.closeSync(trace);
}
