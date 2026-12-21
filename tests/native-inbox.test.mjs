import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createNativeInbox } from '../plugins/agent-bridge/scripts/native-inbox.mjs';

const thread = '11111111-2222-7333-8444-555555555555';
const session = 'sess_fixture';
const now = 1797408000000;
const event = (type, message, extra) => ({ type: 'event_msg', payload: { type, message, ...extra } });

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'native-inbox-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const codexHome = path.join(root, 'codex test'), zcodeHome = path.join(root, 'zcode');
  const rollout = path.join(codexHome, 'sessions/2026/12/16', 'rollout-2026-12-16T10-00-00-' + thread + '.jsonl');
  fs.mkdirSync(path.dirname(rollout), { recursive: true });
  const write = rows => fs.writeFileSync(rollout, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  const meta = { type: 'session_meta', payload: { id: thread, base_instructions: 'PRIVATE' } };
  write([meta]);
  const db = (file, fn) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const connection = new DatabaseSync(file);
    try { connection.exec('PRAGMA journal_mode=WAL'); fn(connection); } finally { connection.close(); }
  };
  const codex = fn => db(path.join(codexHome, 'state_5.sqlite'), fn);
  codex(store => {
    store.exec("CREATE TABLE threads (id TEXT, updated_at_ms INTEGER, updated_at INTEGER, archived INTEGER DEFAULT 0, " +
      "source TEXT DEFAULT 'vscode', thread_source TEXT DEFAULT 'user', originator TEXT, attached_thread_parent_id TEXT, " +
      "rollout_path TEXT, title TEXT DEFAULT 'PRIVATE TITLE', preview TEXT DEFAULT 'PRIVATE PREVIEW')");
    store.prepare('INSERT INTO threads(id, updated_at_ms, rollout_path) VALUES (?,?,?)').run(thread, now, rollout);
    for (const [i, source] of ['guardian_review', 'agent_created_thread', 'subagent'].entries()) {
      store.prepare('INSERT INTO threads(id,updated_at_ms,thread_source) VALUES (?,?,?)').run(i + thread.slice(1), now, source);
    }
  });
  const index = fn => db(path.join(zcodeHome, 'v2/tasks-index.sqlite'), fn);
  index(store => {
    store.exec('CREATE TABLE tasks(task_id TEXT, updated_at INTEGER, deleted INTEGER DEFAULT 0, archived INTEGER DEFAULT 0, ' +
      "cli_deleted INTEGER DEFAULT 0, cron_automation_id TEXT, off_peak_task_id TEXT, title TEXT DEFAULT 'PRIVATE TITLE')");
    store.prepare('INSERT INTO tasks(task_id,updated_at) VALUES (?,?)').run(session, now);
  });
  const zcode = fn => db(path.join(zcodeHome, 'cli/db/db.sqlite'), fn);
  zcode(store => {
    store.exec("CREATE TABLE session(id TEXT, task_type TEXT DEFAULT 'interactive', time_updated INTEGER, time_deleted INTEGER, time_archived INTEGER, revert TEXT);" +
      'CREATE TABLE message(id TEXT, session_id TEXT, data TEXT, time_created INTEGER, sequence INTEGER);' +
      'CREATE TABLE part(id TEXT, message_id TEXT, session_id TEXT, data TEXT, time_created INTEGER, sequence INTEGER);');
    for (const id of [session, 'sess_unlisted']) store.prepare('INSERT INTO session(id,time_updated) VALUES (?,?)').run(id, now);
  });
  return { root, codexHome, rollout, write, meta, codex, zcode, index, inbox: () => createNativeInbox({ codexHome, zcodeHome }) };
}

test('explicit listing reveals only IDs and dates and grants no cross-client or cross-runtime access', async t => {
  const f = fixture(t), inbox = f.inbox();
  fs.writeFileSync(f.rollout, 'PRIVATE MALFORMED HISTORY');
  await assert.rejects(inbox.open('codex', thread), /列表/);
  await assert.rejects(inbox.list('__proto__'));
  const list = await inbox.list('codex');
  assert.deepEqual(list.sessions, [{ id: thread, updatedAt: now }]);
  assert.equal(list.canSend, false);
  assert.doesNotMatch(JSON.stringify(list), /PRIVATE|rollout|sessions\/2026/);
  await assert.rejects(f.inbox().open('codex', thread), /列表/);
  await assert.rejects(inbox.open('zcode', session), /列表/);
  await assert.rejects(inbox.open('codex', '../state_5.sqlite'), /列表/);
  await assert.rejects(inbox.open('codex', thread), err => !/PRIVATE|rollout/.test(err.message));
  assert.deepEqual((await inbox.list('zcode')).sessions, [{ id: session, updatedAt: now }]);
  await assert.rejects(inbox.open('zcode', 'sess_unlisted'), /列表/);
});

test('Codex projects public events only, honors rollbacks and never writes the index or transcript', async t => {
  const f = fixture(t), inbox = f.inbox();
  f.write([f.meta, event('user_message', '中文问题', { images: ['PRIVATE'] }),
    event('agent_reasoning', 'PRIVATE'), event('agent_message', 'PRIVATE', { phase: 'analysis' }),
    { type: 'response_item', payload: { type: 'message', role: 'user', content: 'PRIVATE' } },
    event('agent_message', 'public reply\n<oai-mem-citation>PRIVATE</oai-mem-citation>', { phase: 'final_answer' }),
    event('user_message', 'PRIVATE replaced'), event('agent_message', 'PRIVATE replaced'), event('thread_rolled_back', '', { num_turns: 1 }),
    event('user_message', '{"api_key":"PRIVATE"}'), event('agent_message', '<think>PRIVATE</think>')]);
  const before = fs.readFileSync(f.rollout);
  const files = fs.readdirSync(f.codexHome);
  const index = fs.readFileSync(path.join(f.codexHome, 'state_5.sqlite'));
  await inbox.list('codex');
  const result = await inbox.open('codex', thread);
  assert.equal(result.canSend, false);
  assert.deepEqual(result.messages.slice(0, 2), [{ role: 'user', text: '中文问题' }, { role: 'assistant', text: 'public reply' }]);
  assert.equal(result.messages.length, 4);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
  assert.deepEqual(fs.readFileSync(f.rollout), before);
  assert.deepEqual(fs.readFileSync(path.join(f.codexHome, 'state_5.sqlite')), index);
  assert.deepEqual(fs.readdirSync(f.codexHome), files);
});

test('Codex rechecks index status, canonical paths, hardlinks and rollout identity at selection', async t => {
  const f = fixture(t), inbox = f.inbox();
  await inbox.list('codex');
  f.write([{ type: 'session_meta', payload: { id: 'other' } }, event('user_message', 'PRIVATE')]);
  await assert.rejects(inbox.open('codex', thread));
  f.write([f.meta]);
  const other = path.join(f.root, 'other');
  fs.linkSync(f.rollout, other);
  await assert.rejects(inbox.open('codex', thread));
  fs.unlinkSync(f.rollout);
  fs.symlinkSync(other, f.rollout);
  await assert.rejects(inbox.open('codex', thread));
  fs.unlinkSync(f.rollout);
  f.write([f.meta]);
  f.codex(store => store.exec('UPDATE threads SET archived=1'));
  await assert.rejects(inbox.open('codex', thread));
  assert.deepEqual((await inbox.list('codex')).sessions, []);
  await assert.rejects(inbox.open('codex', thread), /列表/);
});

// Count full scans independently of descriptor opens and index checks.
function scans(t) {
  const open = fs.promises.open;
  let count = 0;
  t.mock.method(fs.promises, 'open', async (...args) => {
    const fd = await open(...args);
    const stream = fd.createReadStream.bind(fd);
    fd.createReadStream = options => { count++; return stream(options); };
    return fd;
  });
  return () => count;
}

test('unchanged Codex projections skip scans, stay isolated, and invalidate on edits, removal or clear', async t => {
  const f = fixture(t), inbox = f.inbox(), count = scans(t);
  const open = () => inbox.open('codex', thread);
  f.write([f.meta, event('user_message', 'hello'), event('agent_reasoning', 'PRIVATE')]);
  await inbox.list('codex');
  (await open()).messages[0].text = 'PRIVATE';
  assert.equal((await open()).messages[0].text, 'hello');
  assert.equal(count(), 1);
  const replacement = f.rollout + '.new';
  const previous = fs.statSync(f.rollout);
  fs.writeFileSync(replacement, fs.readFileSync(f.rollout, 'utf8').replace('hello', 'world'));
  fs.utimesSync(replacement, previous.atime, previous.mtime);
  fs.renameSync(replacement, f.rollout);
  assert.equal((await open()).messages[0].text, 'world');
  assert.equal(count(), 2);
  fs.appendFileSync(f.rollout, JSON.stringify(event('agent_message', 'answer')) + '\n');
  assert.equal((await open()).messages.at(-1).text, 'answer');
  assert.equal(count(), 3);
  inbox.clear();
  await open();
  assert.equal(count(), 4);
  const pending = open();
  inbox.clear();
  await assert.rejects(pending);
  await open();
  assert.equal(count(), 5);
  f.codex(db => db.exec('UPDATE threads SET archived=1'));
  await assert.rejects(open());
  assert.equal(count(), 5);
});

test('the Codex projection cache retains at most sixteen recently used sessions per client', async t => {
  const f = fixture(t), inbox = f.inbox(), count = scans(t);
  const ids = Array.from({ length: 17 }, (_, i) => i.toString(16).padStart(8, '0') + thread.slice(8));
  f.codex(db => {
    for (const id of ids) {
      const file = f.rollout.replace(thread, id);
      fs.writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { id } }) + '\n');
      db.prepare('INSERT INTO threads(id,updated_at_ms,rollout_path) VALUES(?,?,?)').run(id, now, file);
    }
  });
  await inbox.list('codex');
  for (const id of ids.slice(0, 16)) await inbox.open('codex', id);
  await inbox.open('codex', ids[0]);
  await inbox.open('codex', ids[16]);
  await inbox.open('codex', ids[0]);
  assert.equal(count(), 17);
  await inbox.open('codex', ids[1]);
  assert.equal(count(), 18);
});

test('active native databases expose committed WAL changes only and stay writable by the original owner', async t => {
  const f = fixture(t), inbox = f.inbox();
  const writer = new DatabaseSync(path.join(f.codexHome, 'state_5.sqlite'));
  try {
    writer.exec('UPDATE threads SET updated_at_ms=updated_at_ms+1');
    writer.exec('BEGIN; UPDATE threads SET archived=1');
    assert.deepEqual((await inbox.list('codex')).sessions, [{ id: thread, updatedAt: now + 1 }]);
    writer.exec('COMMIT');
    assert.deepEqual((await inbox.list('codex')).sessions, []);
  } finally { writer.close(); }
});

test('Z Code reads only visible text parts in sequence, excludes unlisted sessions, and rechecks deletion and rewind', async t => {
  const f = fixture(t), inbox = f.inbox();
  f.zcode(store => {
    const text = { type: 'text', text: 'PRIVATE' };
    const rows = [
      [{ role: 'user', content: 'PRIVATE' }, [{ ...text, text: 'hello' }, { type: 'file', text: 'PRIVATE' }]],
      [{ role: 'assistant' }, [{ type: 'reasoning', text: 'PRIVATE' }, { ...text, text: 'part' }, { ...text, text: ' two' }, { type: 'tool', text: 'PRIVATE' }]],
      [{ role: 'user', synthetic: true }, [text]],
      [{ role: 'assistant', semantics: { kind: 'assistant_response', uiVisibility: 'hidden', transcriptVisibility: 'visible' } }, [text]],
      [{ role: 'user', visibility: 'model-only' }, [text]],
      [{ role: 'system' }, [text]],
      [{ role: 'assistant' }, [{ ...text, synthetic: true }, { ...text, ignored: true }, { ...text, visibility: 'model-only' }]],
      [{ role: 'user' }, [{ ...text, text: 'password=' }, text]],
    ];
    rows.forEach(([message, parts], i) => {
      store.prepare('INSERT INTO message VALUES (?,?,?,?,?)').run('m' + i, session, JSON.stringify(message), now, i);
      parts.forEach((part, j) => store.prepare('INSERT INTO part VALUES (?,?,?,?,?,?)').run('p' + i + j, 'm' + i, session, JSON.stringify(part), now, j));
    });
    store.prepare('INSERT INTO part VALUES (?,?,?,?,?,?)').run('foreign', 'm0', 'sess_unlisted', JSON.stringify(text), now, 0);
  });
  await inbox.list('zcode');
  const result = await inbox.open('zcode', session);
  assert.equal(result.canSend, false);
  assert.deepEqual(result.messages.slice(0, 2), [{ role: 'user', text: 'hello' }, { role: 'assistant', text: 'part two' }]);
  assert.equal(result.messages.length, 3);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
  f.zcode(store => store.exec("UPDATE session SET revert='{}'"));
  await assert.rejects(inbox.open('zcode', session));
  f.zcode(store => store.exec('UPDATE session SET revert=NULL'));
  f.index(store => store.exec('UPDATE tasks SET deleted=1'));
  await assert.rejects(inbox.open('zcode', session));
});

test('missing indexes fail closed and an incomplete final Codex record never exposes partial text', async t => {
  const f = fixture(t), inbox = f.inbox();
  f.write([f.meta, ...Array.from({ length: 205 }, (_, i) => event('user_message', 'question ' + i))]);
  fs.appendFileSync(f.rollout, '{"type":"event_msg","payload":{"message":"PRIVATE');
  await inbox.list('codex');
  const result = await inbox.open('codex', thread);
  assert.equal(result.messages.length, 200);
  assert.equal(result.messages.at(-1).text, 'question 204');
  assert.equal(result.truncated, true);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
  fs.unlinkSync(path.join(f.codexHome, 'state_5.sqlite'));
  const missing = await inbox.list('codex');
  assert.equal(missing.available, false);
  assert.deepEqual(missing.sessions, []);
  await assert.rejects(inbox.open('codex', thread), /列表/);
});
