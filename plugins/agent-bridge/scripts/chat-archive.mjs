// Desktop-only, explicit snapshots. No bot configuration, live room state or
// delivery capability is needed to read a saved conversation.
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { publicText } from './public-text.mjs';

const maxBytes = 1024 * 1024, maxTotal = 8 * maxBytes, maxCount = 64;
const archiveId = /^archive-[0-9a-f]{64}$/;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const date = value => Number.isSafeInteger(value) && value > 0 && value < 8640000000000000;
const validId = value => typeof value === 'string' && /^[a-zA-Z0-9._:-]{1,128}$/.test(value);
const fields = (value, names) => value && typeof value === 'object' && Object.keys(value).sort().join(',') === names;
const concealed = '〔可能含敏感信息或内部内容，已隐藏〕';
const check = ok => { if (!ok) throw Error('本机存档内容或访问权限无效。'); };
const quota = ok => { if (!ok) throw Error('本机存档超过大小或数量限制。'); };

function clean(text, excluded = []) {
  if (typeof text !== 'string') return '';
  // Bound individual fields before applying text filters to untrusted JSON.
  if (text.length > 12064 || excluded.some(s => text.includes(s)) ||
      /BRIDGE_PEER\b|\/chat\/completions\b|<\/?(?:oai-mem-citation|developer_instructions)\b/i.test(text)) return concealed;
  return publicText(text).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').trim();
}

function snapshot(room, metadata, scope) {
  check(validId(room?.id) && Array.isArray(room.bots) && room.bots.length > 0 && room.bots.length <= 12 &&
    Array.isArray(room.messages) && room.messages.length <= 204 && Array.isArray(metadata));
  const id = 'archive-' + digest([scope, room.id]);
  const excluded = metadata.flatMap(bot => [bot.endpoint, bot.apiKey]).filter(s => typeof s === 'string' && s);
  const names = new Map([['我', '我']]);
  for (const key of room.bots) {
    const bot = metadata.find(b => b.id === key);
    check(validId(key) && !names.has(key) && bot && typeof bot.name === 'string' && typeof bot.platform === 'string');
    const label = clean(bot.name + ' · ' + bot.platform, excluded);
    check(label && label !== concealed && !label.includes('://'));
    names.set(key, label);
  }
  const messages = [];
  for (const m of room.messages) {
    if (!['user', 'assistant', 'peer'].includes(m.role) || m.status === 'failed') continue;
    check(validId(m.id) && names.has(m.from) && names.has(m.to));
    messages.push({ id: digest([id, m.id]), role: m.role, from: names.get(m.from), to: names.get(m.to),
      text: clean(m.text, excluded), at: m.at, status: m.status === 'sending' ? 'uncertain' : m.status });
  }
  return { schema: 1, scope, id, title: clean(room.title, excluded), mode: room.mode, updatedAt: room.updatedAt, messages };
}

// Apply the same schema before writing and after reopening. Never hydrate a
// stored object as a live room, even if someone adds extra fields on disk.
function view(record, scope, id) {
  check(fields(record, 'id,messages,mode,schema,scope,title,updatedAt') && record.schema === 1 &&
    record.scope === scope && record.id === id && archiveId.test(id));
  const { title, mode, updatedAt, messages } = record;
  const label = s => typeof s === 'string' && s.length > 0 && s.length <= 150 && !/[\r\n\t]/.test(s) && clean(s) === s;
  check(label(title) && title.length <= 100 && ['standard', 'hybrid'].includes(mode) && date(updatedAt) &&
    Array.isArray(messages) && messages.length > 0 && messages.length <= 204);
  const seen = new Set();
  for (const m of messages) {
    check(fields(m, 'at,from,id,role,status,text,to') && typeof m.id === 'string' && /^[0-9a-f]{64}$/.test(m.id) &&
      !seen.has(m.id) && date(m.at) && ['delivered', 'uncertain'].includes(m.status) &&
      typeof m.text === 'string' && m.text && clean(m.text) === m.text &&
      label(m.from) && label(m.to) && !m.from.includes('://') && !m.to.includes('://') &&
      ['user', 'assistant', 'peer'].includes(m.role) &&
      (m.from === '我') === (m.role === 'user') && (m.to === '我') === (m.role === 'assistant'));
    seen.add(m.id);
    Object.freeze(m);
  }
  return Object.freeze({ id, title, platform: '本机存档', mode, status: 'readonly', archived: true, updatedAt,
    reason: '只读快照，仅保留保存时的公开消息。', bots: Object.freeze([]), tasks: Object.freeze([]),
    messages: Object.freeze(messages) });
}

function directory(dir, create) {
  if (create && !fs.lstatSync(dir, { throwIfNoEntry: false })) {
    check(fs.realpathSync(path.dirname(dir)) === path.dirname(dir));
    try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  const st = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!st) return false;
  check(st.isDirectory() && st.uid === process.getuid() && (st.mode & 0o777) === 0o700 && fs.realpathSync(dir) === dir);
  return true;
}

function privateFile(st) {
  check(st?.isFile() && st.nlink === 1 && st.uid === process.getuid() && (st.mode & 0o777) === 0o600);
}

function read(file, st) {
  privateFile(st);
  quota(st.size > 0 && st.size <= maxBytes);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const current = fs.fstatSync(fd);
    privateFile(current);
    check(st.dev === current.dev && st.ino === current.ino && st.size === current.size);
    const bytes = Buffer.alloc(st.size);
    check(fs.readSync(fd, bytes, 0, bytes.length, 0) === bytes.length);
    return JSON.parse(bytes.toString('utf8'));
  } finally { fs.closeSync(fd); }
}

function replace(file, data) {
  const temp = file + '.' + randomUUID() + '.tmp';
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(temp, file);
  } catch (error) {
    try { fs.unlinkSync(temp); } catch {}
    throw error;
  }
}

function entries(dir) {
  const files = [];
  const handle = fs.opendirSync(dir);
  try {
    let entry, scanned = 0;
    while ((entry = handle.readSync())) {
      quota(++scanned <= maxCount * 2);
      if (/^archive-[0-9a-f]{64}\.json$/.test(entry.name)) files.push(entry.name.slice(0, -5));
    }
  } finally { handle.closeSync(); }
  return files;
}

export function createChatArchive(project, { root = path.join(os.homedir(), '.agent-bridge-chat-archive') } = {}) {
  check(path.isAbsolute(root) && path.resolve(root) === root && fs.statSync(project).isDirectory());
  const scope = digest(fs.realpathSync(project)), dir = path.join(root, scope);
  const ready = create => directory(root, create) && directory(dir, create);
  const file = id => path.join(dir, id + '.json');
  return {
    save(room, metadata) {
      const record = snapshot(room, metadata, scope);
      const result = view(record, scope, record.id);
      const bytes = Buffer.from(JSON.stringify(record));
      quota(bytes.length <= maxBytes);
      check(ready(true));
      let total = bytes.length, count = 1;
      for (const id of entries(dir)) {
        const st = fs.lstatSync(file(id));
        privateFile(st);
        if (id !== record.id) { total += st.size; count++; }
      }
      quota(total <= maxTotal && count <= maxCount);
      replace(file(record.id), bytes);
      return result;
    },
    list() {
      const chats = [];
      try {
        if (!ready(false)) return chats;
        let total = 0;
        for (const id of entries(dir)) {
          try {
            const st = fs.lstatSync(file(id));
            if (st.size > maxBytes) continue;
            total += st.size;
            if (total > maxTotal || chats.length >= maxCount) break;
            chats.push(view(read(file(id), st), scope, id));
          } catch { /* Do not expose malformed, foreign or inaccessible records. */ }
        }
      } catch { return []; }
      return chats.sort((a, b) => b.updatedAt - a.updatedAt);
    },
    remove(id) {
      check(typeof id === 'string' && archiveId.test(id));
      if (!ready(false)) return false;
      const st = fs.lstatSync(file(id), { throwIfNoEntry: false });
      if (!st) return false;
      privateFile(st);
      fs.unlinkSync(file(id));
      return true;
    },
  };
}
