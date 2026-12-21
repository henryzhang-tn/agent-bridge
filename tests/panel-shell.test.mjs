import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createShell } from '../plugins/agent-bridge/scripts/panel-shell.mjs';

const supported = fs.existsSync('/bin/bash') && ['/usr/bin/python3', '/opt/homebrew/bin/python3', '/usr/local/bin/python3'].some(p => fs.existsSync(p));
const options = { skip: !supported && 'Requires Python 3 and bash', timeout: 20000 };

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-pty-')));
  const shells = [];
  t.after(async () => {
    await Promise.all(shells.map(shell => shell.close()));
    fs.rmSync(root, { recursive: true, force: true });
  });
  function open(name) {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'marker'), name + '\n');
    fs.writeFileSync(path.join(dir, 'json.py'), 'raise RuntimeError("loaded workspace module")');
    const shell = createShell(dir);
    shells.push(shell);
    return shell;
  }
  return { root, open };
}

async function expectOutput(shell, pattern, offset = 0) {
  for (let i = 0; i < 400; ++i) {
    const result = shell.read(offset);
    if (pattern.test(result.output)) return result;
    if (result.closed) break;
    await delay(20);
  }
  assert.fail('Missing terminal output matching ' + pattern);
}

async function expectGone(pid) {
  for (let i = 0; i < 100; ++i) {
    try { process.kill(pid, 0); } catch { break; }
    await delay(20);
  }
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
}

test('PTYs use independent working directories, no agent environment or startup files, and survive switching', options, async t => {
  const { root, open } = fixture(t);
  const previous = process.env.BRIDGE_TEST_SECRET;
  process.env.BRIDGE_TEST_SECRET = 'private-marker';
  let first, second;
  try {
    first = open('first workspace');
    second = open('second');
  } finally {
    if (previous === undefined) delete process.env.BRIDGE_TEST_SECRET;
    else process.env.BRIDGE_TEST_SECRET = previous;
  }
  await Promise.all([first, second].map(shell => expectOutput(shell, /bridge\$ /)));
  first.resize(126, 32);
  first.write('test -t 0 && test -t 1 && stty size; pwd; cat marker; SESSION=私有; printf "terminal=%s:%s:%s\\n" "$TERM" "$HISTFILE" "$BRIDGE_TEST_SECRET"\r');
  second.write('pwd; cat marker; printf "session=[%s]\\n" "$SESSION"\r');
  const b = await expectOutput(second, /session=\[\]/);
  assert.ok(b.output.includes(path.join(root, 'second') + '\r\nsecond\r\n'));
  assert.doesNotMatch(b.output, /first workspace|私有/);
  const a = await expectOutput(first, /terminal=xterm-256color:\/dev\/null:\r\n/);
  assert.ok(a.output.includes(path.join(root, 'first workspace') + '\r\nfirst workspace\r\n'));
  assert.match(a.output, /32 126\r\n/);
  assert.doesNotMatch(a.output, /private-marker|second/);
  first.write('echo "resumed=$SESSION"\r');
  const resumed = await expectOutput(first, /resumed=私有/, a.offset);
  assert.doesNotMatch(resumed.output, /first workspace/);
  assert.equal(resumed.truncated, false);
  await first.close();
  assert.equal(first.read().output, '');
  assert.throws(() => first.write('foo'), /closed/);
  second.write('printf "active=%s\\n" yes\r');
  await expectOutput(second, /active=yes/, b.offset);
});

test('interactive Ctrl-C interrupts the foreground job and close reaps the shell and foreground process', options, async t => {
  const shell = fixture(t).open('interactive');
  await expectOutput(shell, /bridge\$ /);
  shell.write('printf "shell=%s\\n" "$$"; sleep 15\r');
  const running = await expectOutput(shell, /shell=\d+/);
  const shellPid = Number(running.output.match(/shell=(\d+)/)[1]);
  await delay(80);
  shell.write('\x03');
  await expectOutput(shell, /bridge\$ /, running.offset);
  shell.write('/bin/sh -c \'trap "" HUP; printf "job=%s\\n" "$$"; exec sleep 15\'\r');
  const job = await expectOutput(shell, /job=\d+/);
  const jobPid = Number(job.output.match(/job=(\d+)/)[1]);
  await Promise.all([shell.close(), shell.close()]);
  assert.equal(shell.read().closed, true);
  await Promise.all([shellPid, jobPid].map(expectGone));
});

test('PTY exits on parent disconnect even without an explicit close', options, async t => {
  const { root } = fixture(t);
  const modulePath = new URL('../plugins/agent-bridge/scripts/panel-shell.mjs', import.meta.url).href;
  const pid = execFileSync(process.execPath, ['--input-type=module', '-e', [
    'import { createShell } from ' + JSON.stringify(modulePath) + ';',
    'const shell = createShell(process.cwd());',
    'shell.write("echo shell=$$\\r");',
    'setInterval(() => {',
    '  const match = shell.read().output.match(/shell=(\\d+)/);',
    '  if (match) { process.stdout.write(match[1], () => process.exit(0)); }',
    '}, 20);',
  ].join('\n')], { cwd: root, encoding: 'utf8', timeout: 10000 });
  assert.match(pid, /^\d+$/);
  await expectGone(Number(pid));
});

test('bounded scrollback reports skipped output, validates requests and reports natural shell exit', options, async t => {
  const { root, open } = fixture(t);
  const shell = open('buffer');
  const alias = path.join(root, 'link');
  fs.symlinkSync(path.join(root, 'buffer'), alias);
  assert.throws(() => createShell(alias), /canonical/);
  assert.throws(() => createShell('.'), /canonical/);
  assert.throws(() => shell.write('a'.repeat(16385)), /input/);
  assert.throws(() => shell.write({}), /input/);
  assert.throws(() => shell.resize(31.5, 8), /size/);
  assert.throws(() => shell.resize(0, 8), /size/);
  assert.throws(() => shell.read(-1), /offset/);
  await expectOutput(shell, /bridge\$ /);
  shell.write('printf "%155000s\\n" x; printf "done=%s\\n" yes; exit\r');
  const result = await expectOutput(shell, /done=yes/);
  assert.equal(result.truncated, true);
  assert.ok(result.output.length <= 128 * 1024);
  assert.ok(result.offset > result.output.length);
  for (let i = 0; i < 100 && !shell.read().closed; ++i) await delay(20);
  assert.equal(shell.read().closed, true);
  assert.doesNotMatch(shell.read().output, /helper failed/);
  assert.equal(shell.read(shell.read().offset).output, '');
});
