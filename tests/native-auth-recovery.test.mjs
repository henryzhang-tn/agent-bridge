import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { configuredClaude, claudeAuthentication, nativeClaudeEnv } from '../plugins/agent-bridge/scripts/claude-config.mjs';
import { claudeInvocation } from '../plugins/agent-bridge/scripts/claude-adapter.mjs';
import { classifyFailure, recoveryPlan } from '../plugins/agent-bridge/scripts/worker-recovery.mjs';
import { recordUsageReset } from '../plugins/agent-bridge/scripts/usage-reset.mjs';
import { validateValue } from '../plugins/agent-bridge/scripts/quality.mjs';
import { callTool } from '../plugins/agent-bridge/scripts/mcp-server.mjs';

function fixture(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-auth-')));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  return dir;
}
function env(t, additions) {
  const old = { ...process.env };
  for (const key of Object.keys(process.env)) if (/^(ANTHROPIC_|CLAUDE_)/.test(key)) delete process.env[key];
  Object.assign(process.env, additions);
  t.after(() => { for (const key of Object.keys(process.env)) if (!Object.hasOwn(old, key)) delete process.env[key]; Object.assign(process.env, old); });
}

test('native Claude keeps its login profile, excludes API credentials, and never uses --bare', t => {
  const root = fixture(t);
  const native = configuredClaude({ CLAUDE_CONFIG_DIR: root });
  assert.equal(native.authMode, 'native');
  const invocation = claudeInvocation({ job: root, mode: 'plan', model: 'sonnet', effort: 'high' }, native, 'bounded task');
  assert.equal(invocation.env.CLAUDE_CONFIG_DIR, root);
  assert.ok(!invocation.args.includes('--bare'));
  assert.ok(!Object.hasOwn(invocation.env, 'ANTHROPIC_API_KEY'));
  assert.ok(!Object.hasOwn(invocation.env, 'ANTHROPIC_AUTH_TOKEN'));
  assert.equal(invocation.args[invocation.args.indexOf('--setting-sources') + 1], '');
  assert.ok(invocation.args.includes('--strict-mcp-config'));
  fs.writeFileSync(path.join(root, 'settings.json'), JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: 'synthetic-secret', ANTHROPIC_MODEL: 'configured-model' } }));
  const api = configuredClaude({ CLAUDE_CONFIG_DIR: root });
  assert.equal(api.authMode, 'api');
  assert.equal(api.base, 'https://api.anthropic.com');
  assert.ok(claudeInvocation({ job: root, mode: 'plan', model: 'configured-model', effort: 'provider-default' }, api, 'task').args.includes('--bare'));
  assert.equal(configuredClaude({ CLAUDE_CONFIG_DIR: root, CLAUDE_WORKER_AUTH_MODE: 'native' }).authMode, 'native');
  assert.throws(() => configuredClaude({ CLAUDE_CONFIG_DIR: root, CLAUDE_WORKER_AUTH_MODE: 'unexpected' }));
});

test('native auth probe uses CLI metadata only and model discovery is cached with explicit refresh', async t => {
  const root = fixture(t), entry = path.join(root, 'claude.mjs'), count = path.join(root, 'calls');
  fs.writeFileSync(entry, `import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(count)}, 'probe\\n');
console.log(JSON.stringify({loggedIn:true,authMethod:'claude.ai',subscriptionType:'max',email:'private@example.com',accessToken:'PRIVATE_TOKEN'}));`);
  env(t, { CLAUDE_WORKER_ENTRY: entry, CLAUDE_CONFIG_DIR: root, CLAUDE_WORKER_AUTH_MODE: 'native' });
  const auth = await claudeAuthentication(configuredClaude());
  assert.equal(auth.status, 'logged_in');
  assert.ok(!JSON.stringify(auth).includes('PRIVATE_TOKEN'));
  assert.ok(!JSON.stringify(auth).includes('private@example.com'));
  const one = await callTool('list_models', { worker: 'claude', project: root });
  const two = await callTool('list_models', { worker: 'claude', project: root });
  assert.equal(one.cache.hit, false); assert.equal(two.cache.hit, true);
  assert.equal(fs.readFileSync(count, 'utf8').trim().split('\n').length, 2);
  await callTool('list_models', { worker: 'claude', project: root, refresh: true });
  assert.equal(fs.readFileSync(count, 'utf8').trim().split('\n').length, 3);
  await Promise.all([1, 2].map(() => callTool('list_models', { worker: 'claude', project: root, refresh: true })));
  assert.equal(fs.readFileSync(count, 'utf8').trim().split('\n').length, 4, 'concurrent identical discovery uses one runtime');
  fs.mkdirSync(path.join(root, '.codex'));
  fs.writeFileSync(path.join(root, '.codex/config.toml'), 'model_provider="changed"\n');
  assert.equal((await callTool('list_models', { worker: 'claude', project: root })).cache.hit, false);
  assert.equal(fs.readFileSync(count, 'utf8').trim().split('\n').length, 5);
  fs.writeFileSync(entry, 'console.log(JSON.stringify({loggedIn:false}));');
  await assert.rejects(claudeAuthentication(configuredClaude()), /login was not confirmed/);
});

test('quota exhaustion requires structured evidence, never token totals or generic 429', () => {
  assert.equal(classifyFailure({ error: { type: 'insufficient_quota', reset_at: '2026-10-21T00:00:00Z' } }).kind, 'quota_exhausted');
  assert.equal(classifyFailure({ codexErrorInfo: 'usageLimitExceeded' }).kind, 'quota_exhausted');
  assert.equal(classifyFailure({ code: 429 }).kind, 'rate_limited');
  assert.equal(classifyFailure({ message: 'quota exceeded', usage: { totalTokens: 999999999 } }).kind, 'unknown');
  assert.equal(classifyFailure({ code: 'native_account_bridge_required' }).kind, 'authentication');
  assert.equal(classifyFailure({ type: 'assistant', error: 'authentication_failed' }).kind, 'authentication');
  assert.equal(classifyFailure({ type: 'error', code: 'rate_limit' }).kind, 'rate_limited');
  assert.equal(classifyFailure({ type: 'assistant', error: 'billing_error' }).kind, 'unknown');
  const timeout = classifyFailure({ code: 'control_rpc_timeout', stage: 'session/read', retryable: false });
  assert.equal(timeout.kind, 'timeout'); assert.equal(timeout.retryable, false); assert.equal(timeout.stage, 'session/read');
  const state = { worker: 'codex', destination: { provider: 'openai', endpoint: 'https://chatgpt.com/backend-api/codex', authMode: 'chatgpt' }, failure: { kind: 'quota_exhausted' } };
  assert.equal(recoveryPlan(state, 'codex').reset.supported, true);
  assert.equal(recoveryPlan({ ...state, destination: { authMode: 'apiKey' } }, 'codex').reset.supported, false);
  assert.equal(recoveryPlan({ ...state, worker: 'zcode' }, 'codex').reset.supported, false);
  assert.equal(recoveryPlan({ ...state, destination: { ...state.destination, endpoint: 'https://example.test' } }, 'codex').reset.supported, false);
  assert.equal(recoveryPlan({ ...state, failure: { kind: 'rate_limited' } }, 'codex').reset.supported, false);
});

test('native default keeps the original keychain namespace and global route overrides fail closed', t => {
  const root = fixture(t), config = configuredClaude({ CLAUDE_CONFIG_DIR: root });
  assert.ok(!Object.hasOwn(nativeClaudeEnv({ ...config, profileExplicit: false }, {}), 'CLAUDE_CONFIG_DIR'));
  fs.writeFileSync(path.join(root, '.claude.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://example.test' } }));
  assert.throws(() => nativeClaudeEnv(config, {}), /global authentication or routing overrides/);
  fs.writeFileSync(path.join(root, '.config.json'), JSON.stringify({ env: { ANTHROPIC_CUSTOM_HEADERS: 'x-test: synthetic' } }));
  fs.writeFileSync(path.join(root, '.claude.json'), '{}');
  assert.throws(() => nativeClaudeEnv(config, {}), /global authentication or routing overrides/);
});

test('reset ledger requires per-use consent, official evidence and fresh quota, without replay or history reset', t => {
  const root = fixture(t), job = path.join(root, '.agent-bridge/tasks/test-job');
  fs.mkdirSync(job, { recursive: true });
  env(t, { AGENT_BRIDGE_HOST: 'codex' });
  const state = { job, project: root, host: 'codex', status: 'needs_attention', worker: 'codex',
    destination: { provider: 'openai', endpoint: 'https://chatgpt.com/backend-api/codex', authMode: 'chatgpt' },
    failure: { kind: 'quota_exhausted', code: 'usageLimitExceeded' } };
  const stateFile = path.join(job, 'state.json'); fs.writeFileSync(stateFile, JSON.stringify(state));
  const args = { job, reset_id: randomUUID(), user_confirmed: true, confirmation: 'User confirmed this one reset.',
    outcome: 'reset', remaining_percent: 100, evidence: 'Same account verified; official reset returned reset; fresh usage returned 100% remaining.' };
  assert.throws(() => recordUsageReset({ ...args, user_confirmed: false }), /confirmation/);
  const result = recordUsageReset(args);
  assert.equal(result.quota_verified, true); assert.equal(result.resetExecutedByBridge, false);
  assert.equal(recordUsageReset(args).reused, true);
  assert.throws(() => recordUsageReset({ ...args, outcome: 'failed' }), /already recorded/);
  const redeemed = recordUsageReset({ ...args, outcome: 'alreadyRedeemed' });
  assert.equal(redeemed.supplemental, true);
  assert.equal(recordUsageReset({ ...args, outcome: 'alreadyRedeemed' }).reused, true);
  assert.equal(fs.readFileSync(stateFile, 'utf8'), JSON.stringify(state));
  const pendingArgs = { ...args, reset_id: randomUUID(), remaining_percent: undefined };
  const pending = recordUsageReset(pendingArgs);
  assert.equal(pending.quota_verified, false);
  const verified = recordUsageReset({ ...pendingArgs, remaining_percent: 100, evidence: 'Fresh official quota read after the reset succeeded.' });
  assert.equal(verified.quota_verified, true);
  assert.equal(verified.supplemental, true);
  const natural = recordUsageReset({ ...args, reset_id: randomUUID(), outcome: 'nothingToReset', remaining_percent: 80 });
  assert.equal(natural.quota_verified, true);
  fs.writeFileSync(stateFile, JSON.stringify({ ...state, failure: { kind: 'unknown' } }));
  assert.throws(() => recordUsageReset({ ...args, reset_id: randomUUID() }), /No supported official reset/);
});

test('MCP boolean consent, refresh and numerical quota schema reject forged types', () => {
  assert.throws(() => validateValue('true', { type: 'boolean', const: true }, 'consent'));
  assert.throws(() => validateValue(false, { type: 'boolean', const: true }, 'consent'));
  assert.throws(() => validateValue('100', { type: 'number', minimum: 0, maximum: 100 }, 'quota'));
  assert.throws(() => validateValue(101, { type: 'number', minimum: 0, maximum: 100 }, 'quota'));
  validateValue(99.5, { type: 'number', minimum: 0, maximum: 100 }, 'quota');
});

test('Claude stream auth and rate-limit evidence reaches adapter results, startup auth failure reaches diagnostics', async t => {
  const root = fixture(t), entry = path.join(root, 'worker.mjs');
  fs.writeFileSync(entry, `
if (process.argv.includes('auth')) {
  console.log(JSON.stringify({loggedIn:true,authMethod:'claude.ai'}));
} else {
  console.log(JSON.stringify({type:'assistant',error:process.env.TEST_CLAUDE_ERROR}));
  console.log(JSON.stringify({type:'result',is_error:true,subtype:'error_during_execution',result:'The runtime could not complete the task.'}));
  process.exitCode=1;
}`);
  env(t, { CLAUDE_WORKER_ENTRY: entry, CLAUDE_CONFIG_DIR: root, CLAUDE_WORKER_AUTH_MODE: 'native' });
  const adapter = fileURLToPath(new URL('../plugins/agent-bridge/scripts/claude-adapter.mjs', import.meta.url));
  for (const [error, kind] of [['authentication_failed', 'authentication'], ['rate_limit', 'rate_limited'], ['billing_error', 'unknown']]) {
    const job = path.join(root, error); fs.mkdirSync(job);
    fs.writeFileSync(path.join(job, 'state.json'), JSON.stringify({ id: error, job, project: root, mode: 'plan', worker: 'claude',
      provider: 'anthropic', model: 'sonnet', effort: 'provider-default', entry }));
    fs.writeFileSync(path.join(job, 'prompt.md'), 'Synthetic bounded task.');
    fs.writeFileSync(path.join(job, 'task.md'), 'No inference.');
    await promisify(execFile)(process.execPath, [adapter, job], { env: { ...process.env, TEST_CLAUDE_ERROR: error } });
    assert.equal(JSON.parse(fs.readFileSync(path.join(job, 'adapter-result.json'))).failure.kind, kind);
  }
  fs.writeFileSync(entry, 'console.log(JSON.stringify({loggedIn:false}));');
  const job = path.join(root, 'authentication_failed');
  await assert.rejects(promisify(execFile)(process.execPath, [adapter, job], { env: process.env }));
  const diagnostic = JSON.parse(fs.readFileSync(path.join(job, 'adapter-diagnostic.json')));
  assert.equal(diagnostic.kind, 'authentication');
  assert.equal(diagnostic.stage, 'auth/status');
});
