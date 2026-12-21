// A private human terminal. No job process, agent environment or transcript is reused.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const helper = fileURLToPath(new URL('./panel-pty.py', import.meta.url));
const native = fileURLToPath(new URL('../../../bin/bridge-pty', import.meta.url));
const bundled = process.platform === 'darwin' && native.endsWith('/Contents/Resources/bridge/bin/bridge-pty');
const historyLimit = 128 * 1024;

function terminalCommand(cwd) {
  if (!fs.existsSync('/bin/bash')) throw new Error('Terminal requires /bin/bash');
  // A packaged app must never search the project, PATH or a developer tool stub.
  if (bundled) {
    if (fs.realpathSync(native) !== native || !fs.lstatSync(native).isFile()) throw new Error('Invalid bundled PTY helper');
    fs.accessSync(native, fs.constants.X_OK);
    return [native, [cwd]];
  }
  const python = ['/usr/bin/python3', '/opt/homebrew/bin/python3', '/usr/local/bin/python3'].find(p => fs.existsSync(p));
  if (!python) throw new Error('Source terminal requires Python 3');
  // Isolated startup prevents cwd-local modules from running in the helper.
  return [python, ['-I', '-S', helper, cwd]];
}

// The panel resolves the authorized task directory. This is a starting directory,
// not a sandbox: the human shell runs with the local user's permissions.
export function createShell(cwd) {
  if (!path.isAbsolute(cwd) || fs.realpathSync(cwd) !== cwd || !fs.statSync(cwd).isDirectory()) {
    throw new Error('Expected a canonical task directory');
  }
  const [command, args] = terminalCommand(cwd);
  const child = spawn(command, args, {
    cwd, stdio: ['pipe', 'pipe', 'ignore'],
    env: {
      HOME: os.homedir(), PATH: path.dirname(process.execPath) + ':/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin',
      LANG: 'C.UTF-8', TERM: 'xterm-256color', SHELL: '/bin/bash', HISTFILE: '/dev/null',
      PS1: 'bridge$ ', BASH_SILENCE_DEPRECATION_WARNING: '1',
    },
  });
  let closed = false, disposed = false, buffer = '', end = 0;
  function append(text) {
    if (disposed) return;
    end += text.length;
    buffer = (buffer + text).slice(-historyLimit);
    if (/^[\uDC00-\uDFFF]/.test(buffer)) buffer = buffer.slice(1);
  }
  child.stdout.setEncoding('utf8').on('data', append);
  child.stdin.on('error', () => { closed = true; }); // EPIPE on concurrent exit
  child.on('error', () => { closed = true; append('\r\n[Terminal unavailable]\r\n'); });
  const done = new Promise(resolve => child.once('close', code => {
    if (code !== 0 && !closed) append('\r\n[Terminal helper failed]\r\n');
    closed = true;
    resolve();
  }));
  function send(event) {
    if (closed || !child.stdin.writable) throw new Error('Terminal closed');
    if (child.stdin.writableLength > 64 * 1024) throw new Error('Terminal input busy');
    child.stdin.write(JSON.stringify(event) + '\n');
  }
  return {
    write(text) {
      if (typeof text !== 'string' || Buffer.byteLength(text) > 16384) throw new Error('Invalid terminal input');
      send({ text });
    },
    resize(cols, rows) {
      if (![cols, rows].every(n => Number.isInteger(n) && n >= 1 && n <= 1000)) throw new Error('Invalid terminal size');
      send({ cols, rows });
    },
    read(offset = 0) {
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > end) throw new Error('Invalid terminal offset');
      const start = end - buffer.length;
      return { output: buffer.slice(Math.max(0, offset - start)), offset: end, truncated: offset < start, closed };
    },
    close() {
      disposed = true;
      buffer = '';
      if (!closed) {
        closed = true;
        child.stdin.end();
      }
      return done;
    },
  };
}
