import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import tls from 'node:tls';
import { createInbox } from '../plugins/agent-bridge/scripts/conversation-inbox.mjs';
import { nextInput, queueExcerpt } from '../plugins/agent-bridge/scripts/live-channel.mjs';
import { createNativeInbox } from '../plugins/agent-bridge/scripts/native-inbox.mjs';
import { createPanel } from '../plugins/agent-bridge/scripts/panel-server.mjs';
import { fixture, write } from './fixtures/panel-example.mjs';

function database(file, setup) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try { setup(db); } finally { db.close(); }
}

function example(t) {
  const { project, add, save } = fixture(t);
  const { g, jobs: [active, finished] } = add('hybrid');
  g.attempts[0].status = 'running';
  g.review = null;
  for (const [index, message] of g.messages.entries()) message.body = 'Peer discussion ' + index;
  save(g);
  // Only a local queue is live. Nothing here starts a worker or invokes a model.
  Object.assign(active, { status: 'running', transport: 'codex', liveInput: 'turn/steer', childPid: process.pid,
    destination: { endpoint: 'http://127.0.0.1:1/offline' } });
  write(path.join(active.job, 'state.json'), active);
  fs.writeFileSync(path.join(active.job, 'task.md'), 'Public brief');
  fs.writeFileSync(path.join(finished.job, 'result.md'), 'Public result\nBlockers: PRIVATE');
  for (const file of ['prompt.md', 'stderr.log']) fs.writeFileSync(path.join(active.job, file), 'PRIVATE');
  queueExcerpt(finished, 'PRIVATE terminal', 'a'.repeat(64));
  const hidden = add('standard').jobs[0];
  fs.writeFileSync(path.join(hidden.job, 'task.md'), 'UNSELECTED goal');

  const codexHome = path.join(project, 'codex'), zcodeHome = path.join(project, 'zcode');
  const thread = '11111111-2222-7333-8444-555555555555', now = 1797408000000;
  const file = path.join(codexHome, 'sessions/2026/12/16', 'rollout-2026-12-16T10-00-00-' + thread + '.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { id: thread, base_instructions: 'PRIVATE' } }) + '\n');
  const append = (type, message) => fs.appendFileSync(file, JSON.stringify({ type: 'event_msg', payload: { type, message } }) + '\n');
  append('user_message', 'Codex question');
  append('agent_reasoning', 'PRIVATE');
  append('agent_message', 'Codex reply');
  database(path.join(codexHome, 'state_5.sqlite'), db => {
    db.exec(`CREATE TABLE threads(id TEXT, updated_at_ms INTEGER, updated_at INTEGER, archived INTEGER DEFAULT 0,
      source TEXT DEFAULT 'vscode', thread_source TEXT DEFAULT 'user', originator TEXT, attached_thread_parent_id TEXT,
      rollout_path TEXT, title TEXT DEFAULT 'PRIVATE', preview TEXT DEFAULT 'PRIVATE')`);
    db.prepare('INSERT INTO threads(id,updated_at_ms,rollout_path) VALUES(?,?,?)').run(thread, now, file);
  });
  database(path.join(zcodeHome, 'v2/tasks-index.sqlite'), db => {
    db.exec(`CREATE TABLE tasks(task_id TEXT, updated_at INTEGER, deleted INTEGER DEFAULT 0, archived INTEGER DEFAULT 0,
      cli_deleted INTEGER DEFAULT 0, cron_automation_id TEXT, off_peak_task_id TEXT, title TEXT DEFAULT 'PRIVATE')`);
    db.prepare("INSERT INTO tasks(task_id,updated_at) VALUES('sess_fixture',?)").run(now);
  });
  database(path.join(zcodeHome, 'cli/db/db.sqlite'), db => {
    db.exec(`CREATE TABLE session(id TEXT, task_type TEXT DEFAULT 'interactive', time_updated INTEGER,
      time_deleted INTEGER, time_archived INTEGER, revert TEXT);
      CREATE TABLE message(id TEXT, session_id TEXT, data TEXT, time_created INTEGER, sequence INTEGER);
      CREATE TABLE part(id TEXT, message_id TEXT, session_id TEXT, data TEXT, time_created INTEGER, sequence INTEGER);
      INSERT INTO message VALUES('m1','sess_fixture','{"role":"user"}',1,1);
      INSERT INTO part VALUES('p1','m1','sess_fixture','{"type":"text","text":"Z Code question"}',2,1);
      INSERT INTO part VALUES('p2','m1','sess_fixture','{"type":"tool","text":"PRIVATE"}',3,2);`);
    db.prepare("INSERT INTO session(id,time_updated) VALUES('sess_fixture',?)").run(now);
  });
  return { project, active, append, native: createNativeInbox({ codexHome, zcodeHome }) };
}

function selections({ sources }) {
  return {
    bridge: sources.find(s => s.title === 'hybrid').id,
    hidden: sources.find(s => s.title === 'standard').id,
    codex: sources.find(s => s.platform === 'Codex').id,
    zcode: sources.find(s => s.platform === 'Z Code').id,
  };
}

test('only desktop-selected sources contribute messages, tasks, destinations and usage', async t => {
  const { project, native } = example(t);
  const reads = t.mock.method(native, 'open');
  const inbox = createInbox(project, { archiveRoot:project+'/archive', native, botFile: null });
  t.after(() => inbox.close());
  const index = await inbox.sources();
  const { bridge, codex, zcode } = selections(index);
  assert.ok(index.sources.every(s => !s.enabled));
  assert.doesNotMatch(JSON.stringify(index), /PRIVATE|UNSELECTED|question|Public|Peer discussion/);
  assert.throws(() => inbox.authorize({ id: 'unknown', enabled: true }));
  assert.throws(() => inbox.authorize({ id: bridge, enabled: 'true' }));
  assert.deepEqual((await inbox.call('inbox')).conversations, []);
  assert.equal((await inbox.call('mobileUsage')).total.jobs, 0);
  inbox.authorize({ id: bridge, enabled: true });
  const selected = await inbox.call('inbox');
  assert.equal(reads.mock.callCount(), 0);
  assert.equal(selected.bots.length, 2);
  assert.equal(selected.conversations.length, 1);
  const [group] = selected.conversations;
  assert.equal(group.tasks.length, 2);
  assert.equal(group.messages.filter(m => m.role === 'peer').length, 2);
  assert.deepEqual(group.messages.filter(m => m.role !== 'peer').map(m => m.text), ['Public brief', 'Public result']);
  const usage = await inbox.call('mobileUsage');
  assert.equal(usage.total.jobs, 2);
  assert.equal(usage.total.totalTokens, 240);
  assert.deepEqual(usage.goals.map(g => g.goalId), ['hybrid']);
  assert.equal(usage.comparisons[0].status, 'missing_baseline');
  assert.equal(usage.comparisons[0].standard, null);
  assert.doesNotMatch(JSON.stringify([selected, usage]), /PRIVATE|UNSELECTED|question|sessions\/2026/);
  assert.ok(!JSON.stringify([selected, usage]).includes(project));

  inbox.authorize({ id: bridge, enabled: false });
  for (const [id, expected] of [[codex, ['Codex question', 'Codex reply']], [zcode, ['Z Code question']]]) {
    inbox.authorize({ id, enabled: true });
    const view = await inbox.call('inbox');
    assert.deepEqual(view.bots, []);
    assert.equal(view.conversations.length, 1);
    const [chat] = view.conversations;
    assert.equal(chat.id, id);
    assert.equal(chat.status, 'readonly');
    assert.deepEqual(chat.messages.map(m => m.text), expected);
    assert.doesNotMatch(JSON.stringify(view), /PRIVATE|UNSELECTED|Public|Peer discussion/);
    assert.equal((await inbox.call('mobileUsage')).total.jobs, 0);
    assert.throws(() => inbox.call('sendChat', { id, to: group.bots[0], confirmed: true, requestId: 'a'.repeat(32),
      text: 'No native writes', version: group.version }));
    inbox.authorize({ id, enabled: false });
  }
  assert.deepEqual(reads.mock.calls.map(c => c.arguments[0]), ['codex', 'zcode']);
  assert.deepEqual((await inbox.call('inbox')).conversations, []);
});

test('revoking a source while native history is loading invalidates the whole pending snapshot', async t => {
  const { project, native } = example(t);
  const loaded = Promise.withResolvers(), release = Promise.withResolvers();
  const open = native.open;
  native.open = async (...args) => {
    const data = await open(...args);
    loaded.resolve();
    await release.promise;
    return data;
  };
  const inbox = createInbox(project, { archiveRoot:project+'/archive', native, botFile: null });
  t.after(() => inbox.close());
  const { codex, bridge } = selections(await inbox.sources());
  for (const id of [bridge, codex]) inbox.authorize({ id, enabled: true });
  const pending = inbox.call('inbox');
  await loaded.promise;
  inbox.authorize({ id: codex, enabled: false });
  release.resolve();
  await assert.rejects(pending, error => !/PRIVATE|Codex question|Public/.test(error.message));
  assert.deepEqual((await inbox.call('inbox')).conversations.map(c => c.id), [bridge]);
});

// Inspect the synthetic desktop's certificate without transmitting credentials.
// Each POST uses a fresh TLS connection and trusts only that certificate.
async function phone(hub) {
  const { host, port, url, fingerprint } = hub;
  assert.equal(host, '127.0.0.1');
  const socket = tls.connect({ host, port, rejectUnauthorized: false });
  await once(socket, 'secureConnect');
  const leaf = new X509Certificate(socket.getPeerCertificate().raw);
  socket.destroy();
  assert.equal(leaf.fingerprint256, fingerprint);
  const post = (route, payload, token) => new Promise((resolve, reject) => {
    const body = JSON.stringify(payload);
    const req = https.request({ host, port, path: route, ca: leaf.toString(), agent: false, method: 'POST',
      headers: { Origin: url, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
        ...(token ? { Authorization: 'Bearer ' + token } : {}) } }, async res => {
      try {
        let text = '';
        for await (const chunk of res) text += chunk;
        assert.doesNotMatch(text, /PRIVATE|UNSELECTED|Z Code question/);
        resolve({ status: res.statusCode, ...JSON.parse(text) });
      } catch (e) { reject(e); }
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('Local HTTPS timeout')));
    req.end(body);
  });
  return {
    pair: code => post('/pair', { code, name: '测试手机' }),
    rpc: (token, method, params = {}) => post('/rpc', { method, params }, token),
  };
}

test('paired HTTPS client shares only selected data, queues a question, reconnects and loses revoked access', async t => {
  const { project, native, append, active } = example(t);
  const webRoot = path.join(project, 'web');
  fs.mkdirSync(webRoot);
  fs.writeFileSync(path.join(webRoot, 'index.html'), '<html>synthetic fixture</html>');
  for (const key of ['AGENT_BRIDGE_MOBILE_CERT', 'AGENT_BRIDGE_MOBILE_KEY']) {
    const old = process.env[key];
    delete process.env[key];
    if (old !== undefined) t.after(() => { process.env[key] = old; });
  }
  const panel = createPanel(project, { archiveRoot:project+'/archive', native, host: '127.0.0.1', webRoot, botFile: null, demo: false });
  t.after(() => panel.close());
  const { call } = panel;
  const { bridge, hidden, codex } = selections(await call('sources'));
  assert.equal((await call('hubStatus')).running, false);
  const hub = await call('hubStart');
  const { rpc, pair } = await phone(hub);
  assert.equal((await rpc(null, 'inbox')).status, 401);
  const { token } = await pair(hub.code);
  assert.equal((await pair(hub.code)).status, 403);
  assert.equal((await rpc(token, 'sources')).status, 403);
  for (const method of ['previewSource','saveArchive','deleteArchive']) {
    assert.equal((await rpc(token, method, {id:codex})).status, 403);
  }
  assert.equal((await call('previewSource',{id:codex})).text,'Codex question');
  assert.equal((await call('previewSource',{id:bridge})).text,'Public brief');
  assert.equal((await call('previewSource',{id:hidden})).text,'UNSELECTED goal');
  await assert.rejects(call('previewSource',{id:'unknown'}));
  assert.deepEqual((await call('inbox')).conversations,[]);
  assert.equal((await rpc(token, 'authorize', { id: hidden, enabled: true })).status, 403);
  assert.equal((await rpc(token, 'snapshot')).status, 403);
  assert.deepEqual((await rpc(token, 'inbox')).result.conversations, []);
  assert.equal((await rpc(token, 'mobileUsage')).result.total.jobs, 0);
  for (const id of [bridge, codex]) await call('authorize', { id, enabled: true });
  const first = (await rpc(token, 'inbox')).result;
  assert.deepEqual(first, await call('inbox'));
  const previous = first.conversations.find(c => c.id === codex);
  const group = first.conversations.find(c => c.id === bridge);
  assert.equal((await rpc(token, 'mobileUsage')).result.total.totalTokens, 240);
  const question = { id: bridge, to: first.bots.find(b => b.canSend).id, text: '手机上的追问',
    confirmed: true, requestId: 'a'.repeat(32), version: group.version };
  assert.equal((await rpc(token, 'sendChat', { ...question, id: codex })).status, 400);
  assert.equal((await rpc(token, 'sendChat', { ...question, version: 'b'.repeat(64) })).status, 400);
  assert.equal(await nextInput(active), null);
  assert.equal((await rpc(token, 'sendChat', question)).result.status, 'queued');
  assert.equal((await rpc(token, 'sendChat', question)).status, 200);
  const delivery = await nextInput(active);
  assert.deepEqual(delivery.data, { type: 'human_question', body: question.text });
  delivery.ack('delivered');
  assert.equal(await nextInput(active), null);
  const received = (await call('inbox')).conversations.find(c => c.id === bridge);
  assert.deepEqual(received.messages.filter(m => m.text === question.text).map(m => m.status), ['delivered']);

  // A dropped TLS connection alone does not require pairing again.
  append('user_message', 'Update between connections');
  const resumed = (await rpc(token, 'inbox')).result.conversations.find(c => c.id === codex);
  assert.deepEqual(resumed.messages.slice(0, -1), previous.messages);
  assert.equal(resumed.messages.at(-1).text, 'Update between connections');
  assert.equal((await rpc(token, 'disconnect')).status, 200);
  append('agent_message', 'Reply while offline');
  assert.equal((await rpc(token, 'inbox')).status, 401);
  const { token: fresh } = await pair((await call('hubStart')).code);
  const reconnected = (await rpc(fresh, 'inbox')).result;
  assert.deepEqual(reconnected, await call('inbox'));
  const latest = reconnected.conversations.find(c => c.id === codex);
  assert.deepEqual(latest.messages.slice(0, -1), resumed.messages);
  assert.equal(latest.messages.at(-1).text, 'Reply while offline');
  for (const id of [bridge, codex]) await call('authorize', { id, enabled: false });
  assert.deepEqual((await rpc(fresh, 'inbox')).result.conversations, []);
  assert.equal((await rpc(fresh, 'mobileUsage')).result.total.jobs, 0);
  assert.equal((await rpc(fresh, 'sendChat', question)).status, 400);
  assert.equal((await rpc(fresh, 'sendChat', { ...question, requestId: 'c'.repeat(32) })).status, 400);
  assert.equal(await nextInput(active), null);
  const [device] = (await call('hubStatus')).devices;
  await call('hubRevoke', { id: device.id });
  for (const method of ['inbox', 'mobileUsage']) assert.equal((await rpc(fresh, method)).status, 401);
  await call('hubStop');
  assert.equal((await call('hubStatus')).running, false);
});
