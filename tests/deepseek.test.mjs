import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { configuredDeepSeek } from '../plugins/agent-bridge/scripts/deepseek-config.mjs';
import { deepseekInvocation } from '../plugins/agent-bridge/scripts/deepseek-adapter.mjs';
import { destinationFor } from '../plugins/agent-bridge/scripts/destination.mjs';
import { entryFor } from '../plugins/agent-bridge/scripts/workers.mjs';
import { readProgress } from '../plugins/agent-bridge/scripts/zcode-progress.mjs';
import { tools } from '../plugins/agent-bridge/scripts/mcp-server.mjs';
import { classifyFailure } from '../plugins/agent-bridge/scripts/worker-recovery.mjs';

const exec = promisify(execFile);
const scripts = fileURLToPath(new URL('../plugins/agent-bridge/scripts/', import.meta.url));
const bridge = path.join(scripts, 'bridge.mjs');
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-deepseek-'));
  const job = path.join(root, 'job'); fs.mkdirSync(job);
  const configFile = path.join(root, 'config.json');
  const config = { provider: 'deepseek-official', baseURL: 'http://127.0.0.1:9000', model: 'deepseek-flash',
    models: [{ id: 'deepseek-flash', reasoningLevels: ['off', 'low', 'high', 'max'] }], credentialPath: path.join(root, 'credentials.yaml'), apiKeyEnv: 'DEEPSEEK_API_KEY' };
  fs.writeFileSync(configFile, JSON.stringify(config));
  fs.writeFileSync(path.join(job, 'prompt.md'), 'Synthetic task. Do not use any tools except when requested by the test.');
  fs.writeFileSync(path.join(job, 'task.md'), 'Return MOCK_CONNECTED.');
  const state = { id: 'job', worker: 'deepseek', transport: 'deepseek', project: root, job, provider: config.provider,
    model: config.model, effort: 'high', mode: 'plan', destination: { provider: config.provider, endpoint: config.baseURL } };
  fs.writeFileSync(path.join(job, 'state.json'), JSON.stringify(state));
  const env = { ...process.env, DEEPSEEK_WORKER_CONFIG: configFile, DEEPSEEK_API_KEY: 'SYNTHETIC_PRIVATE_KEY' };
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, job, configFile, config, state, env };
}

test('DeepSeek is selectable in dispatch; configuration never exposes credentials', async t => {
  const f = fixture(t);
  for (const name of ['list_models', 'prepare_dispatch', 'dispatch_task', 'continue_task']) {
    assert.ok(tools.find(x => x.name === name).inputSchema.properties.worker.enum.includes('deepseek'));
  }
  const config = await configuredDeepSeek(f.env, f.root);
  assert.equal(config.provider, 'deepseek-official');
  assert.ok(!JSON.stringify(config).includes('SYNTHETIC_PRIVATE_KEY'));
  assert.deepEqual(await destinationFor('deepseek', config.provider, f.env, f.root), { provider: config.provider, endpoint: f.config.baseURL });
  await assert.rejects(destinationFor('deepseek', 'deepseek-account', f.env, f.root), /provider differs/);
});

test('Harness structured authentication/quota codes remain distinct from transient rate limits', () => {
  for (const code of ['AUTH', 'ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_TOKEN_INVALID', 'MISSING_CREDENTIAL', 'INVALID_CREDENTIAL']) {
    assert.equal(classifyFailure({ code }).kind, 'authentication');
  }
  for (const code of ['QUOTA', 'ACCOUNT_QUOTA']) assert.equal(classifyFailure({ code }).kind, 'quota_exhausted');
  assert.equal(classifyFailure({ code: 'RATE_LIMIT' }).kind, 'rate_limited');
  assert.equal(classifyFailure({ message: 'QUOTA exceeded' }).kind, 'unknown');
});

test('DeepSeek rejects credential-bearing and remote HTTP routes before inference', async t => {
  const f = fixture(t);
  for (const baseURL of ['http://remote.example', 'https://user:SECRET@example.com', 'https://example.com?key=SECRET']) {
    fs.writeFileSync(f.configFile, JSON.stringify({ ...f.config, baseURL }));
    await assert.rejects(destinationFor('deepseek', f.config.provider, f.env, f.root));
  }
});

test('DeepSeek profile pins permissions, credentials by path, tools and selected effort without copying secrets', async t => {
  const f = fixture(t), config = await configuredDeepSeek(f.env, f.root);
  for (const mode of ['plan', 'edit']) {
    const invocation = deepseekInvocation({ ...f.state, mode }, config);
    const patch = JSON.parse(fs.readFileSync(invocation.args[3], 'utf8'));
    const row = id => patch.find(x => x.id === id);
    assert.equal(row('sandbox-policy').config.mode, mode === 'plan' ? 'read-only' : 'workspace-write');
    assert.equal(row('tool-fs').config.write, mode === 'edit');
    assert.equal(row('tool-bash').disabled, true);
    assert.equal(row('tool-subagent').disabled, true);
    assert.equal(row('tool-web').disabled, true);
    assert.equal(row('credentials').config.path, f.config.credentialPath);
    assert.equal(row('agent-default-model').config.reasoningEffort, 'high');
    assert.ok(!JSON.stringify(patch).includes('SYNTHETIC_PRIVATE_KEY'));
    assert.equal(invocation.env.DSH_HOME, path.join(f.job, 'deepseek-runtime'));
    assert.equal(invocation.env.DSH_AGENTS_HOME, path.join(f.job, 'deepseek-runtime/agents-home'));
    assert.equal(invocation.env.DSH_TELEMETRY_DISABLED, '1');
  }
});

function syntheticCLI(f) {
  const entry = path.join(f.root, 'fake-dsh.mjs');
  fs.writeFileSync(entry, `import fs from 'node:fs';
let task=''; for await (const chunk of process.stdin) task+=chunk;
const args=process.argv.slice(2), patch=JSON.parse(fs.readFileSync(args[args.indexOf('--patch')+1], 'utf8'));
const selection=patch.find(x=>x.id==='agent-default-model').config;
const emit=x=>process.stdout.write(JSON.stringify(x)+'\\n');
if(task.includes('HANG')) { fs.writeFileSync(process.cwd()+'/started','yes'); setInterval(()=>{},1000); }
else {
const sessionId=args.includes('--session-id')?args[args.indexOf('--session-id')+1]:'session-fixture';
emit({type:'session',sessionId,cwd:process.cwd()});
emit({type:'bridge_request',sessionId,provider:selection.provider,model:task.includes('MISMATCH')?'wrong-model':selection.model,effort:selection.reasoningEffort});
if(task.includes('BLOCK')) { emit({type:'bridge_approval',sessionId,phase:'approval/asked'}); emit({type:'bridge_approval',sessionId,phase:'approval/decided',outcome:'unavailable'}); }
emit({type:'thinking',text:'do not persist reasoning text'}); emit({type:'text',text:'MOCK_CONNECTED'});
emit({type:'status',phase:'step_end',usage:{inputTokens:10,outputTokens:2,totalTokens:12}});
emit({type:'status',phase:'turn_end',reason:{kind:'completed'}});emit({type:'final',text:'MOCK_CONNECTED'});
}
`);
  return entry;
}

test('DeepSeek consumes events, verifies request binding, records progress and reports approval blockers', async t => {
  const f = fixture(t), entry = syntheticCLI(f);
  for (const task of ['plain', 'BLOCK', 'MISMATCH']) {
    fs.writeFileSync(path.join(f.job, 'state.json'), JSON.stringify({ ...f.state, entry }));
    fs.writeFileSync(path.join(f.job, 'task.md'), task);
    if (task === 'MISMATCH') {
      await assert.rejects(exec(process.execPath, [path.join(scripts, 'deepseek-adapter.mjs'), f.job], { env: f.env }));
      continue;
    }
    await exec(process.execPath, [path.join(scripts, 'deepseek-adapter.mjs'), f.job], { env: f.env });
    const result = JSON.parse(fs.readFileSync(path.join(f.job, 'adapter-result.json'), 'utf8'));
    assert.equal(result.response, 'MOCK_CONNECTED');
    assert.equal(result.effortEvidence.runtimeConfirmed, 'high');
    assert.equal(result.effortEvidence.providerConfirmed, null);
    const progress = readProgress(f.job);
    assert.equal(progress.sessionId, 'session-fixture');
    assert.equal(progress.monitoring, 'subscribed');
    assert.ok(progress.reasoningCharacters > 0);
    assert.equal(progress.hostInteractionRequired, task === 'BLOCK');
    assert.equal(result.projection.status, task === 'BLOCK' ? 'error' : 'idle');
    assert.ok(!JSON.stringify(progress).includes('do not persist reasoning text'));
    assert.ok(!JSON.stringify(result).includes('SYNTHETIC_PRIVATE_KEY'));
  }
});

test('Bridge prepares, dispatches and natively continues DeepSeek while rebinding destinations', async t => {
  const f = fixture(t), entry = syntheticCLI(f), card = path.join(f.root, 'card.md');
  fs.writeFileSync(card, 'plain');
  const env = { ...f.env, DEEPSEEK_WORKER_ENTRY: entry };
  const args = ['--project', f.root, '--task-file', card, '--worker', 'deepseek', '--provider', f.state.provider,
    '--model', f.state.model, '--effort', 'high', '--mode', 'plan', '--read-scope', '[]'];
  const run = async (...options) => JSON.parse((await exec(process.execPath, [bridge, ...options], { env, timeout: 15000 })).stdout);
  const prepared = await run('prepare', ...args);
  assert.equal(prepared.inferenceDispatched, false);
  const first = await run('submit', ...args, '--prepared-ref', prepared.preparedRef, '--endpoint', prepared.destination.endpoint, '--request-id', 'first', '--wait', '3');
  assert.equal(first.status, 'ready_for_review');
  const checkpoint = JSON.parse(fs.readFileSync(path.join(first.job, 'checkpoint.json'), 'utf8'));
  assert.equal(checkpoint.resumeSupport, 'native');
  const fresh = await run('prepare', ...args);
  const next = await run('continue', ...args, '--job', first.job, '--prepared-ref', fresh.preparedRef, '--endpoint', fresh.destination.endpoint, '--request-id', 'continue', '--wait', '3');
  assert.equal(next.status, 'ready_for_review');
  const state = JSON.parse(fs.readFileSync(path.join(next.job, 'state.json'), 'utf8'));
  assert.equal(state.resume.sessionId, 'session-fixture');
  assert.equal(state.resume.runtimeProfile, path.join(first.job, 'deepseek-runtime'));
  const stale = await run('prepare', ...args);
  fs.writeFileSync(f.configFile, JSON.stringify({ ...f.config, baseURL: 'http://127.0.0.1:9001' }));
  await assert.rejects(run('submit', ...args, '--prepared-ref', stale.preparedRef, '--endpoint', stale.destination.endpoint, '--request-id', 'changed'), error => /destination changed/.test(error.stdout));
});

test('real installed DeepSeek Harness sends selected model/effort to a local mock and resumes the same session', { timeout: 60000, skip: !fs.existsSync(entryFor('deepseek')) }, async t => {
  const f = fixture(t), requests = [];
  let writeTarget = null, escalate = false;
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
    requests.push({ url: req.url, body });
    if (!req.url.endsWith('/messages')) { res.writeHead(404); res.end('{}'); return; }
    const message = { id: 'msg-mock', type: 'message', role: 'assistant', model: body.model,
      content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } };
    const hasResult = body.messages.some(m => Array.isArray(m.content) && m.content.some(x => x.type === 'tool_result'));
    const useTool = writeTarget && !hasResult;
    const toolInput = { file_path: writeTarget, content: 'HARNESS_WROTE_THIS',
      ...(escalate ? { sandbox_permissions: 'danger-full-access', justification: 'Synthetic blocked approval test' } : {}) };
    res.setHeader('Content-Type', 'text/event-stream');
    for (const [type, payload] of [
      ['message_start', { message }], ['content_block_start', { index: 0, content_block: useTool
        ? { type: 'tool_use', id: 'call-write', name: 'write', input: {} } : { type: 'text', text: '' } }],
      ['content_block_delta', { index: 0, delta: useTool ? { type: 'input_json_delta', partial_json: JSON.stringify(toolInput) }
        : { type: 'text_delta', text: 'MOCK_CONNECTED' } }], ['content_block_stop', { index: 0 }],
      ['message_delta', { delta: { stop_reason: useTool ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 2 } }], ['message_stop', {}],
    ]) res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...payload }) + '\n\n');
    res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const baseURL = 'http://127.0.0.1:' + server.address().port;
  fs.writeFileSync(f.configFile, JSON.stringify({ ...f.config, baseURL }));
  fs.writeFileSync(path.join(f.job, 'state.json'), JSON.stringify({ ...f.state, destination: { provider: f.state.provider, endpoint: baseURL } }));
  await exec(process.execPath, [path.join(scripts, 'deepseek-adapter.mjs'), f.job], { env: f.env, timeout: 25000 });
  const first = JSON.parse(fs.readFileSync(path.join(f.job, 'adapter-result.json'), 'utf8'));
  assert.equal(first.response, 'MOCK_CONNECTED'); assert.equal(first.projection.status, 'idle');
  assert.equal(first.effortEvidence.runtimeConfirmed, 'high');
  const secondJob = path.join(f.root, 'resumed'); fs.mkdirSync(secondJob);
  fs.writeFileSync(path.join(secondJob, 'state.json'), JSON.stringify({ ...f.state, id: 'resumed', job: secondJob,
    destination: { provider: f.state.provider, endpoint: baseURL }, resume: { mode: 'native', sessionId: first.sessionId, runtimeProfile: path.join(f.job, 'deepseek-runtime') } }));
  for (const file of ['prompt.md', 'task.md']) fs.copyFileSync(path.join(f.job, file), path.join(secondJob, file));
  await exec(process.execPath, [path.join(scripts, 'deepseek-adapter.mjs'), secondJob], { env: f.env, timeout: 25000 });
  const second = JSON.parse(fs.readFileSync(path.join(secondJob, 'adapter-result.json'), 'utf8'));
  assert.equal(second.sessionId, first.sessionId); assert.equal(second.projection.status, 'idle');
  assert.equal(requests.length, 2);
  for (const { body } of requests) {
    assert.equal(body.model, f.state.model);
    assert.equal(body.output_config.effort, 'high');
    assert.ok(body.tools.every(tool => ['read', 'glob', 'grep'].includes(tool.name)), JSON.stringify(body.tools.map(x => x.name)));
  }
  writeTarget = path.join(f.root, 'produced.txt');
  for (const denied of [false, true]) {
    const job = path.join(f.root, denied ? 'denied' : 'edit'); fs.mkdirSync(job);
    const project = path.join(f.root, denied ? 'denied-project' : 'edit-project'); fs.mkdirSync(project);
    writeTarget = denied ? path.join(f.root, 'outside-project.txt') : path.join(project, 'produced.txt');
    escalate = denied;
    fs.writeFileSync(path.join(job, 'state.json'), JSON.stringify({ ...f.state, id: path.basename(job), job, project, mode: 'edit',
      destination: { provider: f.state.provider, endpoint: baseURL } }));
    for (const file of ['prompt.md', 'task.md']) fs.copyFileSync(path.join(f.job, file), path.join(job, file));
    await exec(process.execPath, [path.join(scripts, 'deepseek-adapter.mjs'), job], { env: f.env, timeout: 25000 });
    const result = JSON.parse(fs.readFileSync(path.join(job, 'adapter-result.json'), 'utf8'));
    if (denied) {
      assert.equal(fs.existsSync(writeTarget), false);
      assert.equal(result.projection.status, 'error', JSON.stringify(requests.at(-1).body.messages.at(-1)));
      assert.equal(readProgress(job).hostInteractionRequired, true);
    } else {
      assert.equal(fs.readFileSync(writeTarget, 'utf8'), 'HARNESS_WROTE_THIS');
      assert.equal(result.projection.status, 'idle');
      assert.ok(readProgress(job).tools.completed > 0);
    }
  }
});
