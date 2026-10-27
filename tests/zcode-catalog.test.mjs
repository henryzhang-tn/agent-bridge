import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import {
  diagnoseZcodeCatalog, diagnoseZcodeFailure, parseZcodeCatalog, zcodeCatalogResult,
  zcodeControlRequest, zcodeError, zcodeRuntimeMetadata,
} from '../plugins/agent-bridge/scripts/zcode-catalog.mjs';

const exec = promisify(execFile);
const adapter = fileURLToPath(new URL('../plugins/agent-bridge/scripts/zcode-protocol.mjs', import.meta.url));
const descriptor = { ref: { providerId: 'account:synthetic', modelId: 'model-full' },
  reasoning: { levels: [{ value: 'high' }] } };
const snapshot = available => ({ session: { sessionId: 'sess_synthetic', status: 'idle' },
  settings: { model: { available } }, projection: { status: 'idle' }, messages: [] });

function fixture(t, scenario) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-zcode-catalog-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const entry = path.join(root, 'runtime.mjs'), builtin = path.join(root, 'builtin.json');
  const personal = path.join(root, 'personal.json');
  fs.writeFileSync(personal, 'not-json PRIVATE_CREDENTIAL_MUST_NOT_BE_READ');
  fs.writeFileSync(builtin, JSON.stringify({ config: { providerConfigRules: {
    providerRules: [{ providerId: descriptor.ref.providerId, config: { access: { type: 'zhipu-account' } } }],
  } } }));
  fs.writeFileSync(entry, `
import fs from 'node:fs';
import readline from 'node:readline';
const scenario = ${JSON.stringify(scenario)};
const model = ${JSON.stringify(descriptor)};
const snap = ${snapshot.toString()};
const send = message => process.stdout.write(JSON.stringify(message) + '\\n');
let createId;
readline.createInterface({input:process.stdin}).on('line', line => {
  const message = JSON.parse(line);
  fs.appendFileSync('requests.jsonl', JSON.stringify(message) + '\\n');
  if (message.method === 'session/create') {
    createId = message.id;
    send({id:'preferences',method:'session/requestRuntimePreferences'});
  } else if (message.id === 'preferences') {
    send({id:createId,result:scenario === 'missing-schema' ? {session:{sessionId:'sess_synthetic'}} : snap(scenario === 'normal' || scenario === 'auth' ? [model] : [])});
  } else if (message.method === 'session/read') {
    if (scenario === 'refresh-unsupported') send({id:message.id,error:{code:-32601,message:'unsupported'}});
    else if (scenario === 'malformed-refresh') send({id:message.id,result:{session:{sessionId:'sess_synthetic'}}});
    else send({id:message.id,result:snap(scenario === 'hydrate' ? [model] : [])});
  } else if (message.method === 'session/setModel') send({id:message.id,result:snap([model])});
  else if (message.method === 'session/subscribe') send({id:message.id,result:{events:[]}});
  else if (message.method === 'session/send') {
    send({id:'native-auth',method:'interaction/requestProviderRuntimeHeaders',
      params:{providerId:'account:synthetic',PRIVATE:'do-not-copy-this-credential'}});
  } else if (message.method === 'session/close') send({id:message.id,result:{closed:true}});
});`);
  const env = { ...process.env, ZCODE_WORKER_ENTRY: entry,
    ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: builtin, ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: personal };
  return { root, entry, env,
    requests: () => fs.readFileSync(path.join(root, 'requests.jsonl'), 'utf8').trim().split('\n').map(JSON.parse),
    discover: () => exec(process.execPath, [adapter, '--models', root], { cwd: root, env, timeout: 10000 }),
  };
}

test('catalog distinguishes malformed protocol from a valid empty model list', () => {
  assert.deepEqual(parseZcodeCatalog(snapshot([])).available, []);
  for (const value of [{}, snapshot(null), snapshot([{}]), snapshot([{ ...descriptor, reasoning: { levels: ['high'] } }])]) {
    assert.throws(() => parseZcodeCatalog(value), error => error.diagnostic.code === 'protocol_schema_mismatch');
  }
  const runtime = { builtinMetadata: 'present', personalConfiguration: 'present', accountProvidersConfigured: true };
  const diagnosis = diagnoseZcodeCatalog(parseZcodeCatalog(snapshot([])), runtime);
  assert.equal(diagnosis.code, 'empty_model_catalog');
  assert.equal(diagnosis.possibleCause, 'native_account_bridge_required');
  assert.equal(diagnosis.retryable, false);
  assert.equal(diagnoseZcodeCatalog(parseZcodeCatalog(snapshot([])), { ...runtime, builtinMetadata: 'missing' }).code,
    'provider_configuration_unavailable');
});

test('native metadata does not parse personal credentials or claim quota/entitlement', t => {
  const f = fixture(t, 'empty');
  const runtime = zcodeRuntimeMetadata(f.env, f.entry);
  assert.equal(runtime.personalConfiguration, 'present', 'the personal file is deliberately invalid JSON');
  assert.equal(runtime.accountProvidersConfigured, true);
  const result = zcodeCatalogResult(parseZcodeCatalog(snapshot([descriptor])), runtime);
  assert.equal(result.status, 'available');
  assert.equal(result.authentication.subscriptionEntitlement, 'unknown');
  assert.equal(result.authentication.quota, 'unknown');
  assert.equal(result.authentication.credentialsReadByBridge, false);
  assert.ok(!JSON.stringify(result).includes('PRIVATE'));
});

test('control retry is bounded and never replays session creation, selection or inference', async () => {
  for (const method of ['session/read', 'session/usage', 'session/create', 'session/setModel', 'session/send']) {
    let calls = 0;
    const request = async () => {
      calls++;
      throw zcodeError('control_rpc_timeout', method, 'timeout');
    };
    await assert.rejects(zcodeControlRequest(request, method, {}, { retries: 100 }), /timeout/);
    assert.equal(calls, ['session/read', 'session/usage'].includes(method) ? 2 : 1);
  }
  let calls = 0;
  await assert.rejects(zcodeControlRequest(async () => {
    calls++;
    throw Object.assign(new Error('auth failure'), { code: 401 });
  }, 'session/read', {}));
  assert.equal(calls, 1, 'only timeouts are retried');
  assert.equal(diagnoseZcodeFailure({ code: -32602 }, 'session/create').code, 'protocol_incompatible');
});

test('real adapter returns explicit empty-catalog diagnostics after one no-inference refresh', async t => {
  const f = fixture(t, 'empty');
  const result = JSON.parse((await f.discover()).stdout);
  assert.equal(result.status, 'needs_attention');
  assert.equal(result.diagnostics.code, 'empty_model_catalog');
  assert.equal(result.diagnostics.possibleCause, 'native_account_bridge_required');
  assert.equal(result.authentication.status, 'unknown');
  assert.ok(result.timings.every(timing => timing.durationMs >= 0));
  const methods = f.requests().map(message => message.method).filter(Boolean);
  assert.deepEqual(methods, ['session/create', 'session/read', 'session/close']);
});

test('real adapter accepts asynchronously hydrated models and never falls back to metadata IDs', async t => {
  const f = fixture(t, 'hydrate');
  const result = JSON.parse((await f.discover()).stdout);
  assert.equal(result.status, 'available');
  assert.equal(result.models[0].provider_id, 'account:synthetic');
  assert.equal(result.models[0].model, 'model-full');
  assert.deepEqual(result.models[0].reasoning_levels, ['high']);
  assert.equal(f.requests().filter(message => message.method === 'session/read').length, 1);
  assert.equal(f.requests().some(message => message.method === 'session/send'), false);
});

test('valid models skip refresh; unsupported refresh preserves an honest empty catalog', async t => {
  const normal = fixture(t, 'normal');
  assert.equal(JSON.parse((await normal.discover()).stdout).models.length, 1);
  assert.equal(normal.requests().some(message => message.method === 'session/read'), false);
  const unsupported = fixture(t, 'refresh-unsupported');
  const result = JSON.parse((await unsupported.discover()).stdout);
  assert.equal(result.diagnostics.code, 'empty_model_catalog');
  assert.equal(result.timings.find(timing => timing.method === 'session/read').status, 'error');
});

test('missing schema and malformed refresh fail distinctly before any prompt', async t => {
  for (const scenario of ['missing-schema', 'malformed-refresh']) {
    const f = fixture(t, scenario);
    await assert.rejects(f.discover(), error => {
      assert.match(error.stderr, /protocol_schema_mismatch/);
      assert.match(error.stderr, /model_catalog/);
      return true;
    });
    assert.equal(f.requests().some(message => message.method === 'session/send'), false);
  }
});

test('native account callback fails closed without copying credentials or replaying prompt', async t => {
  const f = fixture(t, 'auth');
  const job = path.join(f.root, 'job'); fs.mkdirSync(job);
  fs.writeFileSync(path.join(job, 'state.json'), JSON.stringify({
    project: f.root, entry: f.entry, mode: 'plan', provider: descriptor.ref.providerId,
    model: descriptor.ref.modelId, effort: 'high',
  }));
  fs.writeFileSync(path.join(job, 'prompt.md'), 'Synthetic prompt, no external runtime.');
  await assert.rejects(exec(process.execPath, [adapter, job], { cwd: f.root, env: f.env, timeout: 10000 }), error => {
    assert.match(error.stderr, /native_account_bridge_required/);
    assert.ok(!error.stderr.includes('do-not-copy'));
    return true;
  });
  const diagnostic = JSON.parse(fs.readFileSync(path.join(job, 'adapter-diagnostic.json'), 'utf8'));
  assert.equal(diagnostic.code, 'native_account_bridge_required');
  assert.equal(diagnostic.stage, 'native_authentication');
  assert.equal(fs.statSync(path.join(job, 'adapter-diagnostic.json')).mode & 0o777, 0o600);
  assert.equal(f.requests().filter(message => message.method === 'session/send').length, 1);
  const reply = f.requests().find(message => message.id === 'native-auth');
  assert.ok(reply.error);
  assert.equal(reply.result, undefined);
  assert.ok(!fs.readFileSync(path.join(job, 'protocol-events.jsonl'), 'utf8').includes('do-not-copy'));
});
