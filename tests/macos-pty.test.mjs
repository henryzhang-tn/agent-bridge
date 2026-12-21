import { before, after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const supported = process.platform === 'darwin' && process.arch === 'arm64' &&
  spawnSync('/usr/bin/xcode-select', ['-p']).status === 0;

async function waitFor(read, pattern) {
  for (let i = 0; i < 500; i++) {
    const match = read().match(pattern);
    if (match) return match;
    await delay(20);
  }
  assert.fail('No terminal output matching ' + pattern);
}

async function expectGone(pid) {
  for (let i = 0; i < 100; i++) {
    try { process.kill(pid, 0); }
    catch (error) { assert.equal(error.code, 'ESRCH'); return; }
    await delay(20);
  }
  assert.fail('Terminal process still alive');
}

describe('macOS packaged PTY', { skip: !supported && 'Requires Apple Silicon and clang', timeout: 40000 }, () => {
  let root, bundle, helper, open;
  before(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-native-')));
    bundle = path.join(root, 'Bridge Test.app/Contents/Resources/bridge');
    helper = path.join(bundle, 'bin/bridge-pty');
    const module = path.join(bundle, 'plugins/agent-bridge/scripts/panel-shell.mjs');
    fs.mkdirSync(path.dirname(module), {recursive:true});
    fs.mkdirSync(path.dirname(helper), {recursive:true});
    fs.copyFileSync(new URL('../plugins/agent-bridge/scripts/panel-shell.mjs', import.meta.url), module);
    execFileSync('/usr/bin/clang', ['-arch','arm64','-mmacosx-version-min=12.0','-O2','-Wall','-Wextra','-Werror',
      '-framework','Foundation',fileURLToPath(new URL('../scripts/macos-pty.m', import.meta.url)), '-o',helper]);
    const deps = execFileSync('/usr/bin/otool',['-L',helper],{encoding:'utf8'}).trim().split('\n').slice(1);
    for (const line of deps) assert.match(line.trim(), /^\/(System\/Library\/|usr\/lib\/)/);
    ({createShell:open} = await import(pathToFileURL(module)));
  });
  after(() => { if (root) fs.rmSync(root, { recursive:true, force:true }); });

  test('the installed module opens isolated PTYs without Python, resizes, handles UTF-8 and drains output on exit', async t => {
    const dirs = ['工作区 A', 'workspace B'].map(name => path.join(root, name));
    for (const dir of dirs) fs.mkdirSync(dir);
    const [a, b] = dirs.map(dir => {
      const shell = open(dir);
      t.after(() => shell.close());
      return shell;
    });
    const out = () => a.read().output;
    await waitFor(out, /bridge\$ /);
    a.resize(120, 37);
    a.write('test -t 0 && test -t 1 && stty size; pwd; name=中文; printf "A=%s\\n" "$name"\r');
    b.write('pwd; printf "B=[%s]\\n" "$name"\r');
    await waitFor(out, /A=中文\r\n/);
    await waitFor(() => b.read().output, /B=\[\]\r\n/);
    assert.match(out(), /37 120\r\n/);
    assert.ok(out().includes(dirs[0] + '\r\n'));
    assert.ok(b.read().output.includes(dirs[1] + '\r\n'));
    await b.close();
    a.write('printf "%155000s\\n" a; printf "still=%s\\n" "$name"; exit\r');
    await waitFor(out, /still=中文\r\n/);
    for (let i = 0; !a.read().closed && i < 200; i++) await delay(20);
    assert.ok(a.read().closed && a.read().truncated);
    assert.doesNotMatch(out(), /helper failed/i);
  });

  test('Ctrl-C interrupts the foreground command and EOF reaps bash and its foreground group', async t => {
    const shell = open(root);
    t.after(() => shell.close());
    const read = () => shell.read().output;
    await waitFor(read, /bridge\$ /);
    shell.write('printf "shell=%s\\n" "$$"; sleep 20\r');
    const [, pid] = await waitFor(read, /shell=(\d+)/);
    const offset = shell.read().offset;
    await delay(100);
    shell.write('\x03');
    await waitFor(() => shell.read(offset).output, /bridge\$ /);
    shell.write('/bin/sh -c \'trap "" HUP; printf "job=%s\\n" "$$"; exec sleep 20\'\r');
    const [, job] = await waitFor(read, /job=(\d+)/);
    await Promise.all([shell.close(),shell.close()]);
    await Promise.all([Number(pid), Number(job)].map(expectGone));
  });

  test('fragmented input works and the shell does not inherit startup scripts or parent secrets', async t => {
    fs.writeFileSync(path.join(root,'.bashrc'),'echo BAD_STARTUP\n');
    const child = spawn(helper,[root],{cwd:root,env:{HOME:root,PATH:root,BRIDGE_TEST_SECRET:'secret-test',
      BASH_ENV:path.join(root,'.bashrc')}});
    const done = once(child,'close');
    t.after(() => { child.stdin.end(); return done; });
    let output = '';
    child.stdout.setEncoding('utf8').on('data',chunk => { output += chunk; });
    await waitFor(() => output, /bridge\$ /);
    const input = Buffer.from(JSON.stringify({text:'printf "typed=%s:%s:%s\\n" "中" "$BRIDGE_TEST_SECRET" "$HISTFILE"\r'}) + '\n');
    const split = input.indexOf('中') + 1;
    child.stdin.write(input.subarray(0,split));
    await delay(50);
    child.stdin.write(input.subarray(split));
    await waitFor(() => output, /typed=中::\/dev\/null\r\n/);
    assert.doesNotMatch(output, /BAD_STARTUP|secret-test/);
    child.stdin.end();
    assert.deepEqual(await done,[0,null]);
  });

  test('the helper rejects wrong cwd and malformed or oversized frames', () => {
    const run = (dir,input) => spawnSync(helper,[dir],{cwd:root,input,timeout:4000,env:{HOME:root}});
    assert.equal(run(bundle,'').status,1);
    for (const input of ['not-json\n','{"cols":true,"rows":1}\n','{"cols":0,"rows":2}\n',
      '{"text":1}\n',JSON.stringify({text:'x'.repeat(16385)})+'\n','x'.repeat(131072)]) {
      assert.equal(run(root,input).status,1);
    }
  });

  test('a missing or linked bundled executable does not fall back to a project binary or Python', () => {
    const other = path.join(root,'bridge-pty');
    fs.renameSync(helper,other);
    assert.throws(() => open(root));
    fs.symlinkSync(other,helper);
    assert.throws(() => open(root), /Invalid bundled PTY/);
  });
});
