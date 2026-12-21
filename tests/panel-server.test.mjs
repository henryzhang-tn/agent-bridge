import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fixture, write } from './fixtures/panel-example.mjs';
import { createPanel } from '../plugins/agent-bridge/scripts/panel-server.mjs';
import { createProgressTracker } from '../plugins/agent-bridge/scripts/zcode-progress.mjs';
import { excerpts } from '../plugins/agent-bridge/scripts/live-channel.mjs';

test('only registered workspaces can be opened, including after a path swap', async t => {
  const {project,add,save}=fixture(t);
  const {g,jobs}=add('standard');
  const panel=createPanel(project,{archiveRoot:project+'/archive',botFile:null});
  t.after(()=>panel.close());
  const {tasks}=await panel.call('snapshot');
  const source=tasks.find(x=>x.workspace===jobs[0].project);
  await assert.rejects(panel.call('open',{id:'/tmp',cwd:'/tmp'}),/Unknown task/);
  await assert.rejects(panel.call('write',{shell:'made-up',text:'pwd'}),/Unknown terminal/);
  const root=jobs[0].project;
  fs.renameSync(root,root+'-old');
  fs.symlinkSync(root+'-old',root);
  await assert.rejects(panel.call('open',{id:source.id}),/Unknown task/);
  g.attempts[1].workspace.path=project;
  save(g);
  assert.equal((await panel.call('snapshot')).tasks.length,0);
});

test('untrusted records cannot expose prompts or credentials, send to legacy jobs or restore forged terminal input', async t => {
  const {project,add}=fixture(t);
  const {jobs:[state]}=add('hybrid');
  const panel=createPanel(project,{archiveRoot:project+'/archive',botFile:null});
  t.after(()=>panel.close());
  write(state.job+'/state.json',{...state,childPid:process.pid,transport:'codex',status:'running',
    destination:{endpoint:'https://host.invalid/route?key=PRIVATE'},taskContract:{context:'PRIVATE'}});
  write(state.job+'/excerpt-'+'a'.repeat(64)+'.json',{body:'PRIVATE',status:'queued'});
  assert.deepEqual(excerpts(state),[]);
  const progress=createProgressTracker(state.job);
  progress.bindSession('PRIVATE');
  progress.toolStarted('PRIVATE','PRIVATE');
  progress.toolFinished('PRIVATE','PRIVATE',false);
  progress.close();
  const snap=await panel.call('snapshot');
  const row=snap.tasks.find(x=>x.workspace===state.project);
  assert.equal(row.sendable,false);
  assert.equal(row.endpoint,'');
  assert.deepEqual(row.events.map(e=>e.phase),['starting','tools','waiting_for_model']);
  assert.doesNotMatch(JSON.stringify(snap), /PRIVATE/);
  const old=path.join(state.job,'progress.json');
  fs.renameSync(old,old+'.old');
  fs.symlinkSync(old+'.old',old);
  assert.deepEqual((await panel.call('snapshot')).tasks.find(x=>x.id===row.id).events,[]);
});

test('sample data is isolated, non-live and demonstrates opposite time and token changes',async t=>{
  const {project,add}=fixture(t,true);
  add('standard'); add('hybrid');
  const panel=createPanel(project,{archiveRoot:project+'/archive',botFile:null});
  t.after(()=>panel.close());
  const {tasks,usage}=await panel.call('snapshot');
  assert.equal(tasks.length,4);
  assert.ok(tasks.every(x=>x.goalId.startsWith('sample-') && !x.sendable && x.events.length===5));
  assert.equal(usage.comparisons[0].workerTokensPct,20);
  assert.equal(usage.comparisons[0].elapsedPct,-40);
});
