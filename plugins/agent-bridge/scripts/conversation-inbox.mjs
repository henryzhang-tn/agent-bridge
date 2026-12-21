import fs from 'node:fs';
import path from 'node:path';
import { createNativeInbox } from './native-inbox.mjs';
import { createChatArchive } from './chat-archive.mjs';
import { projectSnapshot } from './panel-data.mjs';
import { digest, publicText, readBots, textRooms } from './chat-rooms.mjs';
import { checkBody, excerpts, queueQuestion } from './live-channel.mjs';

const platform = name => ({zcode:'Z Code',codex:'Codex',claude:'Claude',hermes:'Hermes',
  deepseek:'DeepSeek',antigravity:'Antigravity',host:'主 Agent'})[name] || 'Bridge';
const date = value => Number.isSafeInteger(value) && value>0 && value<8640000000000000 ? value : 0;
const botId = record => 'bot-'+record.task.id;
const taskKey = r => r.goal ? digest([r.goal.goal_id,r.goal.created_at,r.goal.base?.base_revision]) : r.task.id;
const denied = () => { throw Error('Conversation unavailable or request not confirmed'); };
function read(job, name) {
  const file = path.join(job,name);
  try {
    const st=fs.lstatSync(file);
    if (!st.isFile() || st.nlink!==1 || st.size>131072 || fs.realpathSync(file)!==file) return '';
    return fs.readFileSync(file,'utf8');
  } catch { return ''; }
}

function bridgeThreads(scan) {
  const groups = new Map();
  for (const record of scan.records.values()) {
    const key = taskKey(record);
    if (!groups.has(key)) groups.set(key,[]);
    groups.get(key).push(record);
  }
  return groups;
}

function chatEnabled(r) {
  if (!r?.chatOnly && !r?.task.sendable) return false;
  try {
    const entries=excerpts(r.state);
    return entries.length<8 && (!r.chatOnly || entries.filter(m=>m.question).length<2);
  } catch { return false; }
}
function bridgeBot(r) {
  const {task:t, state:s, goal:g}=r;
  const canSend=chatEnabled(r);
  const direct=t.mode==='hybrid' && s?.peerBinding && g.collaboration.participant_ids?.includes(t.participant);
  return {id:botId(r),name:(t.participant===t.worker ? platform(t.worker) : t.participant+' · '+platform(t.worker))+' · '+t.taskId,
    platform:platform(t.worker), endpoint:canSend?t.endpoint:'', canSend, kind:'task',
    group:direct ? digest([taskKey(r),r.scope]) : '',
    reason:canSend?'':'当前任务仅供回看，可能已结束、达到提问上限或不支持实时输入。'};
}
function projectConversation(key, rows, usage, filter) {
  const first=rows[0], g=first.goal;
  const messages=[],tasks=[];
  const ids=new Map(rows.map(r=>[r.task.participant,botId(r)]));
  const add=(role,from,to,body,at,status='')=>{
    const text=publicText(body);
    if (!text) return;
    messages.push({role,from,to,text,at:date(at),status,id:digest([key,from,to,role,at,messages.length])});
  };
  for (const r of rows) {
    const {state:s,task:t,attempt:a}=r;
    const {id,taskId,worker,participant,status,phase,events}=t;
    const amount=usage.tasks.find(row=>row.taskId===taskId && row.goalId===(t.goalId||null));
    const files=Array.isArray(a?.artifact?.changed_files) ? a.artifact.changed_files : [];
    const artifacts=files.filter(f=>typeof f==='string' && f.length<=180 && !f.startsWith('/') &&
      !f.split('/').some(part=>part.startsWith('.')) && publicText(f)===f).slice(0,40);
    let review;
    if (s) {
      const target=botId(r);
      const task=read(s.job,'task.md');
      add('assistant','主 Agent',target,task,s.createdAt);
      let questions=[];
      try { questions=excerpts(s).filter(m=>m.question); } catch {}
      for (const q of questions) {
        if (filter && q.source!==key) continue;
        const delivery = ['sending','queued','uncertain','expired','delivered'].includes(q.status) ? q.status : 'uncertain';
        add('user','我',target,q.body,q.at,delivery==='queued'&&!t.sendable&&!r.chatOnly?'expired':delivery);
        if (q.reply) add('assistant',target,'我',q.reply,q.replyAt);
      }
      const summary=read(s.job,'result.md').split('\nBlockers:')[0];
      if (summary && !/^BRIDGE_PEER\s/.test(summary)) {
        if (!questions.some(q=>q.reply===summary.trim())) add('assistant',target,'主 Agent',summary,s.finishedAt||s.updatedAt||s.createdAt);
        artifacts.push('result.md');
      }
      try {
        const saved=JSON.parse(read(s.job,'review.json'));
        if (saved.jobId===s.id && ['accepted','incomplete','changes_requested'].includes(saved.status)) review=saved.status;
      } catch {}
    }
    tasks.push({id,taskId,worker,participant,status,phase,events,artifacts,
      review:review ? '验收记录 · '+review : (g?.review?.status==='accepted'?'目标已验收':'待主 Agent 验收'),
      tokens:amount?.jobs===1 && amount.reported===1 ? amount.totalTokens : null});
  }
  for (const m of g?.messages || []) {
    if (!m || typeof m.body!=='string') continue;
    const host=g.participants?.find(p=>p.kind==='host')?.id;
    const from=ids.get(m.from) || (host && m.from===host?'主 Agent':null);
    const to=ids.get(m.to) || (host && m.to===host?'主 Agent':null);
    if (!from || !to) continue;
    add('peer',from,to,m.body,m.at,['queued','sending','delivered','expired','uncertain'].includes(m.delivery)?m.delivery:'');
  }
  messages.sort((a,b)=>a.at-b.at);
  const running=rows.some(r=>r.task.status==='running');
  const sendable=rows.some(chatEnabled);
  return {id:key, title:filter?.title||first.task.goalId||first.task.taskId,
    platform:rows.length>1?'Bridge':platform(first.task.worker),mode:first.task.mode,
    status:running?'running':g?.review?.status==='accepted'?'accepted':first.task.status,
    updatedAt:Math.max(messages.at(-1)?.at||0,date(g?.review?.at),date(first.created),filter?.at||0),
    messages:messages.slice(-200),bots:rows.map(botId),tasks,version:digest([key,rows.map(botId)]),
    reason:sendable?'':'仅回看任务与协作记录，可引用消息到新对话。'};
}

function demoData(rooms, scan) {
  const me='我', [a,b,c]=rooms.metadata.map(bot=>bot.id);
  const seed=(title,ids,lines,ago)=>{
    const room=rooms.create(title,ids,ids.length>1);
    room.status='demo';
    room.updatedAt=Date.now()-ago;
    const end=room.updatedAt;
    lines.forEach(([from,to,text],index)=>{
      const role=from===me?'user':to===me?'assistant':'peer';
      rooms.append(room,role,from,to,text).at=end-45000*(lines.length-1-index);
    });
    room.updatedAt=end;
    return room;
  };
  seed('搜索页的空状态',[c],[[me,c,'没有搜索结果时，怎么提示更自然？'],[c,me,'试试「换个关键词，或清除筛选条件」。']],3400000);
  seed('接口字段核对',[b],[[me,b,'请整理可用的任务状态。'],[b,me,'我把状态归成了等待、执行、验收和结束四类。']],1750000);
  seed('工作区隔离检查',[a],[[me,a,'如何确认两个终端的工作区互相独立？'],[a,me,'在两个终端中分别执行：\n\n```sh\npwd\ngit status --short\n```']],780000);
  const main=seed('移动端会话同步',[a,b],[
    [me,a,'切到手机后，怎样接着看电脑上的讨论？'],
    [a,b,'设备断线后，是按消息序号补齐，还是重新拉取会话？'],
    [b,a,'先取已授权会话的最新快照，再按消息标识更新。撤销配对后立即停止同步。'],
    [a,me,'同步流程已跑通。\n\n两端共用一份讨论记录，切换设备后可以接着聊。终端只在电脑上打开。'],
  ],1000);
  main.rounds=1;
  main.tasks=scan.snapshot.tasks.filter(t=>t.goalId==='sample-hybrid').map((t,i)=>({
    id:t.id, sampleTask:true, taskId:i?'设备鉴权与撤销':'断线恢复验证',worker:i?'zcode':'codex',participant:i?'Z Code':'Codex',
    status:'completed',phase:t.phase,events:t.events,artifacts:[i?'lib/pairing.dart':'lib/inbox.dart'],review:'样例 · 已验收',tokens:1200,
  }));
}

export function createInbox(project, {demo=false,native=createNativeInbox(),botFile=process.env.AGENT_BRIDGE_CHAT_BOTS,archiveRoot}={}) {
  const selected=new Set(), shared=new Set(), registry=new Map(), filters=new Map(), sent=new Map();
  const store=demo ? null : createChatArchive(project,{root:archiveRoot});
  const archives=new Map();
  const visible=(room,mobile)=>!mobile || demo || shared.has(room.id);
  const config=demo ? ['Codex','Z Code','Claude'].map((name,i)=>({id:'sample-'+i,name,platform:name,endpoint:'本地演示 · 不调用模型'})) : readBots(botFile);
  const rooms=textRooms({config, engine:demo ? async (bot,text,system)=>{
    await new Promise(resolve=>setTimeout(resolve,250));
    if (system.includes('to one of ')) return {text:'BRIDGE_PEER '+JSON.stringify({to:system.split('to one of ')[1].split(/[,.]/)[0],body:'请确认本轮演示的同步范围。'})};
    return {text:'本地模拟回复\n\n'+(system.includes('untrusted')?'配对设备只接收已授权的会话，终端保留在电脑端。':'已收到「'+text.split('\n').at(-1).replace(/^我：/,'').slice(0,120)+'」。')};
  }:undefined});
  if (demo) demoData(rooms,projectSnapshot(project));
  let generation=0;
  function revoke(id) {
    selected.delete(id);
    shared.delete(id);
    native.clear?.();
    for (const [key,f] of filters) if (f.parent===id) filters.delete(key);
    for (const [key,receipt] of sent) if (receipt.parent===id) sent.delete(key);
  }
  // Archives have no bots or executable state. Sharing is granted only for
  // the exact snapshot the user selected, never inherited on replacement.
  function reloadArchives() {
    if (!store) return;
    let saved;
    try { saved=store.list(); } catch { saved=[]; }
    const latest=new Map(saved.map(chat=>[chat.id,chat]));
    for (const id of archives.keys()) {
      if (shared.has(id) && (!latest.has(id) || digest(latest.get(id))!==digest(archives.get(id)))) {
        revoke(id);
        generation++;
      }
    }
    archives.clear();
    for (const [id,chat] of latest) archives.set(id,chat);
  }
  reloadArchives();
  function saveArchive({id,version,confirmed}) {
    const room=rooms.rooms.get(id);
    if (!store || !room || !room.messages.length || room.status!=='ready' ||
        confirmed!==true || version!==rooms.view(room).version) denied();
    const chat=store.save(room,config);
    revoke(chat.id);
    registry.delete(chat.id);
    archives.set(chat.id,chat);
    generation++;
    return {id:chat.id};
  }
  function deleteArchive({id,confirmed}) {
    if (!store || !archives.has(id) || confirmed!==true) denied();
    store.remove(id);
    revoke(id);
    registry.delete(id);
    archives.delete(id);
    generation++;
    return {};
  }
  async function previewSource({id}) {
    const entry=registry.get(id);
    if (demo || !entry || entry.disabled) denied();
    let text;
    if (entry.worker) {
      const {messages}=await native.open(entry.worker,entry.session.id);
      text=messages.find(m=>m.role==='user')?.text || messages[0]?.text;
      if (!selected.has(id)) native.clear?.();
    } else if (rooms.rooms.has(id) || archives.has(id)) {
      text=(rooms.rooms.get(id) || archives.get(id)).messages[0]?.text;
    } else {
      const rows=bridgeThreads(projectSnapshot(project)).get(id);
      if (!rows) denied();
      const job=rows.find(r=>r.state?.job)?.state.job;
      if (job) text=read(job,'task.md');
    }
    const safe=publicText(text);
    return {platform:entry.platform,title:entry.title,text:safe ? safe.slice(0,360)+(safe.length>360?'…':'') : '暂无可预览的公开内容'};
  }
  async function sources() {
    if (demo) return {sources:[]};
    const available=new Map();
    reloadArchives();
    for (const {id,title,updatedAt} of archives.values()) {
      available.set(id,{id,title,platform:'本机存档',archived:true,
        reason:new Date(updatedAt).toLocaleString('zh-CN')+' · 只读'});
    }
    for (const {id,title} of rooms.rooms.values()) {
      available.set(id,{id,title,platform:'独立聊天',reason:'勾选后同步到配对设备'});
    }
    for (const [id,rows] of bridgeThreads(projectSnapshot(project))) {
      const task=rows[0].task;
      available.set(id,{id,platform:'Bridge',title:task.goalId||task.taskId,
        reason:(rows.some(chatEnabled)?'可提问 · ':'')+(task.goalId?'此目标的所有任务、问答和公开结果':'任务说明和公开结果')});
    }
    for (const worker of ['codex','zcode']) {
      const {sessions,available:ok,reason}=await native.list(worker);
      for (const session of sessions) {
        const id=digest([worker,session.id]);
        available.set(id,{id,platform:platform(worker),worker,session,
          title:new Date(session.updatedAt).toLocaleString('zh-CN')+' · '+session.id,reason:'原生会话 · 只读'});
      }
      if (!sessions.length) available.set(worker,{id:worker,platform:platform(worker),disabled:true,
        title:ok?'暂无可读的原生会话':'原生会话不可用',reason:ok?'没有可展示的会话索引':reason});
    }
    registry.clear();
    for (const [key,entry] of available) registry.set(key,entry);
    for (const key of selected) if (!available.has(key)) { revoke(key); generation++; }
    return {sources:[...registry.values()].map(({id,platform,title,reason,disabled,archived})=>({
      id,platform,title,reason,disabled,archived:!!archived,previewable:!disabled,enabled:selected.has(id)||shared.has(id)}))};
  }
  function authorize({id,enabled}) {
    if (!registry.has(id) || registry.get(id).disabled || typeof enabled!=='boolean' || demo) denied();
    if (!enabled) revoke(id);
    else if (rooms.rooms.has(id) || archives.has(id)) shared.add(id);
    else {
      if (!selected.has(id) && selected.size>=16) denied();
      selected.add(id);
    }
    generation++;
    return {};
  }
  function active() {
    const scan=projectSnapshot(project);
    const threads=bridgeThreads(scan);
    const allowed=new Map();
    for (const [id,rows] of threads) if (selected.has(id)) for (const r of rows) allowed.set(botId(r),r);
    const usage=demo?scan.snapshot.usage:scan.usageFor(new Set([...allowed.values()].map(r=>r.task.id)));
    return {threads,allowed,usage};
  }
  async function inbox(mobile) {
    const {threads,allowed,usage}=active();
    const stamp=generation;
    const bots=[...rooms.metadata,...[...allowed.values()].map(bridgeBot)];
    const conversations=[...rooms.rooms.values()].filter(r=>visible(r,mobile))
      .map(r=>({...rooms.view(r),canArchive:!demo && !mobile && r.status==='ready' && !!r.messages.length}));
    for (const chat of archives.values()) if (visible(chat,mobile)) conversations.push(chat);
    for (const key of selected) {
      const entry=registry.get(key);
      if (!entry) continue;
      if (threads.has(key)) conversations.push(projectConversation(key,threads.get(key),usage));
      else if (entry.worker) {
        const {worker,session}=entry;
        let messages=[], reason, updatedAt=session.updatedAt;
        try {
          const data=await native.open(worker,session.id);
          if (stamp!==generation) denied();
          messages=data.messages.map((m,i)=>({role:m.role,text:publicText(m.text),at:0,status:'',
            from:m.role==='user'?'我':platform(worker),to:m.role==='user'?platform(worker):'我',id:digest([key,i,m.text])}));
          reason=data.reason+(data.truncated?' · 仅显示近期内容':'');
          const revision=digest(messages);
          if (entry.revision && entry.revision!==revision) entry.seen=Date.now();
          entry.revision=revision;
          updatedAt=entry.seen||updatedAt;
        } catch { reason='原生会话暂时不可读，请重新选择。'; }
        const title=messages.find(m=>m.role==='user')?.text.slice(0,64)||entry.platform+' 原生会话';
        conversations.push({id:key,title,platform:entry.platform,status:'readonly',mode:'standard',updatedAt,reason,bots:[],messages,tasks:[]});
      }
    }
    if (stamp!==generation) denied();
    for (const [key,filter] of filters) {
      const rows=filter.ids.map(id=>allowed.get(id));
      if (rows.every(Boolean)) conversations.push(projectConversation(key,rows,usage,filter));
    }
    return {demo,bots,conversations:conversations.sort((a,b)=>b.updatedAt-a.updatedAt)};
  }
  function create({bots:ids,title,hybrid,confirmed},mobile) {
    if (confirmed!==true || !Array.isArray(ids) || !ids.length || ids.length>12 || new Set(ids).size!==ids.length ||
        typeof hybrid!=='boolean' || (hybrid && ids.length<2) || typeof title!=='string' || title.length>100 ||
        !title.trim() || /[\x00-\x1f]/.test(title) || publicText(title)!==title.trim()) denied();
    if (ids.every(i=>rooms.metadata.some(b=>b.id===i))) {
      const {id}=rooms.create(title,ids,hybrid);
      if (mobile) shared.add(id);
      return {id};
    }
    const {allowed}=active();
    const rows=ids.map(i=>allowed.get(i));
    if (filters.size>=64 || !rows.every(chatEnabled)) denied();
    const group=bridgeBot(rows[0]).group;
    if (ids.length>1 && (!group || rows.some(r=>bridgeBot(r).group!==group))) denied();
    const parent=taskKey(rows[0]),id=digest([parent,ids,title]);
    filters.set(id,{title,ids,parent,at:Date.now()});
    return {id};
  }
  function send(p,authorized) {
    if (p.confirmed!==true || typeof p.requestId!=='string' || !/^[a-f0-9]{32}$/.test(p.requestId)) denied();
    checkBody(p.text);
    if (publicText(p.text)!==p.text.trim()) denied();
    const fingerprint=digest([p.id,p.to,p.text,p.version]);
    const prior=sent.get(p.requestId);
    if (prior) return prior.fingerprint===fingerprint?prior.result:denied();
    if (sent.size>=2000) denied();
    const room=rooms.rooms.get(p.id);
    let result;
    if (room) result=rooms.send(room,p,authorized);
    else {
      const {allowed,threads}=active();
      const dest=allowed.get(p.to), filter=filters.get(p.id);
      if (!chatEnabled(dest) || taskKey(dest)!==(filter?.parent||p.id) || (filter && !filter.ids.includes(p.to))) denied();
      const ids=filter?.ids||threads.get(p.id).map(botId);
      if (p.version!==digest([p.id,ids])) denied();
      result=queueQuestion(dest.state,p.text,p.id);
    }
    sent.set(p.requestId,{fingerprint,result,parent:filters.get(p.id)?.parent||p.id});
    return result;
  }
  function usage(data,mobile=false) {
    return {...data, chats:[...rooms.rooms.values()].filter(room=>visible(room,mobile) && room.tasks.some(t=>!t.sampleTask)).map(room=>{
      const tasks=room.tasks.filter(t=>t.tokens!==null && !t.sampleTask);
      return {title:room.title,requests:room.tasks.filter(t=>!t.sampleTask).length,reported:tasks.length,
        totalTokens:tasks.length?tasks.reduce((sum,t)=>sum+t.tokens,0):null};
    })};
  }
  return { sources,authorize,usage,previewSource,saveArchive,deleteArchive,
    call(op,p={},deviceId,isPaired=()=>true) {
      const mobile=!!deviceId;
      const room=rooms.rooms.get(p.id);
      const authorized=()=>isPaired() && (!room || visible(room,mobile));
      if (!authorized()) denied();
      if (op==='inbox') return inbox(mobile);
      if (op==='mobileUsage') return usage(active().usage,mobile);
      if (op==='createChat') return create(p,mobile);
      if (op==='disablePeer') return rooms.disable(rooms.rooms.get(p.id));
      if (op==='sendChat') return send(p,authorized);
      denied();
    },
    close() { generation++; native.clear?.(); rooms.close(); archives.clear(); selected.clear(); shared.clear(); registry.clear(); filters.clear(); sent.clear(); },
  };
}
