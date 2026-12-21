#!/usr/bin/env node
// Desktop controls stay on stdio. Optional HTTPS only exposes selected chats.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { randomBytes } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';
import { fileURLToPath } from 'node:url';
import { projectSnapshot } from './panel-data.mjs';
import { createShell } from './panel-shell.mjs';
import { queueExcerpt } from './live-channel.mjs';

import { createInbox } from './conversation-inbox.mjs';
import { createMobileHub } from './mobile-hub.mjs';

export function createPanel(project, options={}) {
  if (!path.isAbsolute(project) || fs.realpathSync(project) !== project) throw new Error('Expected canonical root');
  const shells = new Map();
  const webRoot = options.webRoot || fileURLToPath(new URL('../../../panel/build/web',import.meta.url));
  const config = {demo:process.env.BRIDGE_PANEL_DEMO==='1',botFile:process.env.AGENT_BRIDGE_CHAT_BOTS,...options};
  if (!config.demo && config.botFile && path.resolve(config.botFile).startsWith(path.resolve(webRoot)+path.sep)) {
    throw new Error('Keep the private bot configuration outside mobile assets');
  }
  const inbox = createInbox(project, config);
  const hub = createMobileHub({webRoot,host:options.host,call:inbox.call});
  const record = id => {
    const current = projectSnapshot(project).records.get(id);
    if (!current) throw new Error('Unknown task');
    return current;
  };
  async function call(op, p = {}) {
    if (op === 'snapshot') {
      const {snapshot} = projectSnapshot(project);
      return {...snapshot,usage:inbox.usage(snapshot.usage)};
    }
    if (op === 'hubStart') return hub.start();
    if (op === 'hubStatus') return hub.status();
    if (op === 'hubStop') return hub.stop();
    if (op === 'hubRevoke') return hub.revoke(p.id);
    if (op === 'sources') return inbox.sources();
    if (op === 'authorize') return inbox.authorize(p);
    if (op === 'previewSource') return inbox.previewSource(p);
    if (op === 'saveArchive') return inbox.saveArchive(p);
    if (op === 'deleteArchive') return inbox.deleteArchive(p);
    if (['inbox','createChat','sendChat','disablePeer','mobileUsage'].includes(op)) return inbox.call(op,p);
    if (op === 'open') {
      if (shells.size >= 16) throw new Error('Too many terminals');
      const { task } = record(p.id);
      const shell = randomBytes(16).toString('hex');
      shells.set(shell, { source: task.id, tty: createShell(task.workspace) });
      return { shell };
    }
    const entry = shells.get(p.shell);
    if (!entry) throw new Error('Unknown terminal');
    const { tty, source } = entry;
    if (op === 'read') return tty.read(p.offset);
    if (op === 'write') tty.write(p.text);
    else if (op === 'resize') tty.resize(p.cols, p.rows);
    else if (op === 'close') { shells.delete(p.shell); await tty.close(); }
    else if (op === 'share') {
      const from = record(source), dest = record(p.id);
      if (source !== p.source || !dest.task.sendable ||
          (source !== dest.task.id && (!from.task.goalId || dest.task.goalId !== from.task.goalId ||
            !Array.isArray(from.scope) || JSON.stringify(from.scope) !== JSON.stringify(dest.scope)))) {
        throw new Error('Target unavailable or scope mismatch');
      }
      const output = stripVTControlCharacters(tty.read(0).output).replaceAll('\r\n', '\n');
      if (typeof p.text !== 'string' || !output.includes(p.text)) throw new Error('Select text from the current terminal');
      return queueExcerpt(dest.state, p.text, source);
    } else throw new Error('Unknown operation');
    return {};
  }
  async function close() {
    inbox.close();
    await hub.stop();
    await Promise.allSettled([...shells.values()].map(({tty}) => tty.close()));
    shells.clear();
  }
  return { call, close };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const panel = createPanel(process.argv[2]);
  const input = readline.createInterface({ input: process.stdin });
  const stop = () => { input.close(); process.stdin.destroy(); void panel.close(); };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  process.stdout.on('error', stop);
  try {
    for await (const line of input) {
      let seq, response;
      try {
        if (line.length > 100000) throw new Error();
        const msg = JSON.parse(line);
        seq = msg.seq;
        if (!Number.isSafeInteger(seq)) throw new Error();
        response = { seq, result: await panel.call(msg.op, msg.params) };
      } catch {
        response = { seq, error: '操作未完成，请检查会话、任务范围、选区中是否含敏感内容及本地依赖。' };
      }
      process.stdout.write(JSON.stringify(response) + '\n');
    }
  } finally { await panel.close(); }
}
