import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { callTool } from '../plugins/agent-bridge/scripts/mcp-server.mjs';
import { createPanel } from '../plugins/agent-bridge/scripts/panel-server.mjs';
import { peerChannel, checkBody } from '../plugins/agent-bridge/scripts/live-channel.mjs';

const fake = `import readline from 'node:readline'; import fs from 'node:fs';
const send = data => console.log(JSON.stringify(data));
const threadId='thread', turnId='turn';
const call = (id,args) => send({id,method:'item/tool/call',params:{tool:'bridge_peer',threadId,turnId,callId:'call'+id,arguments:args}});
const ask = {to:'beta',body:'Which field?',reply_to:null};
readline.createInterface({input:process.stdin}).on('line', line=>{
 const m=JSON.parse(line);
 const result=result=>send({id:m.id,result});
 if (m.method==='initialize') return result({});
 if (m.method==='config/read') return result({config:{model_provider:'openai'}});
 if (m.method==='account/read') return result({account:{type:'chatgpt'}});
 if (m.method==='thread/start') {
   if (m.params.dynamicTools?.[0]?.name!=='bridge_peer'||m.params.sandbox!=='read-only') process.exit(3);
   return result({thread:{id:threadId},modelProvider:'openai',model:'local'});
 }
 if (m.method==='turn/start') {
   result({turn:{id:turnId}});
   send({method:'turn/started',params:{threadId,turnId}});
   send({method:'thread/tokenUsage/updated',params:{threadId,turnId,tokenUsage:{total:{inputTokens:20,outputTokens:10,totalTokens:30}}}});
   const check=setInterval(()=>{
     if(fs.existsSync('ask')) {fs.unlinkSync('ask');call(901,ask);}
     if(fs.existsSync('blocked')) {fs.unlinkSync('blocked');call(910,ask);}
     if(fs.existsSync('repeat')) {fs.unlinkSync('repeat');call(911,ask);}
     if(fs.existsSync('finish')) {clearInterval(check);send({method:'turn/completed',params:{threadId,turn:{id:turnId,status:'completed'}}});}
   },50);
   return;
 }
 if (m.id>=900 && !m.method) fs.appendFileSync('calls.log',JSON.stringify(m)+'\\n');
 if (m.id===901) call(902,ask);
 if (m.id===902) call(903,{...ask,body:'Second?'});
 if (m.id===903) call(904,{...ask,to:'alpha'});
 if (m.method==='turn/steer') {
   if (m.params.expectedTurnId!==turnId) process.exit(4);
   const msg=JSON.parse(m.params.input[0].text.split('\\n').at(-1));
   fs.appendFileSync('deliveries.log',JSON.stringify(msg)+'\\n');
   result({turnId});
   if (msg.type==='question') call(905,{to:msg.from,body:'Use name',reply_to:msg.message_id});
 }
 if (m.method==='thread/read') result({thread:{turns:[{id:turnId,items:[{type:'agentMessage',text:'done'}]}]}});
});`;

const contract = { complexity:'standard', context:'fixture', allowed_edits:[], preserve:[], integration:'host',
  acceptance_criteria:[{id:'one',description:'fixture',verification_kind:'source',verification:'read'}] };
const worker = { worker:'codex',provider:'openai',mode:'plan',model:'local',effort:'high' };
const endpoint = 'https://chatgpt.com/backend-api/codex';
const collaboration = { mode:'hybrid', participant_ids:['alpha','beta'], max_rounds:1, user_confirmed:true };
const read = f => JSON.parse(fs.readFileSync(f,'utf8'));
async function until(fn) {
  for (let i=0;i<200;i++) { if (fn()) return; await delay(60); }
  assert.fail('Timed out waiting for '+fn);
}

test('MCP → two isolated Codex adapters → dynamic call and live steering → independent host review still required', async t=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'peer-test-')));
  const project=path.join(root,'repo');
  fs.mkdirSync(project);
  const git = (...args)=>execFileSync('git',args,{cwd:project,stdio:'ignore'});
  git('init','-q'); fs.writeFileSync(path.join(project,'file'),'x'); git('add','file');
  git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','fixture');
  const entry=path.join(root,'fixture.mjs'); fs.writeFileSync(entry,fake);
  const old=process.env.CODEX_WORKER_ENTRY; process.env.CODEX_WORKER_ENTRY=entry;
  const jobs=[];
  t.after(async()=>{
    if(old) process.env.CODEX_WORKER_ENTRY=old; else delete process.env.CODEX_WORKER_ENTRY;
    for(const job of jobs) if (read(job+'/state.json').status==='running') await callTool('cancel_task',{job});
    fs.rmSync(root,{recursive:true,force:true});
  });
  const create={project,goal_id:'compare',objective:'fixture',context:'test',read_scope:['file'],allowed_edits:[],
    participants:[{id:'host',kind:'host'},...['alpha','beta'].map(id=>({id,kind:'worker',...worker,endpoint}))],
    acceptance_criteria:contract.acceptance_criteria,collaboration,
    limits:{max_steps:4,max_parallel_total:2,max_parallel_workers:2,max_reworks:0,max_no_progress:1}};
  for(const change of [{user_confirmed:false},{participant_ids:['alpha','host']},{max_rounds:50}]) {
    await assert.rejects(callTool('create_parallel_goal',{...create,collaboration:{...collaboration,...change}}));
  }
  await assert.rejects(callTool('create_parallel_goal',{...create,participants:create.participants.map(p=>p.id==='beta'?{...p,worker:'claude'}:p)}),/Codex/);
  const {goal}=await callTool('create_parallel_goal',create);
  const call=(name,args={})=>callTool(name,{goal,...args});
  await call('plan_goal_tasks',{operation_id:'plan',plan_version:0,tasks:['first','second'].map(id=>({id,kind:'research',mode:'plan',depends_on:[],read_scope:['file'],task_contract:contract}))});
  async function start(task_id,participant_id) {
    const owner={task_id,owner_session_id:'owner'};
    const {workspace,peer_binding,attempt_id,lease_token}=await call('claim_goal_task',{...owner,participant_id,operation_id:'claim'+task_id});
    const spec={...worker,project:workspace.path,task:'check',read_scope:['file'],selection_reason:'local',task_contract:contract,peer_binding,timeout_seconds:45};
    const p=await callTool('prepare_dispatch',spec);
    assert.equal(p.peerBinding,peer_binding);
    const args={...owner,attempt_id,lease_token,operation_id:'start'+task_id,execution:{...spec,prepared_ref:p.preparedRef,endpoint}};
    await assert.rejects(call('start_goal_task',{...args,execution:{...args.execution,peer_binding:'0'.repeat(64)}}),/peer_binding/);
    const result=await call('start_goal_task',args);
    const job=result.attempts.find(a=>a.id===attempt_id).job;
    jobs.push(job);
    await until(()=>fs.existsSync(job+'/usage.json'));
    return {owner:{...owner,attempt_id,lease_token},workspace:workspace.path,job,state:read(job+'/state.json')};
  }
  const a=await start('first','alpha');
  assert.throws(()=>peerChannel(a.state), /running adapter/);
  const b=await start('second','beta');
  const panel=createPanel(project,{archiveRoot:project+'/archive',native:{list:async()=>({sessions:[]})},botFile:null});
  t.after(()=>panel.close());
  const tasks=(await panel.call('snapshot')).tasks;
  assert.equal(tasks.length,2);
  const source=tasks.find(t=>t.participant==='beta').id;
  const id=tasks.find(t=>t.participant==='alpha').id;
  const {shell}=await panel.call('open',{id:source});
  await panel.call('write',{shell,text:'pwd; echo only this line; echo hidden > proof\r'});
  await until(()=>fs.existsSync(b.workspace+'/proof'));
  assert.equal(fs.existsSync(a.workspace+'/proof'),false);
  assert.ok((await panel.call('read',{shell})).output.includes(b.workspace));
  await call('advance_goal',{operation_id:'pause',action:'pause'});
  await assert.rejects(panel.call('share',{shell,source,id,text:'only this line'}));
  fs.writeFileSync(a.workspace+'/blocked','1');
  await until(()=>fs.existsSync(a.workspace+'/calls.log'));
  assert.equal(read(a.workspace+'/calls.log').result.success,false);
  await call('advance_goal',{operation_id:'resume',action:'resume'});
  fs.writeFileSync(a.workspace+'/ask','1');
  await until(()=>fs.existsSync(a.workspace+'/deliveries.log'));
  await until(()=>read(goal+'/goal.json').messages.every(m=>m.delivery==='delivered'));
  const log=read(goal+'/goal.json').messages;
  assert.equal(log.length,2);
  assert.equal(log[1].reply_to,log[0].message_id);
  assert.equal(read(a.workspace+'/deliveries.log').body,'Use name');
  assert.equal(read(b.workspace+'/deliveries.log').body,'Which field?');
  const calls=fs.readFileSync(a.workspace+'/calls.log','utf8').trim().split('\n').map(x=>JSON.parse(x).result);
  assert.deepEqual(calls.map(x=>x.success),[false,true,true,false,false]);
  assert.equal(JSON.parse(calls[2].contentItems[0].text).reused,true);
  const [entrySource]=(await panel.call('sources')).sources.filter(s=>s.platform==='Bridge');
  await panel.call('authorize',{id:entrySource.id,enabled:true});
  const view=await panel.call('inbox');
  const members=view.bots.filter(bot=>bot.canSend);
  assert.equal(members.length,2);
  const {id:room}=await panel.call('createChat',{title:'Live check',bots:members.map(m=>m.id),confirmed:true,hybrid:false});
  const group=(await panel.call('inbox')).conversations.find(c=>c.id===room);
  assert.deepEqual(group.messages.filter(m=>m.role==='peer').map(m=>m.text),['Which field?','Use name']);
  const question={id:room,to:'bot-'+source,text:'Can you confirm?',version:group.version,confirmed:true,requestId:'5'.repeat(32)};
  await panel.call('sendChat',question);
  await until(()=>fs.readFileSync(b.workspace+'/deliveries.log','utf8').includes('Can you confirm?'));
  const input=fs.readFileSync(b.workspace+'/deliveries.log','utf8').trim().split('\n').map(JSON.parse).at(-1);
  assert.deepEqual(input,{type:'human_question',body:question.text});
  await assert.rejects(panel.call('share',{shell,source,id,text:'never printed'}));
  await assert.rejects(panel.call('share',{shell,source:id,id,text:'only this line'}));
  assert.equal((await panel.call('share',{shell,source,id,text:'only this line'})).status,'queued');
  await until(()=>fs.readFileSync(a.workspace+'/deliveries.log','utf8').includes('only this line'));
  assert.equal((await call('read_goal_messages',{recipient:'alpha'})).messages.length,1);
  fs.writeFileSync(b.workspace+'/finish','1');
  await until(()=>read(b.job+'/state.json').status==='ready_for_review');
  const reviewed=(await panel.call('inbox')).conversations.find(c=>c.id===room);
  assert.ok(reviewed.messages.some(m=>m.role==='assistant'&&m.text==='done'&&m.from===question.to));
  await assert.rejects(panel.call('sendChat',{...question,requestId:'6'.repeat(32)}));
  fs.writeFileSync(a.workspace+'/repeat','1');
  await until(()=>read(a.job+'/state.json').status==='needs_attention');
  assert.match(read(a.job+'/state.json').error,/call limit/);
  assert.equal(read(goal+'/goal.json').messages.length,2);
  assert.doesNotMatch(fs.readFileSync(a.workspace+'/deliveries.log','utf8'),/hidden/);
  await panel.call('close',{shell});
  await assert.rejects(call('submit_goal_task',{...b.owner,operation_id:'submit',summary:'done'}),/independent/);
});

test('blocks credential-shaped JSON, exported variables and control sequences',()=>{
  for (const body of ['{"api_key":"fixture-value"}', '{"password":"fixture-value"}', 'TOKEN=fixture-value',
    'https://someone:private@host.invalid','eyJabc.def.ghi','xoxb-fixture-example','AWS_SECRET_ACCESS_KEY=fixture-value', 'Bearer fixture-value', 'a'.repeat(1601), '\x1b[37m']) {
    assert.throws(()=>checkBody(body),/sensitive/);
  }
});
