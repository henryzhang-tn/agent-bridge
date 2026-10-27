import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readCodexConfiguration } from '../plugins/agent-bridge/scripts/codex-config.mjs';

function fixture(t, { stall, always = false, ignoreTerm = false, malformed = false, rpcError = false, exitAt, stallSecondInitialize = false, interaction = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-config-diagnostics-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const entry = path.join(root, 'runtime.mjs');
  fs.writeFileSync(entry, `
import fs from 'node:fs';
import readline from 'node:readline';
const options = ${JSON.stringify({ stall, always, ignoreTerm, malformed, rpcError, exitAt, stallSecondInitialize, interaction })};
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const previous = fs.existsSync('processes.jsonl') ? fs.readFileSync('processes.jsonl','utf8').trim().split('\\n').map(JSON.parse) : [];
const attempt = previous.length + 1;
fs.appendFileSync('processes.jsonl', JSON.stringify({pid:process.pid,attempt,previousAlive:previous.some(p=>alive(p.pid))})+'\\n');
if (options.ignoreTerm) { process.on('SIGTERM', ()=>{}); setInterval(()=>{},1000); }
const send = value => process.stdout.write(JSON.stringify(value)+'\\n');
readline.createInterface({input:process.stdin}).on('line', line=>{
  const message = JSON.parse(line);
  fs.appendFileSync('requests.jsonl', JSON.stringify({attempt,...message})+'\\n');
  if (!message.id) return;
  if (message.method === options.exitAt) {
    process.stderr.write('PRIVATE_RUNTIME_CONFIGURATION');
    process.exit(19);
  }
  if (message.method === options.stall && (options.always || attempt === 1)) return;
  if (options.stallSecondInitialize && attempt === 2 && message.method === 'initialize') return;
  if (options.interaction && message.method === 'initialize') return send({id:message.id,method:'account/requestPermission',params:{token:'PRIVATE_ACCOUNT_TOKEN'}});
  if (options.rpcError && message.method === 'config/read') return send({id:message.id,error:{message:'PRIVATE_RUNTIME_CONFIGURATION',data:{token:'PRIVATE_ACCOUNT_TOKEN'}}});
  if (options.malformed && message.method === 'account/read') return send({id:message.id,result:{account:'PRIVATE_ACCOUNT_TOKEN'}});
  if (message.method === 'initialize') return send({id:message.id,result:{}});
  if (message.method === 'config/read') return send({id:message.id,result:{config:{model_provider:'openai',unrelatedPrivateSetting:'PRIVATE_RUNTIME_CONFIGURATION'}}});
  if (message.method === 'account/read') return send({id:message.id,result:{account:{type:'chatgpt',token:'PRIVATE_ACCOUNT_TOKEN',email:'PRIVATE_EMAIL'}}});
});`);
  return { root, env: { ...process.env, CODEX_WORKER_ENTRY: entry },
    processes: () => fs.readFileSync(path.join(root, 'processes.jsonl'), 'utf8').trim().split('\n').map(JSON.parse),
    requests: () => fs.readFileSync(path.join(root, 'requests.jsonl'), 'utf8').trim().split('\n').map(JSON.parse),
  };
}

const timings = { totalTimeoutMs: 2500, rpcTimeoutMs: 200, shutdownTimeoutMs: 60 };
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
function assertStopped(f) {
  for (const process of f.processes()) {
    assert.equal(process.previousAlive, false, 'a retry must wait for the previous process to stop');
    assert.equal(alive(process.pid), false, 'configuration process must be reaped');
  }
}

test('configuration API remains compatible, records each phase and strips account details', async t => {
  const f = fixture(t);
  const result = await readCodexConfiguration(f.root, f.env, timings);
  assert.equal(result.config.model_provider, 'openai');
  assert.deepEqual(result.account, { type: 'chatgpt' });
  assert.deepEqual(result.timings.map(item => [item.attempt, item.stage, item.status]), [
    [1, 'initialize', 'ok'], [1, 'config/read', 'ok'], [1, 'account/read', 'ok'],
  ]);
  assert.ok(result.timings.every(item => item.durationMs >= 0));
  assert.ok(!JSON.stringify(result.timings).includes('PRIVATE'));
  assert.deepEqual(f.requests().map(item => item.method), ['initialize', 'initialized', 'config/read', 'account/read']);
  assert.deepEqual(f.requests().find(item => item.method === 'account/read').params, { refreshToken: false });
  assertStopped(f);
});

for (const stage of ['config/read', 'account/read']) {
  test(`${stage} timeout permits exactly one clean process restart`, async t => {
    const f = fixture(t, { stall: stage });
    const result = await readCodexConfiguration(f.root, f.env, timings);
    assert.equal(result.account.type, 'chatgpt');
    assert.equal(f.processes().length, 2);
    assert.deepEqual(result.timings.filter(item => item.status === 'timeout').map(item => [item.attempt, item.stage]), [[1, stage]]);
    assert.equal(result.timings.at(-1).attempt, 2);
    assert.equal(f.requests().filter(item => item.method === 'initialize').length, 2);
    assertStopped(f);
  });
}

test('initialize timeout reports the precise stage and never retries', async t => {
  const f = fixture(t, { stall: 'initialize', always: true });
  await assert.rejects(readCodexConfiguration(f.root, f.env, timings), error => {
    assert.deepEqual(error.failure, { kind: 'timeout', code: 'codex_configuration_rpc_timeout', stage: 'initialize', retryable: false });
    assert.match(error.message, /initialize timed out/);
    assert.equal(error.timings.length, 1);
    assert.ok(!JSON.stringify(error).includes('PRIVATE'));
    return true;
  });
  assert.equal(f.processes().length, 1);
  assertStopped(f);
});

test('repeated read timeout stops after the second attempt and does not leak configuration', async t => {
  const f = fixture(t, { stall: 'account/read', always: true });
  await assert.rejects(readCodexConfiguration(f.root, f.env, timings), error => {
    assert.deepEqual(error.failure, { kind: 'timeout', code: 'codex_configuration_rpc_timeout', stage: 'account/read', retryable: false });
    assert.equal(error.timings.filter(item => item.status === 'timeout').length, 2);
    assert.ok(!JSON.stringify(error).includes('PRIVATE'));
    assert.ok(!error.message.includes('PRIVATE'));
    return true;
  });
  assert.equal(f.processes().length, 2);
  assertStopped(f);
});

test('a retry that times out during initialize stops without another restart', async t => {
  const f = fixture(t, { stall: 'config/read', stallSecondInitialize: true });
  await assert.rejects(readCodexConfiguration(f.root, f.env, timings), error => {
    assert.equal(error.failure.stage, 'initialize');
    assert.equal(error.failure.kind, 'timeout');
    assert.equal(error.failure.retryable, false);
    return true;
  });
  assert.equal(f.processes().length, 2);
  assertStopped(f);
});

test('bounded cleanup force-stops an unresponsive process before restart', async t => {
  const f = fixture(t, { stall: 'config/read', ignoreTerm: true });
  await readCodexConfiguration(f.root, f.env, timings);
  assert.equal(f.processes().length, 2);
  assertStopped(f);
});

test('overall budget bounds retry work and shutdown together', async t => {
  const f = fixture(t, { stall: 'account/read', always: true, ignoreTerm: true });
  const started = Date.now();
  await assert.rejects(readCodexConfiguration(f.root, f.env, {
    totalTimeoutMs: 650, rpcTimeoutMs: 200, shutdownTimeoutMs: 50,
  }), error => {
    assert.equal(error.failure.kind, 'timeout');
    assert.equal(error.failure.retryable, false);
    assert.ok(error.timings.length > 0);
    return true;
  });
  assert.ok(Date.now() - started < 1200, 'wall-clock budget includes process shutdown with scheduling tolerance');
  assert.ok(f.processes().length <= 2);
  assertStopped(f);
});

test('RPC errors, malformed account data and process exits are startup failures without retries or secret values', async t => {
  for (const options of [{ rpcError: true }, { malformed: true }, { exitAt: 'config/read' }]) {
    const f = fixture(t, options);
    await assert.rejects(readCodexConfiguration(f.root, f.env, timings), error => {
      assert.equal(error.failure.kind, 'startup');
      assert.equal(error.failure.stage, options.malformed ? 'account/read' : 'config/read');
      assert.equal(error.failure.retryable, false);
      assert.ok(!error.message.includes('PRIVATE'));
      assert.ok(!JSON.stringify(error).includes('PRIVATE'));
      return true;
    });
    assert.equal(f.processes().length, 1);
    assertStopped(f);
  }
});

test('unavailable executable reports initialize startup failure without exposing its path', async t => {
  const f = fixture(t);
  await assert.rejects(readCodexConfiguration(f.root, { ...f.env, CODEX_WORKER_ENTRY: path.join(f.root, 'PRIVATE_MISSING_BINARY') }, timings), error => {
    assert.equal(error.failure.kind, 'startup');
    assert.equal(error.failure.stage, 'initialize');
    assert.equal(error.failure.code, 'codex_configuration_spawn_failed');
    assert.ok(!error.message.includes('PRIVATE'));
    return true;
  });
});

test('native runtime interaction cannot be mistaken for an initialize acknowledgement', async t => {
  const f = fixture(t, { interaction: true });
  await assert.rejects(readCodexConfiguration(f.root, f.env, timings), error => {
    assert.equal(error.failure.code, 'codex_configuration_interaction_required');
    assert.equal(error.failure.stage, 'initialize');
    assert.ok(!JSON.stringify(error).includes('PRIVATE'));
    return true;
  });
  assert.equal(f.processes().length, 1);
  assert.deepEqual(f.requests().map(item => item.method), ['initialize']);
  assertStopped(f);
});
