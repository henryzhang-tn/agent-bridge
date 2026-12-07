#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { configuredAntigravity } from './destination.mjs';
import { antigravityCatalog, antigravityDiagnostic, antigravityError, antigravityRouteFromLog,
  createAntigravityRuntime, validateAntigravityModel, validateAntigravitySelection } from './antigravity-runtime.mjs';
import { createProgressTracker } from './zcode-progress.mjs';
import { effortEvidence } from './quality.mjs';
import { classifyFailure } from './worker-recovery.mjs';

const MAX_EVENT_SIZE = 16 * 1024 * 1024;
const sessionPattern = /^[A-Za-z0-9_.:-]{1,200}$/;
const effortPattern = /-(low|medium|high|xhigh|max)$/;
const customizationFolders = ['.agents', '.agent', '_agents', '_agent'];
const resultStatuses = new Set(['SUCCESS', 'ERROR', 'CANCELED', 'INTERRUPTED', 'INVALID', 'WAITING', 'RUNNING']);
const permissionDenied = /(?:permission\s+(?:was\s+)?denied|permission\s+check\s+failed|requires?\s+(?:permission|approval)|approval\s+required|not\s+(?:allowed|approved)\s+in\s+headless)/i;

function verifyWorkspace(project) {
  // A workspace hook can execute outside of the tools covered by CLI deny rules.
  // Custom plugin and MCP discovery can also start processes in the workspace.
  for (let directory = project; ; directory = path.dirname(directory)) {
    const customization = customizationFolders.some(folder => ['hooks.json', 'plugins', 'plugins.json', 'mcp_config.json']
      .some(name => fs.existsSync(path.join(directory, folder, name))));
    if (customization || fs.existsSync(path.join(directory, '.gemini', 'config.json'))) {
      throw new Error('Antigravity requires a workspace without automatic hooks, plugins, MCP servers or customization redirects.');
    }
    if (fs.existsSync(path.join(directory, '.git')) || path.dirname(directory) === directory) break;
  }
}

function reportedUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const fields = { input_tokens: 'inputTokens', output_tokens: 'outputTokens', thinking_tokens: 'reasoningTokens',
    cache_read_tokens: 'cacheReadTokens', total_tokens: 'totalTokens' };
  return Object.fromEntries(Object.entries(fields).filter(([key]) => Number.isSafeInteger(usage[key]) && usage[key] >= 0)
    .map(([key, name]) => [name, usage[key]]));
}

async function executeTask(runtime, job, state, config, selected, progress, signal) {
  const card = fs.readFileSync(path.join(job, 'task.md'), 'utf8');
  const native = config.authMode === 'google-account';
  const prompt = native ? 'Respond to this text-only request without tools or project access.\n\n' + card
    : fs.readFileSync(path.join(job, 'prompt.md'), 'utf8') + '\n\nAssigned task:\n' + card;
  const log = path.join(runtime.env.TMPDIR, 'agy.log');
  const args = [...runtime.prefix, '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--disable-slash-commands', '--model', state.model, '--mode', state.mode === 'plan' ? 'plan' : 'accept-edits',
    '--sandbox', '--log-file', log];
  if (state.timeout != null) args.push('--print-timeout', String(state.timeout) + 's');
  const child = spawn(runtime.command, args, { cwd: runtime.cwd, env: runtime.env, stdio: ['pipe', 'pipe', 'pipe'], signal });
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  let buffer = '', sessionId, result, parseError, softDenial = false;
  let stderrTail = '';
  const consume = line => {
    if (!line.trim() || parseError) return;
    try {
      if (Buffer.byteLength(line) > MAX_EVENT_SIZE || result) throw new Error('Invalid stream framing');
      const event = JSON.parse(line);
      if (event?.event === 'init') {
        if (sessionId || !sessionPattern.test(event.conversation_id || '') ||
            event.init?.model !== state.model || event.init?.permission_mode !== runtime.permissionMode ||
            fs.realpathSync(event.init.cwd) !== runtime.cwd) throw new Error('Session binding mismatch');
        sessionId = event.conversation_id;
        progress.monitoring('subscribed');
        progress.bindSession(sessionId);
        progress.selectModel({ provider: state.provider, model: state.model });
      } else if (event?.event === 'step_update') {
        const step = event.step_update;
        if (!sessionId || step?.conversation_id !== sessionId || !Number.isInteger(step.step_index) || step.step_index < 0) {
          throw new Error('Invalid progress binding');
        }
        if (typeof step.text_delta === 'string' && step.step_type === 'agent_response') progress.streaming('response', step.text_delta.length);
        if (step.step_type === 'tool' && typeof step.tool_name === 'string') {
          if (native) softDenial = true;
          const id = String(step.step_index);
          if (step.state === 'ACTIVE') progress.toolStarted(id, step.tool_name);
          if (step.state === 'DONE' || step.state === 'ERROR') {
            const error = step.tool_info?.error;
            progress.toolFinished(id, step.tool_name, step.state === 'ERROR' || Boolean(error));
            if (typeof error?.message === 'string' && permissionDenied.test(error.message)) softDenial = true;
          }
        }
      } else if (event?.event === 'result') {
        if (!event.result || !resultStatuses.has(event.result.status) ||
            (sessionId ? event.result.conversation_id !== sessionId : event.result.status === 'SUCCESS')) {
          throw new Error('Invalid result binding');
        }
        result = event.result;
      } else if (typeof event?.event !== 'string' || !sessionId) throw new Error('Invalid event');
    } catch {
      parseError = new Error('Antigravity returned an unsupported event stream or a mismatched runtime selection.');
      child.kill('SIGTERM');
    }
  };
  let processError;
  const closed = new Promise(resolve => {
    child.once('error', error => { processError = error; });
    child.once('close', resolve);
  });
  child.stdout.on('data', data => {
    buffer += data;
    let at;
    while ((at = buffer.indexOf('\n')) >= 0) {
      consume(buffer.slice(0, at));
      buffer = buffer.slice(at + 1);
    }
    if (buffer.length > MAX_EVENT_SIZE) {
      parseError = new Error('Antigravity event exceeded the output limit.');
      child.kill('SIGTERM');
    }
  });
  // Permission denials may be reported only on stderr and still exit zero.
  // Never store free-form CLI diagnostics, headers or tool output.
  child.stderr.on('data', data => {
    const sample = stderrTail + data;
    softDenial ||= permissionDenied.test(sample);
    stderrTail = sample.slice(-512);
  });
  child.stdin.on('error', () => {});
  child.stdin.end(JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n');
  const exitCode = await closed;
  if (processError) throw processError;
  consume(buffer);
  if (parseError) throw parseError;
  if (!result) throw antigravityDiagnostic(stderrTail, 'session', 'AntigravityRunFailed');

  let response = typeof result.response === 'string' ? result.response.trim() : '';
  if (config.apiKey) response = response.split(config.apiKey).join('[redacted]');
  if (native && exitCode === 0 && result.status === 'SUCCESS' &&
      antigravityRouteFromLog(log, 'inference') !== state.destination.endpoint) {
    throw antigravityError('AntigravityDestinationChanged', 'inference');
  }
  const finished = exitCode === 0 && result.status === 'SUCCESS' && !result.finished_reason && Boolean(response);
  const notes = [];
  if (!finished) notes.push('Antigravity did not return a complete successful result.');
  if (softDenial) {
    notes.push(native ? 'Antigravity attempted a tool in text-only mode.' : 'Antigravity reported a tool permission denial.');
    progress.blocked('permission_denials');
  }
  const runtimeConfirmed = sessionId ? effortPattern.exec(state.model)?.[1] || null : null;
  const reportedCode = result.finished_reason === 'print_timeout' ? 'timeout' : result.status;
  return { jobId: state.id, worker: 'antigravity', sessionId: sessionId || null, response: response || notes.join('; '), notes,
    model: { providerId: state.provider, modelId: state.model, options: { reasoningLevel: state.effort } },
    modelVerification: sessionId ? 'Antigravity CLI init model selection' : 'unverified',
    effortEvidence: effortEvidence(state, { parameter: '--model slug', supportedLevels: selected.reasoning_levels,
      runtimeConfirmed, confirmationSource: runtimeConfirmed ? 'Antigravity CLI init model slug' : null }),
    providerLabel: native ? 'Google Antigravity CLI / Google account' : 'Google Antigravity CLI / Gemini API',
    usage: reportedUsage(result.usage),
    failure: finished ? null : result.finished_reason === 'print_timeout' ? classifyFailure({ code: reportedCode })
      : antigravityDiagnostic((typeof result.error === 'string' ? result.error : '') + '\n' + stderrTail,
        'inference', 'AntigravityRunFailed').failure,
    projection: { status: notes.length ? 'error' : 'idle' } };
}

async function main() {
  const job = process.argv[2];
  const state = JSON.parse(fs.readFileSync(path.join(job, 'state.json'), 'utf8'));
  const config = configuredAntigravity();
  validateAntigravitySelection(state);
  if (state.provider !== config.provider || state.destination?.provider !== config.provider ||
      state.destination?.authMode !== config.authMode) throw antigravityError('AntigravityDestinationChanged', 'initialize');
  if (!['plan', 'edit'].includes(state.mode) || state.resume?.mode === 'native') throw new Error('Unsupported Antigravity execution mode.');
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bridge-antigravity-')));
  let progress;
  const controller = new AbortController();
  const terminate = () => controller.abort();
  process.once('SIGTERM', terminate);
  try {
    const available = await antigravityCatalog(state.entry, config, controller.signal);
    if (available.destination.endpoint !== state.destination.endpoint) {
      throw antigravityError('AntigravityDestinationChanged', 'initialize');
    }
    const selected = validateAntigravityModel(available, state, 'initialize');
    if (config.authMode === 'api-key') verifyWorkspace(state.project);
    const runtime = createAntigravityRuntime(state.entry, home, config, state);
    progress = createProgressTracker(job, { source: 'antigravity-cli', worker: 'antigravity' });
    progress.phase('waiting_for_model');
    const result = await executeTask(runtime, job, state, config, selected, progress, controller.signal);
    fs.writeFileSync(path.join(job, 'adapter-result.json'), JSON.stringify(result), { mode: 0o600 });
    progress.finish(result.notes.length > 0);
  } catch (error) {
    progress?.finish(true);
    throw error;
  } finally {
    progress?.close();
    process.removeListener('SIGTERM', terminate);
    fs.rmSync(home, { recursive: true, force: true });
  }
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    const job = process.argv[2];
    if (job && fs.existsSync(path.join(job, 'state.json'))) {
      const diagnostic = error.failure || classifyFailure(error);
      fs.writeFileSync(path.join(job, 'adapter-diagnostic.json'), JSON.stringify(diagnostic), { mode: 0o600 });
    }
    fs.writeSync(2, 'Antigravity adapter failed; inspect the local configuration and structured diagnostics.\n');
    process.exitCode = 1;
  });
}
