import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createChatArchive } from '../plugins/agent-bridge/scripts/chat-archive.mjs';
import { textRooms } from '../plugins/agent-bridge/scripts/chat-rooms.mjs';

function fixture(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-archive-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const project = path.join(home, 'project'), root = path.join(home, 'snapshots');
  fs.mkdirSync(project);
  const endpoint = 'https://PRIVATE.invalid/v1/chat/completions';
  const config = ['甲', '乙'].map((name, i) => ({
    id: 'text-PRIVATE-' + i, name, platform: 'model-' + i, endpoint, apiKey: 'PRIVATE-key',
  }));
  const rooms = textRooms({ config, engine: () => assert.fail('Archive must not start inference') });
  const [a,b] = config.map(c => c.id);
  const room = rooms.create('本地讨论', [a,b], true);
  rooms.append(room, 'user', '我', a, '我的问题');
  rooms.append(room, 'peer', a, b, '同伴提问');
  rooms.append(room, 'peer', b, a, '同伴回复');
  rooms.append(room, 'assistant', a, '我', '最终答复');
  const store = createChatArchive(project, { root });
  const save = () => store.save(room, rooms.metadata);
  const locate = id => {
    const dir = path.join(root, fs.readdirSync(root)[0]);
    return { dir, file: path.join(dir, id + '.json') };
  };
  return { home, project, root, rooms, room, store, save, locate, a, b, endpoint };
}

test('no default writes, explicit durable snapshots, stable replacement and deletion', t => {
  const { home, project, room, rooms, a } = fixture(t);
  t.mock.method(os, 'homedir', () => home);
  const store = createChatArchive(project);
  assert.deepEqual(store.list(), []);
  assert.equal(store.remove('archive-' + 'a'.repeat(64)), false);
  assert.deepEqual(fs.readdirSync(home), ['project']);
  const first = store.save(room, rooms.metadata);
  assert.match(first.id, /^archive-[a-f0-9]{64}$/);
  assert.equal(first.archived, true);
  assert.equal(first.status, 'readonly');
  assert.equal(first.platform, '本机存档');
  assert.equal(first.mode, 'hybrid');
  assert.throws(() => { first.messages[0].text = '无法编辑'; }, TypeError);
  assert.deepEqual(first.bots, []);
  assert.deepEqual(first.tasks, []);
  assert.deepEqual(first.messages.map(m => [m.role, m.from, m.to, m.text]), [
    ['user', '我', '甲 · model-0', '我的问题'],
    ['peer', '甲 · model-0', '乙 · model-1', '同伴提问'],
    ['peer', '乙 · model-1', '甲 · model-0', '同伴回复'],
    ['assistant', '甲 · model-0', '我', '最终答复'],
  ]);
  rooms.append(room, 'user', '我', a, '新增内容');
  assert.deepEqual(store.list(), [first]);
  const latest = store.save(room, rooms.metadata);
  assert.equal(latest.id, first.id);
  assert.deepEqual(latest.messages.slice(0, 4), first.messages);
  assert.equal(latest.messages.at(-1).text, '新增内容');
  rooms.close();
  const reopened = createChatArchive(project);
  assert.deepEqual(reopened.list(), [latest]);
  assert.equal(reopened.remove(latest.id), true);
  assert.deepEqual(createChatArchive(project).list(), []);
  assert.equal(reopened.remove(latest.id), false);
});

test('only projected public dialogue survives on disk, including after local restart', t => {
  const { project, root, rooms, room, a, endpoint, store, locate } = fixture(t);
  room.tasks.push({ text: 'PRIVATE task' });
  rooms.append(room, 'system', 'Bridge', '', 'PRIVATE diagnostic', 'failed');
  rooms.append(room, 'assistant', a, '我', '<think>PRIVATE reasoning</think>');
  rooms.append(room, 'user', '我', a, 'api_key=PRIVATE');
  rooms.append(room, 'assistant', a, '我', 'Use ' + endpoint);
  const chat = store.save({ ...rooms.view(room), device: 'PRIVATE device', request: 'PRIVATE request' }, rooms.metadata);
  const { dir, file } = locate(chat.id);
  for (const folder of [root, dir]) assert.equal(fs.statSync(folder).mode & 0o777, 0o700);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const saved = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(saved, /PRIVATE|contextByBot|apiKey|endpoint|request|device|version|autoPeer|system|tasks|bots/);
  assert.ok(!saved.includes(project) && !saved.includes(room.id));
  assert.deepEqual(createChatArchive(project, { root }).list(), [chat]);
  const moduleUrl = new URL('../plugins/agent-bridge/scripts/chat-archive.mjs', import.meta.url);
  const afterRestart = execFileSync(process.execPath, ['--input-type=module', '--eval',
    `import { createChatArchive } from ${JSON.stringify(moduleUrl.href)};
     console.log(JSON.stringify(createChatArchive(process.argv[1], { root: process.argv[2] }).list()));`,
    project, root], { encoding: 'utf8', env: {} });
  assert.deepEqual(JSON.parse(afterRestart), [chat]);
  assert.equal(chat.messages.length, 7);
  assert.ok(chat.messages.slice(-3).every(m => m.text.includes('已隐藏')));
});

test('project scope follows the real path and rejects snapshots copied from other projects', t => {
  const { project, home, root, rooms, room, store, save, locate } = fixture(t);
  const first = save(), { dir, file } = locate(first.id);
  const alias = path.join(home, 'alias'), second = path.join(home, 'second');
  fs.symlinkSync(project, alias);
  assert.deepEqual(createChatArchive(alias, { root }).list(), [first]);
  fs.mkdirSync(second);
  const other = createChatArchive(second, { root });
  assert.deepEqual(other.list(), []);
  assert.equal(other.remove(first.id), false);
  const secondChat = other.save(room, rooms.metadata);
  assert.notEqual(secondChat.id, first.id);
  const otherDir = fs.readdirSync(root).map(name => path.join(root, name)).find(item => item !== dir);
  fs.copyFileSync(file, path.join(otherDir, path.basename(file)));
  assert.deepEqual(other.list(), [secondChat]);
  assert.equal(other.remove(secondChat.id), true);
  assert.deepEqual(store.list(), [first]);
});

test('unsafe directory, symlink, hardlink and public file cannot be loaded, replaced or removed', t => {
  const { home, root, store, save, locate } = fixture(t);
  const outside = path.join(home, 'outside');
  fs.mkdirSync(outside, { mode: 0o700 });
  fs.symlinkSync(outside, root);
  assert.throws(save);
  assert.deepEqual(fs.readdirSync(outside), []);
  fs.unlinkSync(root);
  const chat = save(), { dir, file } = locate(chat.id);
  const reject = () => {
    assert.deepEqual(store.list(), []);
    assert.throws(save);
    assert.throws(() => store.remove(chat.id));
  };
  fs.chmodSync(dir, 0o755);
  reject();
  fs.chmodSync(dir, 0o700);
  fs.chmodSync(file, 0o644);
  reject();
  fs.chmodSync(file, 0o600);
  const other = path.join(outside, 'copy');
  const original = fs.readFileSync(file);
  fs.linkSync(file, other);
  reject();
  fs.unlinkSync(file);
  fs.symlinkSync(other, file);
  reject();
  assert.throws(() => store.remove('../outside/copy'));
  assert.deepEqual(fs.readFileSync(other), original);
});

test('malformed or oversized snapshots are ignored without losing valid conversations', t => {
  const { root, store, save, locate, room } = fixture(t);
  const original = save(), { dir, file } = locate(original.id);
  room.id = 'new-room';
  room.updatedAt++;
  const recent = save();
  assert.deepEqual(store.list(), [recent, original]);
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const invalid of ['{', { ...raw, device: 'PRIVATE' },
    { ...raw, messages: [{ ...raw.messages[0], text: 'token=PRIVATE' }] },
    { ...raw, messages: [{ ...raw.messages[0], role: 'system' }] }]) {
    fs.writeFileSync(file, typeof invalid === 'string' ? invalid : JSON.stringify(invalid));
    assert.deepEqual(store.list(), [recent]);
  }
  fs.truncateSync(file, 1024 * 1024 + 1);
  assert.deepEqual(store.list(), [recent]);
  assert.equal(fs.readdirSync(root).length, 1);
  assert.equal(fs.readdirSync(dir).length, 2);
});

test('failed replacement keeps the previous snapshot and leaves no temporary file', t => {
  const { save, locate, room, store } = fixture(t);
  const original = save(), { dir, file } = locate(original.id);
  room.title = '尚未保存';
  t.mock.method(fs, 'renameSync', () => { throw Error('Synthetic failure'); });
  assert.throws(save, /Synthetic failure/);
  assert.deepEqual(store.list(), [original]);
  assert.deepEqual(fs.readdirSync(dir), [path.basename(file)]);
});

test('bounded snapshots reject oversized writes before creating storage or evicting existing records', t => {
  const { root, room, rooms, a, save, store } = fixture(t);
  const initial = room.messages.slice();
  for (let i = 0; i < 90; i++) rooms.append(room, 'assistant', a, '我', '测试'.repeat(2048));
  assert.throws(save, /限制/);
  assert.equal(fs.existsSync(root), false);
  room.messages = initial;
  for (let i = 0; i < 64; i++) {
    room.id = 'synthetic-' + i;
    save();
  }
  room.title = 'Overwriting an existing snapshot still works';
  const last = save();
  room.id = 'extra';
  assert.throws(save, /限制/);
  const all = store.list();
  assert.equal(all.length, 64);
  assert.ok(all.some(c => c.id === last.id && c.title === last.title));
});

test('the aggregate project quota accounts for UTF-8 bytes and allows replacing an existing entry', t => {
  const { room, rooms, a, save, store } = fixture(t);
  for (let i = 0; i < 80; i++) rooms.append(room, 'assistant', a, '我', '字'.repeat(4096));
  for (let i = 0; i < 8; i++) {
    room.id = 'large-' + i;
    save();
  }
  save();
  room.id = 'another-large-chat';
  assert.throws(save, /限制/);
  assert.equal(store.list().length, 8);
});
