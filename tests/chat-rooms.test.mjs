import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createPanel } from '../plugins/agent-bridge/scripts/panel-server.mjs';
import { readBots,publicText } from '../plugins/agent-bridge/scripts/chat-rooms.mjs';
import { fixture } from './fixtures/panel-example.mjs';

const nonce = () => randomBytes(16).toString('hex');
const ask = (body, to='text-b') => 'BRIDGE_PEER '+JSON.stringify({to,body});
async function setup(t, replies) {
  const {project}=fixture(t);
  const requests=[];
  const server=http.createServer(async (req,res)=>{
    let raw='';
    for await (const data of req) raw+=data;
    const index=requests.length;
    requests.push({body:JSON.parse(raw),url:req.url,auth:req.headers.authorization});
    const reply=replies[index];
    if (reply===null) return res.writeHead(307,{location:'/redirect'}).end();
    if (reply instanceof Promise) await reply;
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify({choices:[{message:{role:'assistant',content:await reply,reasoning_content:'HIDDEN'}}],usage:{total_tokens:12}}));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();});
  const endpoint='http://127.0.0.1:'+server.address().port+'/v1/chat/completions';
  const file=project+'/bots.json';
  fs.writeFileSync(file,JSON.stringify(['a','b','c'].map(id=>({id,name:'Bot '+id,model:'m-'+id,endpoint,apiKey:'PRIVATE-'+id}))),{mode:0o600});
  const panel=createPanel(project,{archiveRoot:project+'/archive',botFile:file,demo:false,native:{list:async()=>({sessions:[]})}});
  t.after(()=>panel.close());
  const {call}=panel;
  const view=async id=>(await call('inbox')).conversations.find(c=>c.id===id);
  const create=async (ids,hybrid=false)=>(await call('createChat',{bots:ids,hybrid,confirmed:true,title:'讨论'})).id;
  const send=async (id,to,text,more={})=>call('sendChat',{id,to,text,confirmed:true,requestId:nonce(),version:(await view(id))?.version,...more});
  const done=async id=>{
    for(let i=0;i<150;i++){
      const chat=await view(id);
      if(chat.status!=='running')return chat;
      await delay(10);
    }
    assert.fail('conversation timeout');
  };
  return {requests,view,create,send,done,call,project,panel};
}

test('ordinary chat, follow-up with preview and addressed group work with zero active Bridge jobs',async t=>{
  const {requests,view,create,send,done,call}=await setup(t,['第一轮答复','第二轮答复','甲的回复','乙的回复']);
  const a='text-a',b='text-b',id=await create([a]);
  const original=(await view(id)).version;
  const requestId=nonce();
  await assert.rejects(send(id,b,'错人'));
  await assert.rejects(send(id,a,'测试',{confirmed:false}));
  await assert.rejects(send(id,a,'api_key: PRIVATE'));
  assert.equal(requests.length,0);
  await send(id,a,'我的问题',{requestId});
  const first=await done(id);
  assert.equal(first.messages.at(-1).text,'第一轮答复');
  assert.ok(first.contextByBot[a].includes('我的问题'));
  await send(id,a,'我的问题',{version:original,requestId});
  await assert.rejects(send(id,a,'篡改',{version:original,requestId}));
  await assert.rejects(send(id,a,'过期预览',{version:original}));
  await send(id,a,'继续');
  assert.equal((await done(id)).messages.at(-1).text,'第二轮答复');
  assert.equal(requests.length,2);
  assert.equal(requests[1].body.messages[1].content,first.contextByBot[a]+'\n\n我：继续');
  const group=await create([a,b]);
  await send(group,a,'只给甲');
  await done(group);
  await send(group,b,'只给乙');
  await done(group);
  assert.equal(requests.length,4);
  assert.equal(requests[3].body.messages[1].content,'只给乙');
  assert.equal(requests[3].body.model,'m-b');
  assert.equal(requests[3].auth,'Bearer PRIVATE-b');
  assert.ok(requests.every(r=>r.url==='/v1/chat/completions'&&!r.body.tools));
  const usage=await call('mobileUsage');
  assert.equal(usage.total.jobs,0);
  assert.deepEqual(usage.chats.map(c=>c.totalTokens),[24,24]);
  assert.doesNotMatch(JSON.stringify(await call('inbox')),/HIDDEN|PRIVATE/);
});

test('hybrid exchanges are addressed, bounded, visible and cannot turn into recursive delegation',async t=>{
  const {requests,create,send,done,call}=await setup(t,[ask('Which field?'),'name','整理好了',ask('Which field?'),
    ask('另一问题'),ask('递归?','text-a'),ask('第三轮'), '关闭后普通发言']);
  const a='text-a',b='text-b';
  const id=await create([a,b],true);
  await send(id,a,'用户提出的问题');
  const first=await done(id);
  assert.deepEqual(requests.map(r=>r.body.model),['m-a','m-b','m-a']);
  assert.equal(requests[1].body.messages[1].content,'Which field?');
  assert.match(requests[2].body.messages[1].content, /name/);
  assert.deepEqual(first.messages.map(m=>m.role),['user','peer','peer','assistant']);
  assert.equal(first.tasks.length,3);
  assert.equal(first.messages.at(-1).text,'整理好了');
  await send(id,a,'重复');
  assert.equal((await done(id)).rounds,1);
  assert.equal(requests.length,4);
  await send(id,a,'嵌套');
  assert.equal((await done(id)).rounds,2);
  assert.equal(requests.length,6);
  await send(id,a,'超过预算');
  assert.equal((await done(id)).messages.at(-1).status,'failed');
  assert.equal(requests.length,7);
  await call('disablePeer',{id});
  await send(id,b,'我继续问');
  const last=await done(id);
  assert.equal(last.autoPeer,false);
  assert.equal(last.messages.at(-1).text,'关闭后普通发言');
  assert.equal((await call('mobileUsage')).chats[0].totalTokens,96);
});

test('no auto retry, redirect, out-of-room forwarding, or forwarding after opt-out',async t=>{
  let release;
  const pending=new Promise(resolve=>{release=resolve;});
  const {requests,create,send,done,call}=await setup(t,[null,ask('Hi?','text-c'),pending]);
  const id=await create(['text-a','text-b'],true);
  await send(id,'text-a','跳转');
  assert.equal((await done(id)).messages.at(-1).status,'failed');
  await send(id,'text-a','越界');
  assert.equal((await done(id)).rounds,0);
  await send(id,'text-a','停止');
  await call('disablePeer',{id});
  release(ask('after opt out?'));
  const last=await done(id);
  assert.equal(last.rounds,0);
  assert.equal(requests.length,3);
  assert.equal(last.messages.filter(m=>m.role==='peer').length,0);
});

test('configured destinations and public content projection fail closed', t=>{
  const {project}=fixture(t), file=project+'/private';
  for(const endpoint of ['http://192.168.0.9/v1/chat/completions','https://user:pass@host/v1/chat/completions',
      'https://host/v1/chat/completions?key=hidden','file:///tmp/v1/chat/completions','https://host/anything']) {
    fs.writeFileSync(file,JSON.stringify([{endpoint,id:'bot',name:'Label',model:'model'}]),{mode:0o600});
    assert.throws(()=>readBots(file));
  }
  fs.chmodSync(file,0o644);
  assert.throws(()=>readBots(file),/permissions/);
  for(const text of ['API_KEY="SECRET-DEMO"','<think>SECRET-DEMO</think>','Bearer SECRET-DEMO','token: SECRET-DEMO']){
    assert.ok(!publicText(text).includes('SECRET-DEMO'));
  }
});

test('empty model responses retain reported usage without displaying private fields',async t=>{
  const {create,send,done,call}=await setup(t,['']);
  const id=await create(['text-a']);
  await send(id,'text-a','Check');
  const row=await done(id);
  assert.equal(row.messages.at(-1).status,'failed');
  assert.equal((await call('mobileUsage')).chats[0].totalTokens,12);
});

test('only individually shared desktop chats sync, revocation prevents a second model request',async t=>{
  const {createInbox}=await import('../plugins/agent-bridge/scripts/conversation-inbox.mjs');
  const {project}=fixture(t);
  const file=project+'/bots.json', requests=[];
  let release;
  const reply=new Promise(resolve=>{release=resolve;});
  const server=http.createServer(async (req,res)=>{
    requests.push(req.url);
    const content=await reply;
    res.end(JSON.stringify({choices:[{message:{role:'assistant',content}}],usage:{total_tokens:5}}));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();});
  const endpoint='http://127.0.0.1:'+server.address().port+'/v1/chat/completions';
  fs.writeFileSync(file,JSON.stringify(['a','b'].map(id=>({id,name:id,model:id,endpoint}))),{mode:0o600});
  const inbox=createInbox(project,{archiveRoot:project+'/archive',native:{list:async()=>({sessions:[]})},botFile:file});
  t.after(()=>inbox.close());
  let paired=true;
  const mobile=(method,p)=>inbox.call(method,p,'phone',()=>paired);
  const {id}=inbox.call('createChat',{title:'private',bots:['text-a','text-b'],hybrid:true,confirmed:true});
  assert.equal((await mobile('inbox')).conversations.length,0);
  assert.throws(()=>mobile('disablePeer',{id}));
  await inbox.sources();
  inbox.authorize({id,enabled:true});
  const [chat]=(await mobile('inbox')).conversations;
  assert.equal(chat.id,id);
  mobile('sendChat',{id,to:'text-a',text:'check',version:chat.version,requestId:nonce(),confirmed:true});
  for(let i=0;i<50 && !requests.length;i++) await delay(20);
  assert.equal(requests.length,1);
  paired=false;
  release(ask('one more?'));
  for(let i=0;i<100 && (await inbox.call('inbox')).conversations[0].status==='running';i++) await delay(20);
  assert.equal((await inbox.call('inbox')).conversations[0].status,'ready');
  assert.equal(requests.length,1);
  inbox.authorize({id,enabled:false});
  paired=true;
  assert.equal(mobile('mobileUsage').chats.length,0);
  assert.equal((await mobile('inbox')).conversations.length,0);
  const created=mobile('createChat',{title:'shared',bots:['text-b'],hybrid:false,confirmed:true});
  assert.equal((await mobile('inbox')).conversations[0].id,created.id);
});

test('desktop snapshots are explicit, read-only, scoped, separately shared and removable after restart',async t=>{
  const {requests,create,send,done,call,project,panel}=await setup(t,[ask('确认字段？'),'已确认','结论','下一条']);
  const id=await create(['text-a','text-b'],true);
  const root=project+'/archive';
  assert.equal(fs.existsSync(root),false);
  await send(id,'text-a','第一条');
  const room=await done(id);
  const save={id,version:room.version,confirmed:true};
  assert.equal(room.canArchive,true);
  await assert.rejects(call('saveArchive',{...save,confirmed:false}));
  await assert.rejects(call('saveArchive',{...save,version:'outdated'}));
  assert.equal(fs.existsSync(root),false);
  const {id:saved}=await call('saveArchive',save);
  assert.match(saved,/^archive-[0-9a-f]{64}$/);
  const source=(await call('sources')).sources.find(s=>s.id===saved);
  assert.equal(source.archived,true);
  assert.equal(source.enabled,false);
  assert.equal((await call('previewSource',{id:saved})).text,'第一条');
  await call('authorize',{id:saved,enabled:true});
  await send(id,'text-a','第二条');
  const updated=await done(id);
  assert.equal((await call('inbox')).conversations.find(c=>c.id===saved).messages.length,4);
  assert.equal((await call('saveArchive',{id,confirmed:true,version:updated.version})).id,saved);
  assert.equal((await call('sources')).sources.find(s=>s.id===saved).enabled,false);
  await call('authorize',{id:saved,enabled:true});
  await panel.close();
  const options={demo:false,archiveRoot:root,botFile:null,native:{list:async()=>({sessions:[]})}};
  const reopened=createPanel(project,options);
  t.after(()=>reopened.close());
  assert.equal((await reopened.call('hubStatus')).running,false);
  const reopenedView=await reopened.call('inbox');
  assert.equal(reopenedView.conversations.length,1);
  const [archive]=reopenedView.conversations;
  assert.equal(archive.status,'readonly');
  assert.deepEqual(archive.messages.map(m=>m.text),updated.messages.map(m=>m.text));
  assert.match(archive.messages[1].from,/Bot a.*m-a/);
  assert.doesNotMatch(JSON.stringify(reopenedView),/PRIVATE|chat\/completions|apiKey|contextByBot|HIDDEN/);
  assert.equal((await reopened.call('sources')).sources.find(s=>s.id===saved).enabled,false);
  await assert.rejects(reopened.call('sendChat',{id:saved,to:'text-a',text:'hello',version:room.version,confirmed:true,requestId:nonce()}));
  const {createInbox}=await import('../plugins/agent-bridge/scripts/conversation-inbox.mjs');
  const restored=createInbox(project,options);
  t.after(()=>restored.close());
  const phone=()=>restored.call('inbox',{},'phone');
  await restored.sources();
  assert.deepEqual((await phone()).conversations,[]);
  restored.authorize({id:saved,enabled:true});
  assert.deepEqual((await phone()).conversations,[archive]);
  restored.authorize({id:saved,enabled:false});
  assert.deepEqual((await phone()).conversations,[]);
  assert.equal((await restored.call('inbox')).conversations.length,1);
  const other=createPanel(fixture(t).project,options);
  t.after(()=>other.close());
  const demo=createPanel(project,{...options,demo:true});
  t.after(()=>demo.close());
  assert.deepEqual((await other.call('inbox')).conversations,[]);
  assert.ok(!(await demo.call('inbox')).conversations.some(c=>c.archived));
  await assert.rejects(demo.call('saveArchive',{...save,id:(await demo.call('inbox')).conversations[0].id}));
  await assert.rejects(reopened.call('deleteArchive',{id:saved}));
  await reopened.call('deleteArchive',{id:saved,confirmed:true});
  assert.deepEqual((await reopened.call('inbox')).conversations,[]);
  await restored.sources();
  assert.deepEqual((await restored.call('inbox')).conversations,[]);
  assert.equal(requests.length,4);
});

test('provider echoes cannot turn a private credential into chat content or a second prompt',async t=>{
  const {requests,create,send,done,project}=await setup(t,['echo PRIVATE-a','ok']);
  const id=await create(['text-a']);
  await send(id,'text-a','检查');
  assert.doesNotMatch(JSON.stringify(await done(id)),/PRIVATE-a/);
  await send(id,'text-a','继续');
  await done(id);
  assert.doesNotMatch(JSON.stringify(requests[1].body),/PRIVATE-a/);
  assert.throws(()=>createPanel(project,{demo:false,botFile:project+'/bots.json',webRoot:project}),/outside mobile assets/);
});
