// Explicitly selected, local UI history only. Reading never launches a worker,
// resumes a native session, loads a project config or takes over an active UI.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const limit = 500;
const unavailable = '本机会话索引不可用，请确认应用版本、数据目录及读取权限。';
const readOnly = '仅查看本机已保存的公开对话。无法确认原客户端的写入状态、推理目的地和权限，请在原客户端续聊。';
const validIds = {
  codex: /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i,
  zcode: /^sess_[A-Za-z0-9_-]{1,120}$/,
};

function checked(file) {
  const st = fs.lstatSync(file, { bigint: true });
  if (!st.isFile() || st.nlink !== 1n || st.uid !== BigInt(process.getuid()) || fs.realpathSync(file) !== file) throw new Error(unavailable);
  return st;
}

async function query(file, fn) {
  const { DatabaseSync } = await import('node:sqlite');
  checked(file);
  const wal = fs.lstatSync(file + '-wal', { throwIfNoEntry: false });
  if (wal || fs.lstatSync(file + '-shm', { throwIfNoEntry: false })) {
    checked(file + '-wal');
    checked(file + '-shm');
  }
  // A closed WAL database must not create new sidecar files on first read.
  // For an open database, read its existing WAL snapshot under SQLite's locks.
  const db = new DatabaseSync(pathToFileURL(file).href + (wal ? '?mode=ro' : '?mode=ro&immutable=1'), { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; BEGIN');
    return fn(db);
  } finally { db.close(); }
}

// Only identifiers and update times leave SQLite during discovery. In
// particular, avoid thread/list's preview, session titles and search indexes.
const codexWhere = "archived = 0 AND source IN ('vscode','appServer','app_server','cli')" +
  " AND (thread_source IS NULL OR thread_source IN ('user','voice_chat','realtime_voice'))" +
  " AND attached_thread_parent_id IS NULL AND COALESCE(originator, '') <> 'agent-bridge-codex-adapter'";
const zcodeWhere = "time_deleted IS NULL AND time_archived IS NULL AND task_type IN ('interactive','fork','workflow_parent')";
const uiWhere = 'deleted=0 AND archived=0 AND COALESCE(cli_deleted,0)=0 AND cron_automation_id IS NULL AND off_peak_task_id IS NULL';
async function discover(worker, home) {
  if (worker === 'codex') {
    return query(path.join(home, 'state_5.sqlite'), db => db.prepare(
      'SELECT id, COALESCE(updated_at_ms,updated_at*1000) AS updatedAt FROM threads WHERE ' + codexWhere +
      ' ORDER BY updatedAt DESC LIMIT ?').all(limit + 1));
  }
  // The CLI database also contains unattended jobs. Require a local desktop
  // task index entry rather than enumerating every underlying CLI session.
  const tasks = await query(path.join(home, 'v2/tasks-index.sqlite'), db => db.prepare(
    'SELECT DISTINCT task_id AS id FROM tasks WHERE ' + uiWhere + ' ORDER BY updated_at DESC LIMIT ?').all(limit + 1));
  const ids = tasks.map(row => row.id).filter(id => validIds.zcode.test(id));
  if (!ids.length) return [];
  return query(path.join(home, 'cli/db/db.sqlite'), db => db.prepare(
    'SELECT id,time_updated AS updatedAt FROM session WHERE ' + zcodeWhere +
    ' AND id IN (SELECT value FROM json_each(?)) ORDER BY updatedAt DESC').all(JSON.stringify(ids)));
}

// Omit whole messages containing recognized credentials or non-public markup.
// No raw JSON, URLs from metadata, tool outputs or attachment fields are exposed.
const sensitive = /-----BEGIN [^\n]*PRIVATE KEY|(?:password|passwd|secret(?:[_-]?access[_-]?key)?|api[_-]?key|token|authorization|cookie)["']?\s*[:=]|\b(?:Bearer\s+|sk-|gh[pousr]_|github_pat_|AKIA|ASIA|AIza|xox[baprs]-)[\w./+-]{8,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+|:\/\/[^\s/]+:[^\s/]+@/i;
const internal = /<\/?(?:think|analysis|reasoning|tool_call|tool_result|system-reminder|environment_context|developer_instructions|oai-mem-citation)\b|^BRIDGE_PEER\s*\{/i;
function transcript() {
  const messages = [];
  let truncated = false;
  return {
    append(role, text) {
      if (typeof text !== 'string' || !text.trim() || !['user', 'assistant'].includes(role)) return;
      // Memory references can follow a public reply. Drop the private suffix,
      // including a partial block when the writer is still finishing a turn.
      if (role === 'assistant') text = text.split(/<oai-mem-citation>/i, 1)[0].trimEnd();
      if (text.length > 16384 || sensitive.test(text) || internal.test(text)) text = '［已隐藏敏感、内部或过长的消息］';
      messages.push({ role, text: text.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '') });
      if (messages.length > 200) { messages.shift(); truncated = true; }
    },
    rollback(count) {
      if (!Number.isSafeInteger(count) || count < 1) throw new Error(unavailable);
      while (messages.length && count) if (messages.pop().role === 'user') count--;
    },
    result(more = false) {
      let bytes = 0;
      for (let i = messages.length - 1; i >= 0; --i) {
        bytes += Buffer.byteLength(messages[i].text);
        if (bytes > 128 * 1024) return { messages: messages.slice(i + 1), truncated: true };
      }
      return { messages, truncated: truncated || more };
    },
  };
}

const revision = st => [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(':');
async function codexHistory(home, id, cache) {
  const row = await query(path.join(home, 'state_5.sqlite'), db =>
    db.prepare('SELECT rollout_path FROM threads WHERE id=? AND ' + codexWhere).get(id));
  const file = row.rollout_path;
  const relative = path.relative(path.join(home, 'sessions'), file);
  if (!/^\d{4}\/\d{2}\/\d{2}\/rollout-[\dT:-]+-[\da-f-]+\.jsonl$/i.test(relative) ||
      !relative.endsWith('-' + id + '.jsonl')) throw new Error(unavailable);
  const st = checked(file);
  const handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  const chat = transcript();
  let first = true, partial = false;
  try {
    const current = await handle.stat({ bigint: true });
    if (st.dev !== current.dev || st.ino !== current.ino || st.uid !== current.uid || current.nlink !== 1n ||
        !current.size || current.size > Number.MAX_SAFE_INTEGER) throw new Error(unavailable);
    // The visible index row, canonical path and live descriptor are checked on
    // every poll. Reuse only a sanitized projection of an unchanged rollout.
    const version = revision(current);
    const saved = cache.get(id);
    cache.delete(id);
    if (saved?.file === file && saved.version === version) {
      cache.set(id, saved);
      return structuredClone(saved.projection);
    }
    // Bound both the snapshot and individual lines. Large embedded tool/image
    // records can span many chunks and must not accumulate in panel memory.
    let pending = '', skip = false;
    const stream = handle.createReadStream({ autoClose: false, encoding: 'utf8', end: Number(current.size) - 1 });
    for await (const chunk of stream) {
      const lines = chunk.split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (!skip) pending += lines[i];
        if (pending.length > 1024 * 1024) { skip = true; pending = ''; }
        if (i === lines.length - 1) break;
        if (skip) { if (first) throw new Error(unavailable); skip = false; partial = true; continue; }
        const event = JSON.parse(pending);
        pending = '';
        const p = event.payload;
        if (first) {
          if (event.type !== 'session_meta' || p?.id !== id) throw new Error(unavailable);
          first = false;
          continue;
        }
        // response_item can contain private context disguised as user text.
        if (event.type !== 'event_msg' || !p || p.synthetic || p.hidden || p.moderation) continue;
        if (p.type === 'thread_rolled_back') chat.rollback(p.num_turns);
        if (p.type === 'user_message') chat.append('user', p.message);
        if (p.type === 'agent_message' && (p.phase == null || ['commentary', 'final_answer'].includes(p.phase))) chat.append('assistant', p.message);
      }
    }
    if (first) throw new Error(unavailable);
    const projection = chat.result(partial || skip || !!pending);
    if (revision(await handle.stat({ bigint: true })) === version) {
      cache.set(id, { file, version, projection: structuredClone(projection) });
      if (cache.size > 16) cache.delete(cache.keys().next().value);
    }
    return projection;
  } finally { await handle.close(); }
}

async function zcodeHistory(home, id) {
  const listed = await query(path.join(home, 'v2/tasks-index.sqlite'), db =>
    db.prepare('SELECT 1 FROM tasks WHERE task_id=? AND ' + uiWhere).get(id));
  if (!listed) throw new Error(unavailable);
  return query(path.join(home, 'cli/db/db.sqlite'), db => {
    // Never expose superseded branches when the UI has rewound a session.
    if (!db.prepare('SELECT 1 FROM session WHERE id=? AND revert IS NULL AND ' + zcodeWhere).get(id)) throw new Error(unavailable);
    const rows = db.prepare(`
      SELECT m.id, m.data ->> '$.role' AS role, substr(p.data ->> '$.text',1,16385) AS text
      FROM message m JOIN part p ON m.id=p.message_id AND m.session_id=p.session_id
      WHERE m.session_id=? AND role IN ('user','assistant')
        AND p.data ->> '$.type'='text' AND json_type(p.data,'$.text')='text'
        AND COALESCE(p.data ->> '$.synthetic',0)=0 AND COALESCE(p.data ->> '$.ignored',0)=0
        AND COALESCE(p.data ->> '$.visibility','user-visible')='user-visible'
        AND COALESCE(m.data ->> '$.synthetic',0)=0 AND m.data ->> '$.summary' IS NULL AND m.data ->> '$.source' IS NULL
        AND COALESCE(m.data ->> '$.visibility','user-visible')='user-visible'
        AND (m.data ->> '$.semantics' IS NULL OR (
          m.data ->> '$.semantics.uiVisibility'='visible' AND m.data ->> '$.semantics.transcriptVisibility'='visible'
          AND ((role='assistant' AND m.data ->> '$.semantics.kind'='assistant_response')
            OR (role='user' AND m.data ->> '$.semantics.origin'='real_user' AND m.data ->> '$.semantics.kind'='user_prompt'))))
      ORDER BY m.sequence DESC,m.time_created DESC,m.id DESC,p.sequence DESC,p.time_created DESC,p.id DESC LIMIT 401
    `).all(id);
    const chat = transcript();
    const more = rows.length > 400;
    if (more) {
      const oldest = rows.at(-1).id;
      while (rows.at(-1)?.id === oldest) rows.pop();
    }
    const grouped = new Map();
    for (const row of rows.reverse()) {
      if (!grouped.has(row.id)) grouped.set(row.id, { role: row.role, parts: [] });
      grouped.get(row.id).parts.push(row.text);
    }
    for (const { role, parts } of grouped.values()) chat.append(role, parts.join(''));
    return chat.result(more);
  });
}

// One instance per desktop connection. No runtime, SQL or file path is supplied
// by the UI. A fresh list invalidates the preceding selection set.
export function createNativeInbox({
  codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex'),
  zcodeHome = path.join(process.env.ZCODE_DATA_BASE_DIR || os.homedir(), '.zcode'),
} = {}) {
  const homes = { codex: codexHome, zcode: zcodeHome };
  const visible = new Map();
  let projections = new Map();
  return {
    // Replace the map so an in-flight read cannot repopulate it after revocation.
    clear() { projections = new Map(); },
    async list(worker) {
      if (typeof worker !== 'string' || !Object.hasOwn(homes, worker)) throw new Error('请选择受支持的原生客户端。');
      visible.delete(worker);
      try {
        const rows = await discover(worker, homes[worker]);
        const sessions = rows.filter(r => typeof r.id === 'string' && validIds[worker].test(r.id) &&
          Number.isSafeInteger(r.updatedAt) && r.updatedAt > 0).slice(0, limit).map(({ id, updatedAt }) => ({ id, updatedAt }));
        visible.set(worker, new Set(sessions.map(s => s.id)));
        if (worker === 'codex') {
          for (const id of projections.keys()) if (!visible.get(worker).has(id)) projections.delete(id);
        }
        return { worker, sessions, available: true, canSend: false, reason: readOnly, truncated: rows.length > limit };
      } catch {
        if (worker === 'codex') projections = new Map();
        return { worker, sessions: [], available: false, canSend: false, reason: unavailable, truncated: false };
      }
    },
    async open(worker, id) {
      if (!visible.get(worker)?.has(id)) throw new Error('请先从当前列表选择会话。');
      const cache = projections;
      try {
        const data = worker === 'codex' ? await codexHistory(homes.codex, id, cache) : await zcodeHistory(homes.zcode, id);
        if (cache !== projections || !visible.get(worker)?.has(id)) throw new Error(unavailable);
        return { worker, id, ...data, canSend: false, reason: readOnly };
      } catch {
        if (worker === 'codex') cache.delete(id);
        throw new Error('会话已更改、已回退或无法安全读取，请在原客户端查看。');
      }
    },
  };
}
