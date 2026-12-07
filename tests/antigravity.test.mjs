import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { configuredAntigravity, destinationFor } from '../plugins/agent-bridge/scripts/destination.mjs';
import { readProgress } from '../plugins/agent-bridge/scripts/zcode-progress.mjs';

const exec = promisify(execFile);
const bridge = fileURLToPath(new URL('../plugins/agent-bridge/scripts/bridge.mjs', import.meta.url));
const provider = 'gemini';
const model = 'gemini-4-neon-low';
const localEndpoint = 'http://127.0.0.1:9400';

test('Antigravity preflight pins its actual Gemini API endpoint and returns no key', async () => {
  const env = { GEMINI_API_KEY: 'MOCK_SECRET', GOOGLE_GEMINI_BASE_URL: localEndpoint + '/' };
  assert.deepEqual(await destinationFor('antigravity', provider, env), {
    provider, endpoint: localEndpoint, authMode: 'api-key',
  });
  await assert.rejects(destinationFor('antigravity', provider, { ANTIGRAVITY_AUTH_MODE: 'api-key' }),
    error => error.failure.code === 'AntigravityApiKeyMissing');
  await assert.rejects(destinationFor('antigravity', 'google-account', env),
    error => error.failure.code === 'AntigravityDestinationChanged');
  await assert.rejects(destinationFor('antigravity', provider, { ...env, GOOGLE_GEMINI_BASE_URL: 'http://example.com' }),
    error => error.failure.code === 'AntigravityApiEndpointInvalid');
});

test('Antigravity dispatch binds the model and route, records tool denials and strips credentials', async t => {
  const project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-antigravity-test-')));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  const entry = path.join(project, 'mock-agy');
  const task = path.join(project, 'brief.md');
  fs.writeFileSync(entry, '#!/usr/bin/env node\n' + [
    "const assert = require('node:assert/strict');",
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const args = process.argv.slice(2);",
    "const settings = JSON.parse(fs.readFileSync(path.join(process.env.HOME, '.gemini/antigravity-cli/settings.json')));",
    "assert.equal(settings.modelProvider, 'gemini');",
    "assert.equal(process.env.GEMINI_API_KEY, 'MOCK_SECRET');",
    "assert.equal(process.env.GOOGLE_GEMINI_BASE_URL, '" + localEndpoint + "');",
    "assert.equal(process.env.AGY_ADC_AUTH, undefined);",
    "const send = value => process.stdout.write(JSON.stringify(value) + '\\n');",
    "if (args.includes('models')) {",
    "  send({status:'SUCCESS', command:{name:'models', data:{models:[{id:'" + model + "'}]}}});",
    "} else {",
    "  assert.ok(settings.permissions.deny.includes('write_file(*)'));",
    "  assert.ok(args.includes('plan'));",
    "  const session = 'mock-agy-session';",
    "  let input = '';",
    "  process.stdin.on('data', text => { input += text; });",
    "  process.stdin.on('end', () => {",
    "    assert.match(JSON.parse(input).message.content, /Synthetic task/);",
    "    send({event:'init', conversation_id:session, init:{cwd:process.cwd(), permission_mode:'request-review', model:'" + model + "'}});",
    "    const step = {conversation_id:session, step_index:2, step_type:'tool', tool_name:'run_command'};",
    "    send({event:'step_update', step_update:{...step, state:'ACTIVE'}});",
    "    send({event:'step_update', step_update:{...step, state:'ERROR', tool_info:{error:{message:'Permission check failed. MOCK_SECRET'}}}});",
    "    send({event:'result', result:{status:'SUCCESS', conversation_id:session, response:'Mock done. MOCK_SECRET'}});",
    "  });",
    "}",
  ].join('\n'), { mode: 0o700 });
  fs.writeFileSync(task, 'Synthetic task. Use no source.');
  const env = { ...process.env, ANTIGRAVITY_WORKER_ENTRY: entry, GEMINI_API_KEY: 'MOCK_SECRET',
    GOOGLE_GEMINI_BASE_URL: localEndpoint, AGY_ADC_AUTH: 'true', ANTIGRAVITY_AUTH_MODE: 'api-key' };
  const run = async (command, args, overrides = {}) =>
    JSON.parse((await exec(process.execPath, [bridge, command, ...args], { env: { ...env, ...overrides } })).stdout);
  const catalog = await run('models', ['--project', project, '--worker', 'antigravity']);
  assert.equal(catalog.models[0].model, model);
  const selection = ['--project', project, '--task-file', task, '--worker', 'antigravity', '--provider', provider,
    '--model', model, '--effort', 'low', '--mode', 'plan', '--read-scope', '[]'];
  const prepared = await run('prepare', selection);
  const dispatch = [...selection, '--prepared-ref', prepared.preparedRef, '--endpoint', prepared.destination.endpoint,
    '--request-id', 'antigravity-test', '--wait', '5'];
  await assert.rejects(run('submit', dispatch, { GOOGLE_GEMINI_BASE_URL: 'http://127.0.0.1:9500' }),
    error => /destination changed/.test(error.stdout));
  const result = await run('submit', dispatch);
  assert.doesNotMatch(JSON.stringify(result), /MOCK_SECRET/);
  const adapter = fs.readFileSync(path.join(result.job, 'adapter-result.json'), 'utf8');
  assert.doesNotMatch(adapter, /MOCK_SECRET/);
  assert.match(adapter, /Antigravity reported a tool permission denial/);
  const progress = readProgress(result.job);
  assert.equal(progress.source, 'antigravity-cli');
  assert.equal(progress.tools.active, 0);
  assert.equal(progress.tools.failed, 1);
});

test('Antigravity selects one configured authentication mode without fallback', () => {
  assert.deepEqual(configuredAntigravity({}), { provider: 'google-account', authMode: 'google-account' });
  assert.equal(configuredAntigravity({ GEMINI_API_KEY: 'mock-key' }).provider, 'gemini');
  assert.deepEqual(configuredAntigravity({ ANTIGRAVITY_AUTH_MODE: 'google-account',
    GEMINI_API_KEY: 'mock-key', GOOGLE_GEMINI_BASE_URL: 'https://example.com' }),
  { provider: 'google-account', authMode: 'google-account' });
  assert.throws(() => configuredAntigravity({ ANTIGRAVITY_AUTH_MODE: 'invalid' }),
    error => error.failure.code === 'AntigravityAuthModeInvalid');
});

test('native Antigravity isolates the workspace and binds the Google route', {
  skip: process.platform !== 'darwin' || !fs.existsSync('/usr/bin/sandbox-exec'),
}, async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-antigravity-native-test-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'private-project');
  const home = path.join(root, 'profile');
  const settings = path.join(home, '.gemini', 'antigravity-cli', 'settings.json');
  const hook = path.join(home, '.gemini', 'config', 'hooks.json');
  const mock = path.join(root, 'fake-agy');
  const brief = path.join(root, 'brief');
  fs.mkdirSync(project);
  for (const file of [settings, hook]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'PRIVATE_PROFILE_SENTINEL');
  }
  fs.writeFileSync(path.join(project, 'AGENTS.md'), 'PRIVATE_PROJECT_SENTINEL');
  fs.writeFileSync(brief, 'Reply with exactly BRIDGE_OK.');
  fs.writeFileSync(mock, '#!/usr/bin/env node\n' + String.raw`
const assert = require('node:assert/strict');
const fs = require('node:fs');
const p = require('node:path');
const args = process.argv.slice(2);
const flag = name => args[args.indexOf(name) + 1];
const login = process.env.HOME;
const controls = JSON.parse(flag('--settings'));
assert.equal(controls.toolPermission, 'strict');
assert.equal(controls.useG1Credits, false);
assert.ok(controls.permissions.deny.includes('read_file(*)'));
assert.ok(controls.permissions.deny.includes('mcp(*)'));
assert.equal(process.env.GEMINI_API_KEY, undefined);
assert.equal(process.env.GOOGLE_GEMINI_BASE_URL, undefined);
assert.equal(process.env.AGY_ADC_AUTH, undefined);
assert.throws(() => fs.readFileSync(p.join(login, '.gemini/config/hooks.json')), { code: 'EPERM' });
assert.throws(() => fs.readFileSync(p.join(login, '.gemini/antigravity-cli/settings.json')), { code: 'EPERM' });
const route = fs.readFileSync(p.join(login, 'mock-route'), 'utf8');
const model = 'gemini-4-neon-xhigh';
const send = obj => process.stdout.write(JSON.stringify(obj) + '\n');
if (route === 'login') {
  process.stderr.write('Please sign in with Google. PRIVATE_PROFILE_SENTINEL');
  process.exit(1);
}
if (args.includes('models')) {
  fs.writeFileSync(flag('--log-file'), 'URL: ' + route + '/v1internal:fetchAvailableModels\n');
  send({ status: 'SUCCESS', command: { name: 'models', data: { models: [
    { id: model }, { id: 'claude-opus-5-5-high' }, { id: 'gemini-pro-orchestrator' },
  ] } } });
} else {
  assert.ok(args.includes('--disable-slash-commands'));
  assert.ok(args.includes('plan'));
  assert.equal(process.cwd(), process.env.TMPDIR);
  assert.ok(!process.cwd().includes('private-project'));
  const input = JSON.parse(fs.readFileSync(0, 'utf8')).message.content;
  assert.match(input, /Reply with exactly BRIDGE_OK/);
  assert.doesNotMatch(input, /private-project|PRIVATE_PROJECT_SENTINEL|PRIVATE_PROFILE_SENTINEL/);
  fs.writeFileSync(flag('--log-file'), 'URL: ' + route + '/v1internal:streamGenerateContent\n');
  const session = 'native-smoke-session';
  send({ event: 'init', conversation_id: session, init: { cwd: process.cwd(), permission_mode: 'strict', model } });
  send({ event: 'result', result: { status: 'SUCCESS', conversation_id: session, response: 'BRIDGE_OK' } });
}
`, { mode: 0o700 });
  const route = path.join(home, 'mock-route');
  fs.writeFileSync(route, 'cloudcode-pa.googleapis.com');
  const env = { ...process.env, HOME: home, ANTIGRAVITY_WORKER_ENTRY: mock, ANTIGRAVITY_AUTH_MODE: 'google-account',
    GEMINI_API_KEY: 'MOCK_SECRET', GOOGLE_GEMINI_BASE_URL: 'https://example.com', AGY_ADC_AUTH: 'true' };
  const run = async (...args) => JSON.parse((await exec(process.execPath, [bridge, ...args], { env })).stdout);
  const selection = ['--project', project, '--worker', 'antigravity', '--provider', 'google-account',
    '--model', 'gemini-4-neon-xhigh', '--effort', 'xhigh', '--task-file', brief, '--mode', 'plan'];
  const catalog = await run('models', '--project', project, '--worker', 'antigravity');
  assert.deepEqual(catalog.models.map(m => m.model), ['gemini-4-neon-xhigh', 'claude-opus-5-5-high']);
  assert.equal(catalog.destination.endpoint, 'https://cloudcode-pa.googleapis.com');
  await assert.rejects(run('prepare', ...selection, '--read-scope', '["."]'), error =>
    JSON.parse(error.stdout).failure.code === 'AntigravityTextOnly');
  const accepted = [...selection, '--read-scope', '[]'];
  const prepared = await run('prepare', ...accepted);
  const submit = [...accepted, '--prepared-ref', prepared.preparedRef, '--endpoint', prepared.destination.endpoint,
    '--request-id', 'native-test', '--wait', '5'];
  fs.writeFileSync(route, 'daily-cloudcode-pa.googleapis.com');
  await assert.rejects(run('submit', ...submit), error => /destination changed/i.test(error.stdout));
  fs.writeFileSync(route, 'cloudcode-pa.googleapis.com');
  const result = await run('submit', ...submit);
  assert.equal(result.status, 'ready_for_review');
  assert.equal(result.sessionId, 'native-smoke-session');
  assert.match(fs.readFileSync(path.join(result.job, 'result.md'), 'utf8'), /^BRIDGE_OK/);
  fs.writeFileSync(route, 'login');
  await assert.rejects(run('models', '--project', project, '--worker', 'antigravity'), error => {
    assert.doesNotMatch(error.stdout, /PRIVATE_PROFILE_SENTINEL|MOCK_SECRET/);
    assert.equal(JSON.parse(error.stdout).failure.code, 'AntigravitySignInRequired');
    return true;
  });
  fs.writeFileSync(route, 'example.com');
  await assert.rejects(run('models', '--project', project, '--worker', 'antigravity'), error =>
    JSON.parse(error.stdout).failure.code === 'AntigravityRouteUnverified');
});
