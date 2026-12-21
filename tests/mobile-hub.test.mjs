import assert from 'node:assert/strict';
import test from 'node:test';
import https from 'node:https';
import tls from 'node:tls';
import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMobileHub } from '../plugins/agent-bridge/scripts/mobile-hub.mjs';

function fixture(t, options = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-mobile-')));
  const webRoot = path.join(dir, 'web'), calls = [];
  fs.mkdirSync(webRoot);
  fs.writeFileSync(path.join(webRoot, 'index.html'), '<html>fixture</html>');
  const hub = createMobileHub({ webRoot, host: '127.0.0.1', certPath: null, keyPath: null,
    call(method, params, device) { calls.push({ method, params, device }); return { ok: true }; }, ...options });
  t.after(async () => { await hub.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, webRoot, hub, calls };
}

// Read only the certificate over an untrusted connection. Pin the local
// desktop's fingerprint before sending even synthetic pairing credentials.
async function client(hub) {
  const { host, port, url, code, fingerprint } = await hub.start();
  assert.equal(host, '127.0.0.1');
  const socket = tls.connect({ host, port, rejectUnauthorized: false });
  await once(socket, 'secureConnect');
  const leaf = new X509Certificate(socket.getPeerCertificate().raw);
  socket.destroy();
  assert.equal(leaf.fingerprint256, fingerprint);
  assert.equal(leaf.checkIP(host), host);
  const ca = leaf.toString();
  function request(route, data, headers = {}) {
    const body = data === undefined ? null : JSON.stringify(data);
    return new Promise((resolve, reject) => {
      const req = https.request({ host, port, ca, agent: false, path: route, method: body ? 'POST' : 'GET',
        // Check the listener IP even when testing a deliberately wrong HTTP Host.
        checkServerIdentity: (_, cert) => tls.checkServerIdentity(host, cert),
        headers: { ...(body ? { Origin: url, 'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(body) } : {}), ...headers } }, async res => {
        let text = '';
        for await (const chunk of res) text += chunk;
        resolve({ status: res.statusCode, headers: res.headers, text, data: body ? JSON.parse(text) : null });
      });
      req.on('error', reject);
      req.end(body);
    });
  }
  const pair = (value = code) => request('/pair', { code: value, name: '测试手机' });
  const rpc = (token, method, params = {}) => request('/rpc', { method, params }, { Authorization: 'Bearer ' + token });
  return { request, pair, rpc, code, url, leaf };
}

test('disabled by default, explicit loopback, trusted certificate, one-time pairing, restart and revoke', async t => {
  const { hub, calls } = fixture(t);
  assert.equal(hub.status().running, false);
  assert.equal(hub.status().code, null);
  const { request, code, url, leaf, rpc, pair } = await client(hub);
  assert.equal(hub.status().selfSigned, true);
  assert.equal(leaf.ca, false);
  assert.ok(Date.parse(leaf.validTo) - Date.now() <= 86400000);
  assert.match(code, /^[A-Za-z0-9_-]{22}$/);
  assert.ok(!url.includes(code));
  const attempts = await Promise.all([pair(), pair()]);
  assert.deepEqual(attempts.map(a => a.status).sort(), [200, 403]);
  const token = attempts.find(a => a.status === 200).data.token;
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  const info = hub.status();
  assert.equal(info.code, null);
  assert.equal(info.devices.length, 1);
  assert.ok(!JSON.stringify(info).includes(token));
  assert.equal(info.devices[0].name, '测试手机');
  const id = info.devices[0].id;
  assert.equal((await rpc(token, 'inbox')).data.result.ok, true);
  assert.equal(calls[0].device, id);
  const next = await hub.start();
  assert.notEqual(code, next.code);
  assert.equal(url, next.url);
  assert.equal((await pair()).status, 403);
  const second = (await pair(next.code)).data.token;
  assert.equal(hub.revoke(id).devices.length, 1);
  assert.equal((await rpc(token, 'inbox')).status, 401);
  assert.equal((await rpc(second, 'disconnect')).status, 200);
  assert.equal((await rpc(second, 'inbox')).status, 401);
  assert.equal(hub.status().devices.length, 0);
  await hub.stop();
  await assert.rejects(request('/'), /ECONNREFUSED|ECONNRESET/);
  const fresh = await client(hub);
  assert.equal((await fresh.rpc(token, 'inbox')).status, 401);
  assert.notEqual(fresh.leaf.fingerprint256, leaf.fingerprint256);
});

test('attempt cap, clock expiry, credential lifetime and short-lived pairing refresh', async t => {
  const { hub } = fixture(t);
  const { pair, rpc } = await client(hub);
  for (let n = 0; n < 5; n++) assert.equal((await pair('bad-code')).status, 403);
  assert.equal(hub.status().code, null);
  assert.equal((await pair()).status, 403);
  const clock = Date.now();
  let now = clock;
  t.mock.method(Date, 'now', () => now);
  const a = await hub.start();
  now += 180001;
  assert.equal((await pair(a.code)).status, 403);
  const { token } = (await pair((await hub.start()).code)).data;
  assert.equal((await rpc(token, 'mobileUsage')).status, 200);
  now += 8 * 3600000;
  assert.equal((await rpc(token, 'inbox')).status, 401);
  assert.deepEqual(hub.status().devices, []);
});

test('only validated, authenticated chat RPC can reach the injected handler', async t => {
  const { hub, calls } = fixture(t);
  const { request, pair, rpc } = await client(hub);
  assert.equal((await request('/rpc', { method: 'inbox', params: {} })).status, 401);
  const { token } = (await pair()).data;
  const create = { title: '问题', bots: ['bot1', 'bot2'], hybrid: true, confirmed: true };
  const send = { id: 'abc', to: 'bot1', text: '仅测试', requestId: '1'.repeat(32), confirmed: true, version: 'a'.repeat(64) };
  for (const [method, p] of [['createChat', create], ['sendChat', send], ['disablePeer', { id: 'abc' }], ['inbox', {}], ['mobileUsage', {}]]) {
    assert.equal((await rpc(token, method, p)).status, 200);
  }
  assert.equal(calls.length, 5);
  for (const method of ['open','read','write','close','share','resize','snapshot','start','revoke','stop','dispatch_task','constructor','toString']) {
    assert.equal((await rpc(token, method)).status, 403);
  }
  for (const [method, p] of [['createChat', { ...create, confirmed: false }], ['sendChat', { ...send, project: '/tmp' }],
    ['sendChat', { ...send, version: 'bad' }], ['sendChat', { ...send, to: '../../outside' }],
    ['disablePeer', { id: 'abc', enabled: true }], ['inbox', { deviceId: 'other' }]]) {
    assert.equal((await rpc(token, method, p)).status, 403);
  }
  assert.equal(calls.length, 5);
});

test('same-origin JSON only, bounded requests and no exposure of private files', async t => {
  const { hub, dir, webRoot } = fixture(t);
  const { request, code } = await client(hub);
  const html = await request('/');
  assert.equal(html.status, 200);
  assert.equal(html.text, '<html>fixture</html>');
  assert.equal(html.headers['cache-control'], 'no-store');
  assert.match(html.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.equal(html.headers['access-control-allow-origin'], undefined);
  for (const h of [{ Host: 'attacker.invalid' }, { Origin: 'null' }, { Origin: 'https://elsewhere.invalid' },
    { 'Sec-Fetch-Site': 'cross-site' }, { 'X-Forwarded-For': '10.0.0.1' }]) {
    assert.equal((await request('/pair', { name: 'a', code }, h)).status, 403);
  }
  assert.equal((await request('/pair', { name: 'a', code }, { 'Content-Type': 'text/plain' })).status, 400);
  assert.equal((await request('/pair', { name: 'a'.repeat(50000), code })).status, 400);
  assert.equal(hub.status().code, code);
  fs.writeFileSync(path.join(dir, 'secret'), 'PRIVATE');
  fs.symlinkSync(path.join(dir, 'secret'), path.join(webRoot, 'main.dart.js'));
  fs.linkSync(path.join(dir, 'secret'), path.join(webRoot, 'version.json'));
  fs.writeFileSync(path.join(webRoot, 'passwd.txt'), 'PRIVATE');
  for (const file of ['/../secret','/%2e%2e/secret','//secret','/main.dart.js','/version.json','/passwd.txt','/index.html?token=bad']) {
    const res = await request(file);
    assert.equal(res.status, 404);
    assert.doesNotMatch(res.text, /PRIVATE/);
  }
  for (const file of ['NotoSansSC.ttf','OFL.txt','flutter_bootstrap.js','canvaskit/chromium/canvaskit.wasm','assets/AssetManifest.bin.json']) {
    fs.mkdirSync(path.dirname(path.join(webRoot, file)), { recursive: true });
    fs.writeFileSync(path.join(webRoot, file), 'asset');
    assert.equal((await request('/' + file)).text, 'asset');
  }
});

test('reject wildcard and public hosts, support a user-supplied certificate with matching IP and key', async t => {
  const { webRoot, dir } = fixture(t);
  for (const host of ['0.0.0.0','::','localhost','8.8.8.8','::ffff:127.0.0.1']) {
    const hub = createMobileHub({ webRoot, host });
    await assert.rejects(hub.start(), /private IPv4/);
    assert.equal(hub.status().running, false);
  }
  const certPath = path.join(dir, 'cert.pem'), keyPath = path.join(dir, 'key.pem');
  execFileSync('/usr/bin/openssl', ['req', '-newkey', 'rsa:2048', '-x509', '-nodes', '-days', '1', '-subj', '/CN=fixture',
    '-addext', 'subjectAltName=IP:127.0.0.1', '-out', certPath, '-keyout', keyPath],
    { stdio: 'ignore', cwd: dir, env: { PATH: '/usr/bin:/bin' } });
  await assert.rejects(createMobileHub({ webRoot, host: '127.0.0.1', certPath, keyPath: null }).start());
  const hub = createMobileHub({ webRoot, host: '127.0.0.1', certPath, keyPath });
  t.after(() => hub.stop());
  const { leaf } = await client(hub);
  assert.equal(leaf.fingerprint256, new X509Certificate(fs.readFileSync(certPath)).fingerprint256);
});

test('revoking a device also suppresses responses to in-flight calls and runtime errors stay private', async t => {
  let resume;
  const { hub } = fixture(t, { call: method => {
    if (method === 'mobileUsage') throw new Error('PRIVATE diagnostic');
    return new Promise(resolve => { resume = resolve; });
  } });
  const { pair, rpc } = await client(hub);
  const { token } = (await pair()).data;
  const error = await rpc(token, 'mobileUsage');
  assert.equal(error.status, 400);
  assert.doesNotMatch(error.text, /PRIVATE/);
  const pending = rpc(token, 'inbox');
  for (let n = 0; !resume && n < 200; n++) await new Promise(resolve => setTimeout(resolve, 5));
  hub.revoke(hub.status().devices[0].id);
  resume({ secret: 'PRIVATE' });
  const result = await pending;
  assert.equal(result.status, 401);
  assert.doesNotMatch(result.text, /PRIVATE/);
});
