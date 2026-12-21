#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { entryFor } from './workers.mjs';
import { configuredDeepSeek } from './deepseek-config.mjs';
import { endpoint } from './destination.mjs';
import { createProgressTracker } from './zcode-progress.mjs';
import { effortEvidence } from './quality.mjs';
import { classifyFailure } from './worker-recovery.mjs';

export const LEVELS = ['provider-default', 'off', 'low', 'high', 'max'];
export function catalog(config) {
  return { worker: 'deepseek', runtime: 'DeepSeek Harness headless', provider: config.provider,
    authentication: { mode: config.provider === 'deepseek-account' ? 'native-account' : 'api-key', source: 'local-harness-configuration' },
    catalogSource: 'local-harness-configuration', catalogStatus: 'entitlement_unverified',
    models: config.models.map(value => ({ provider_id: config.provider, model: typeof value === 'string' ? value : value.id,
      reasoning_levels: value.reasoningLevels || ['provider-default'] })), preferredModel: config.model,
    note: 'Local configured/runtime model IDs are not account entitlement proof. No inference was sent. The harness owns authentication; credentials are never copied into job metadata.' };
}

export function deepseekPatch(state, config) {
  const edit = state.mode === 'edit';
  const route = { baseURL: config.base,
    ...(config.maxTokens === undefined ? {} : { maxTokens: config.maxTokens }),
    ...(config.thinking === undefined ? {} : { thinking: config.thinking }),
    ...(config.reasoningEffort ? { reasoningEffort: config.reasoningEffort } : {}) };
  const rows = [
    { insert: [{ id: 'agent-bridge-observer', name: fileURLToPath(new URL('./deepseek-observer.mjs', import.meta.url)) }] },
    { id: 'agent-default-model', config: { provider: state.provider, model: state.model,
      ...(state.effort === 'provider-default' ? {} : { reasoningEffort: state.effort }) } },
    { id: 'llm-deepseek', config: { ...route, ...(config.apiKeyEnv ? { apiKeyEnv: config.apiKeyEnv } : {}),
      ...(config.provider === 'deepseek-official' ? { models: config.models.map(m => ({ id: typeof m === 'string' ? m : m.id })) } : {}) } },
    { id: 'llm-deepseek-account', config: route },
    { id: 'credentials', disabled: false, config: { path: config.credentialPath, watch: false } },
    { id: 'authorization', disabled: config.provider !== 'deepseek-account' },
    { id: 'deepseek-account', disabled: config.provider !== 'deepseek-account', config: {
      desktopPlatform: process.platform === 'darwin' || process.platform === 'win32' ? process.platform : null,
      ...(config.platformOrigin ? { platformOrigin: config.platformOrigin } : {}),
      ...(config.inferenceOrigin ? { inferenceOrigin: config.inferenceOrigin } : {}) } },
    { id: 'system-prompt', config: { personaPrefix: fs.readFileSync(path.join(state.job, 'prompt.md'), 'utf8') } },
    { id: 'tool-fs', config: { read: true, readImage: false, write: edit, edit } },
    { id: 'sandbox-policy', config: { mode: edit ? 'workspace-write' : 'read-only', workspaceRoot: state.project } },
    { id: 'approval', config: { policy: 'ask' } },
    // No shell or interactive tools: tests/commands stay with the host, as in
    // the Claude adapter. Never install an auto-approval handler.
    ...['tool-bash', 'tool-pwsh', 'tool-jobs', 'tool-working-directory', 'subagent', 'subagent-spawn-in-process',
      'subagent-fork-in-process', 'tool-subagent-control', 'tool-subagent-list-agents', 'tool-subagent', 'tool-subagent-fork',
      'workflow-ptc', 'tool-workflow', 'ptc-runtime', 'tool-web', 'web-search-deepseek', 'web-deepseek-api',
      'web-fetch-http', 'llm-pi-ai', 'plugin-manager', 'tool-plugin-manager', 'config-editor', 'settings',
      'skill', 'skill-filesystem', 'tool-skill', 'tool-goal', 'goal-round-driver', 'command-goal', 'plan-mode',
      'user-questions', 'tool-todo', 'session-title-llm', 'session-telemetry-otel', 'otel', 'hmr'].map(id => ({ id, disabled: true })),
  ];
  return rows;
}

export function deepseekInvocation(state, config) {
  const runtimeHome = state.resume?.runtimeProfile || path.join(state.job, 'deepseek-runtime');
  fs.mkdirSync(runtimeHome, { recursive: true, mode: 0o700 });
  const patch = path.join(state.job, 'deepseek-patch.json');
  fs.writeFileSync(patch, JSON.stringify(deepseekPatch(state, config)), { mode: 0o600 });
  const env = { ...process.env, DSH_HOME: runtimeHome, DSH_AGENTS_HOME: path.join(runtimeHome, 'agents-home'),
    DSH_TELEMETRY_DISABLED: '1', NO_COLOR: '1' };
  delete env.DSH_PERMISSION_MODE;
  delete env.DSH_TOOLS_MODE;
  // Pin all routing in the overlay, not in inherited runtime overrides.
  delete env.DEEPSEEK_BASE_URL;
  const args = ['--profile', 'headless', '--patch', patch, '--json',
    ...(state.resume?.mode === 'native' ? ['--session-id', state.resume.sessionId] : []), '-'];
  return { args, env, runtimeHome };
}

async function main() {
  const job = process.argv[2];
  const state = job === '--models' ? null : JSON.parse(fs.readFileSync(path.join(job, 'state.json'), 'utf8'));
  const config = await configuredDeepSeek(process.env, state?.project || process.argv[3] || process.cwd());
  const available = catalog(config);
  if (!state) { fs.writeSync(1, JSON.stringify(available) + '\n'); return; }
  if (state.provider !== config.provider || (state.destination && (state.destination.provider !== config.provider || state.destination.endpoint !== endpoint(config.base)))) {
    throw new Error('Inference destination changed before DeepSeek startup; prepare again.');
  }
  const selected = available.models.find(m => m.model === state.model);
  if (!selected || !selected.reasoning_levels.includes(state.effort)) throw new Error('DeepSeek model/provider/effort is unavailable; refresh list_models.');
  const { args, env } = deepseekInvocation(state, config);
  const entry = state.entry || entryFor('deepseek');
  const progress = createProgressTracker(job, { source: 'deepseek-headless', worker: 'deepseek' });
  progress.monitoring('unsupported');
  progress.phase('waiting_for_model');
  const child = spawn(/\.(?:m?js|cjs)$/.test(entry) ? process.execPath : entry,
    /\.(?:m?js|cjs)$/.test(entry) ? [entry, ...args] : args,
    { cwd: state.project, env, stdio: ['pipe', 'pipe', 'pipe'] });
  const terminate = () => { child.kill('SIGTERM'); progress.finish(true); progress.close(); process.exit(143); };
  process.once('SIGTERM', terminate);
  let buffer = '', sessionId, final, reason, parseError, runtimeError, requestConfirmed = false, liveActivity = false;
  const notes = [], totals = {}, reportedSteps = {};
  let steps = 0;
  const consume = line => {
    if (!line.trim() || parseError) return;
    try {
      const event = JSON.parse(line);
      if (!event || typeof event.type !== 'string') throw new Error('Invalid event');
      progress.monitoring('subscribed');
      if (event.type === 'session') {
        if (sessionId || typeof event.sessionId !== 'string' || !/^[A-Za-z0-9_.:-]{1,200}$/.test(event.sessionId)) throw new Error('Invalid session');
        if (state.resume?.mode === 'native' && event.sessionId !== state.resume.sessionId) throw new Error('Resume session mismatch');
        if (event.cwd && fs.realpathSync(event.cwd) !== fs.realpathSync(state.project)) throw new Error('Workspace mismatch');
        sessionId = event.sessionId;
        progress.bindSession(sessionId);
      } else if (event.type === 'bridge_request') {
        if (event.sessionId !== sessionId || event.provider !== state.provider || event.model !== state.model ||
          (state.effort !== 'provider-default' && event.effort !== state.effort)) throw new Error('Request selection mismatch');
        requestConfirmed = true;
        progress.selectModel({ provider: event.provider, model: event.model });
      } else if (event.type === 'bridge_approval') {
        if (event.sessionId !== sessionId) throw new Error('Approval session mismatch');
        progress.blocked('approval_required');
        if (!notes.includes('DeepSeek requested a tool approval; the host must handle the blocked action.')) notes.push('DeepSeek requested a tool approval; the host must handle the blocked action.');
      } else if (event.type === 'bridge_activity') {
        if (event.sessionId !== sessionId || !['response', 'reasoning'].includes(event.kind) || !Number.isSafeInteger(event.characters) || event.characters < 0) throw new Error('Invalid activity binding');
        liveActivity = true;
        progress.streaming(event.kind, event.characters);
      } else if (event.type === 'text' && !liveActivity) progress.streaming('response', typeof event.text === 'string' ? event.text.length : 0);
      else if (event.type === 'thinking' && !liveActivity) progress.streaming('reasoning', typeof event.text === 'string' ? event.text.length : 0);
      else if (event.type === 'tool_call') progress.toolStarted(event.callId, event.tool);
      else if (event.type === 'tool_result') {
        progress.toolFinished(event.callId, undefined, event.status === 'error');
      } else if (event.type === 'status') {
        progress.activity('runtime_status', event.phase);
        if (event.phase === 'turn_end') reason = event.reason;
        if (event.phase === 'step_end') {
          steps++;
          for (const key of ['inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']) {
            if (!Number.isSafeInteger(event.usage?.[key]) || event.usage[key] < 0) continue;
            totals[key] = (totals[key] || 0) + event.usage[key];
            reportedSteps[key] = (reportedSteps[key] || 0) + 1;
          }
        }
      } else if (event.type === 'final') {
        if (final !== undefined || typeof event.text !== 'string') throw new Error('Invalid final');
        final = event.text;
      } else if (event.type === 'error') runtimeError = event;
    } catch {
      parseError = new Error('DeepSeek returned an invalid event stream or session binding.');
      child.kill('SIGTERM');
    }
  };
  child.stdout.on('data', data => {
    buffer += data;
    let at; while ((at = buffer.indexOf('\n')) >= 0) { consume(buffer.slice(0, at)); buffer = buffer.slice(at + 1); }
    if (buffer.length > 16 * 1024 * 1024) { parseError = new Error('DeepSeek event exceeded the output limit.'); child.kill('SIGTERM'); }
  });
  // Runtime stderr can contain account tokens or raw provider diagnostics. It
  // stays out of task logs; structured event codes supply the failure class.
  child.stderr.on('data', () => {});
  child.stdin.on('error', () => {});
  child.stdin.end(fs.readFileSync(path.join(job, 'task.md'), 'utf8'));
  let exitCode;
  try { exitCode = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); }); }
  catch (error) { progress.finish(true); progress.close(); throw error; }
  finally { process.removeListener('SIGTERM', terminate); }
  consume(buffer);
  if (parseError || !sessionId) { progress.finish(true); progress.close(); throw parseError || new Error('DeepSeek returned no bound session event.'); }
  const failed = exitCode !== 0 || runtimeError || reason?.kind !== 'completed' || !final?.trim() || !requestConfirmed;
  if (failed) notes.push('DeepSeek did not complete the task; inspect the structured runtime outcome.');
  const failure = failed ? classifyFailure(reason?.error || runtimeError || {}) : null;
  // Keep observed subtotals for diagnostics, but flag missing steps so a
  // partly reported run cannot be compared as a complete token sample.
  const usage = Object.keys(totals).length ? totals : null;
  if (Object.values(reportedSteps).some(n => n !== steps)) usage.stepCoverage = { steps, reportedSteps };
  const result = { jobId: state.id, worker: 'deepseek', sessionId, response: final?.trim() ? final : notes.join('; '), notes,
    model: { providerId: state.provider, modelId: state.model, options: { reasoningLevel: state.effort } },
    effortEvidence: effortEvidence(state, { parameter: 'agent-default-model.reasoningEffort', supportedLevels: selected.reasoning_levels,
      runtimeConfirmed: requestConfirmed && state.effort !== 'provider-default' ? state.effort : null,
      confirmationSource: requestConfirmed ? 'DeepSeek durable request/header' : null }),
    modelVerification: requestConfirmed ? 'DeepSeek durable request/header (not provider confirmation)' : 'unverified',
    providerLabel: 'DeepSeek Harness / ' + state.provider, usage, failure,
    projection: { status: notes.length ? 'error' : 'idle' } };
  fs.writeFileSync(path.join(job, 'adapter-result.json'), JSON.stringify(result), { mode: 0o600 });
  progress.finish(notes.length > 0); progress.close();
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    const job = process.argv[2];
    if (job && job !== '--models' && fs.existsSync(path.join(job, 'state.json'))) {
      fs.writeFileSync(path.join(job, 'adapter-diagnostic.json'), JSON.stringify(classifyFailure(error)), { mode: 0o600 });
    }
    fs.writeSync(2, 'DeepSeek adapter failed; inspect local configuration and structured diagnostics.\n'); process.exitCode = 1;
  });
}
