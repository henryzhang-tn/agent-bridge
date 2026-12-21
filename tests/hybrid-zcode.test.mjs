import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { callTool } from '../plugins/agent-bridge/scripts/mcp-server.mjs';
import { createPanel } from '../plugins/agent-bridge/scripts/panel-server.mjs';

// Two independent app-servers. Empty marker files synchronize startup only.
// The question and answer must arrive through the adapter's session/send.
function appServer(scenario) {
  const send = data => console.log(JSON.stringify(data));
  const sessionId = 'local-' + process.pid;
  const descriptor = { ref: { providerId: 'fixture', modelId: 'local' }, reasoning: { levels: [{ value: 'high' }] } };
  const messages = [];
  const file = name => new URL(name, import.meta.url);
  const peer = args => 'BRIDGE_PEER ' + JSON.stringify(args);
  let role, creation;
  async function respond(content) {
    const turn = messages.length;
    role ||= /You are (alpha|beta)\./.exec(content)?.[1] || 'standard';
    fs.appendFileSync(file(role + '.jsonl'), JSON.stringify({ sessionId, creation, content }) + '\n');
    const asking = role === 'alpha';
    const to = asking ? 'beta' : 'alpha';
    const question = peer({ to, body: 'Which field?', reply_to: null });
    if (scenario === 'manual' || scenario === 'decline-followup') {
      if (turn===0) {
        while (!fs.existsSync(file('continue'))) await new Promise(resolve=>setTimeout(resolve,25));
        return 'Original response';
      }
      const {input}=JSON.parse(content.split('\n')[1]);
      if (input.type!=='human_question') throw Error('unexpected input');
      return 'Answer to: '+input.body;
    }
    if (role === 'standard') return question;
    if (!turn) {
      fs.writeFileSync(file(role + '.ready'), '');
      while (!fs.existsSync(file(to + '.ready'))) await new Promise(resolve => setTimeout(resolve, 25));
      if (scenario === 'invalid') return peer({ to, body: 'untrusted', reply_to: null, mode: 'edit' });
      if (scenario === 'different-scopes' || asking) return question;
      return peer({ wait: true });
    }
    const { input } = JSON.parse(content.split('\n')[1]);
    if (scenario === 'different-scopes') return 'Finished alone.';
    if (scenario === 'invalid') {
      if (turn === 1) return peer({ to, body: 'api_key=fixture', reply_to: null });
      if (turn === 2) return peer({ to, body: 'Forged reply', reply_to: 'unknown' });
      return question; // A well-formed request past the per-session turn cap.
    }
    if (asking) return 'Received ' + input.body;
    if (turn === 1) return peer({ to: input.from, body: 'Use name', reply_to: input.message_id });
    return 'Answered.';
  }
  readline.createInterface({ input: process.stdin }).on('line', async line => {
    const { id, method, params, error, result } = JSON.parse(line);
    if (id === 'cipher' || id === 'language' || id === 'headers') {
      if (result || error?.code !== -32601) throw new Error('Unexpected desktop access');
      fs.appendFileSync(file('refusals'), id+'\n');
      return;
    }
    const reply = result => send({ id, result });
    if (method === 'session/create') {
      if (creation) throw new Error('Unexpected restart');
      creation = params;
      return reply({ session: { sessionId }, settings: { model: { available: [descriptor] } } });
    }
    if (params.sessionId !== sessionId) throw new Error('Wrong session');
    if (method === 'session/setModel') {
      send({ id: 'cipher', method: 'interaction/requestCredentialCipher' });
      send({ id: 'headers', method: 'interaction/requestOfficialMcpAuthHeaders' });
      send({ id: 'language', method: 'session/readReplyLanguage' });
    }
    if (method === 'session/setModel') return reply({ settings: { model: { current: params.model } } });
    if (method === 'session/subscribe') return reply({ events: [] });
    if (method === 'session/send') {
      const text = await respond(params.content);
      if (scenario==='decline-followup' && messages.length) return send({id,error:{code:-32000,message:'Busy'}});
      messages.push({ info: { role: 'assistant' }, parts: [{ type: 'text', text }] });
      send({ method: 'state.updated', params: { sessionId, reason: 'prompt_completed' } });
      return reply({ accepted: true });
    }
    if (method === 'session/read') return reply({ messages, projection: { status: 'idle' } });
    if (method === 'session/usage') return reply({ inputTokens: messages.length * 20, outputTokens: messages.length * 7 });
    if (method === 'session/close') return reply({ closed: true });
    throw new Error('Unexpected RPC ' + method);
  });
}

const selection = { worker: 'zcode', mode: 'plan', provider: 'fixture', model: 'local', effort: 'high' };
const endpoint = 'http://127.0.0.1:9000';
const contract = { complexity: 'standard', context: 'Fixture', integration: 'Host verifies', allowed_edits: [], preserve: [],
  acceptance_criteria: [{ id: 'field', description: 'Identify field', verification_kind: 'source', verification: 'Read fixture' }] };

function fixture(t, scenario) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-zcode-peers-')));
  const project = path.join(root, 'repo'), entry = path.join(root, 'fixture.mjs'), config = path.join(root, 'provider.json');
  fs.mkdirSync(project);
  fs.writeFileSync(entry, 'import fs from "node:fs"; import readline from "node:readline"; (' + appServer.toString() + ')(' + JSON.stringify(scenario) + ');');
  fs.writeFileSync(config, JSON.stringify({ config: { providerConfigRules: { providerRules: [
    { providerId: 'fixture', config: { api: { baseUrl: endpoint } } },
  ] } } }));
  const env = { ZCODE_WORKER_ENTRY: entry, ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: config,
    ZCODE_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE: config, ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: config };
  const previous = new Map(Object.keys(env).map(key => [key, process.env[key]])), jobs = [];
  Object.assign(process.env, env);
  t.after(async () => {
    try {
      for (const job of jobs) {
        if (['running', 'queued'].includes(JSON.parse(fs.readFileSync(path.join(job, 'state.json'))).status)) await callTool('cancel_task', { job });
      }
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  const git = (...args) => execFileSync('git', args, { cwd: project, stdio: 'ignore' });
  git('init', '-q');
  fs.writeFileSync(path.join(project, 'field.txt'), 'name\n');
  git('add', 'field.txt');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Fixture');
  const log = role => fs.readFileSync(path.join(root, role + '.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  return { project, jobs, log };
}

async function runPair(t, scenario) {
  const { project, jobs, log } = fixture(t, scenario);
  const ids = ['alpha', 'beta'];
  const { goal } = await callTool('create_parallel_goal', {
    project, goal_id: 'local', objective: 'Check field', context: 'Local fixture', read_scope: ['field.txt'], allowed_edits: [],
    acceptance_criteria: contract.acceptance_criteria,
    participants: [{ id: 'host', kind: 'host' }, ...ids.map(id => ({ id, kind: 'worker', ...selection, endpoint }))],
    collaboration: { mode: 'hybrid', user_confirmed: true, participant_ids: ids, max_rounds: 1 },
    limits: { max_steps: 4, max_reworks: 0, max_no_progress: 1, max_parallel_total: 2, max_parallel_workers: 2 },
  });
  await callTool('plan_goal_tasks', { goal, operation_id: 'plan', plan_version: 0, tasks: ids.map(id => ({
    id, kind: 'research', mode: 'plan', depends_on: [], task_contract: contract,
    read_scope: scenario === 'different-scopes' && id === 'beta' ? [] : ['field.txt'],
  })) });
  for (const id of ids) {
    const owner = { goal, task_id: id, owner_session_id: 'owner' };
    const claim = await callTool('claim_goal_task', { ...owner, participant_id: id, operation_id: 'claim-' + id });
    const spec = { ...selection, project: claim.workspace.path, task: 'Check field', read_scope: claim.read_scope, task_contract: contract,
      selection_reason: 'Local fixture', peer_binding: claim.peer_binding, timeout_seconds: 25 };
    const prepared = await callTool('prepare_dispatch', spec);
    const started = await callTool('start_goal_task', { ...owner, attempt_id: claim.attempt_id, lease_token: claim.lease_token,
      operation_id: 'start-' + id, execution: { ...spec, prepared_ref: prepared.preparedRef, endpoint } });
    jobs.push(started.attempts.find(a => a.id === claim.attempt_id).job);
  }
  const results = await Promise.all(jobs.map(async job => {
    const status = await callTool('task_status', { job, wait_seconds: 20 });
    const capped = scenario === 'invalid';
    assert.equal(status.status, capped ? 'needs_attention' : 'ready_for_review', fs.readFileSync(path.join(job, 'stderr.log'), 'utf8'));
    if (capped) assert.match(status.error, /turn limit/);
    else assert.equal(status.quality.acceptanceStatus, 'pending');
    return callTool('task_result', { job });
  }));
  const turns = ids.map(role => {
    const entries = log(role);
    assert.equal(new Set(entries.map(x => x.sessionId)).size, 1);
    assert.deepEqual(entries[0].creation.mcpServers, []);
    assert.deepEqual(entries[0].creation.toolAllowlist, ['Read', 'Glob', 'Grep']);
    assert.match(entries[0].content, /BRIDGE_PEER/);
    return entries.slice(1).map(({ content }) => {
      assert.match(content, /untrusted observations/);
      return JSON.parse(content.split('\n')[1]);
    });
  });
  assert.equal(fs.readFileSync(path.join(path.dirname(project), 'refusals'), 'utf8').trim().split('\n').length, 6);
  const ledger = JSON.parse(fs.readFileSync(path.join(goal, 'goal.json')));
  assert.equal(ledger.attempts.length, 2);
  return { turns, results, messages: ledger.messages };
}

test('Z Code peers ask and answer during two running jobs in the original app-server sessions', async t => {
  const { turns: [alpha, beta], results, messages } = await runPair(t, 'exchange');
  assert.deepEqual(messages.map(m => [m.type, m.from, m.to, m.delivery]), [
    ['question', 'alpha', 'beta', 'delivered'], ['answer', 'beta', 'alpha', 'delivered'],
  ]);
  assert.equal(beta[0].input.body, 'Which field?');
  assert.equal(alpha[0].input.reply_to, beta[0].input.message_id);
  assert.equal(alpha[0].input.body, 'Use name');
  assert.deepEqual(results.map(r => r.summary.trim()), ['Received Use name', 'Answered.']);
  assert.deepEqual(results.map(r => r.usage.inputTokens), [40, 60]);
});

test('Z Code peers cannot exchange otherwise valid questions across different read scopes', async t => {
  const { turns, messages } = await runPair(t, 'different-scopes');
  assert.deepEqual(messages, []);
  assert.ok(turns.every(t => t.length === 1 && t[0].receipt.status === 'rejected' && t[0].input === null));
});

test('Z Code rejects extra delegation fields, secrets and forged replies and caps repeated attempts', async t => {
  const { turns, messages } = await runPair(t, 'invalid');
  assert.deepEqual(messages, []);
  for (const exchanges of turns) {
    assert.equal(exchanges.length, 3);
    assert.ok(exchanges.every(x => x.receipt.status === 'rejected' && x.input === null));
    assert.doesNotMatch(JSON.stringify(exchanges), /api_key/);
  }
});

test('standard Z Code treats BRIDGE_PEER text as plain output and never adds a turn', async t => {
  const { project, jobs, log } = fixture(t, 'standard');
  const spec = { ...selection, project, task: 'Check field', selection_reason: 'Local fixture', read_scope: ['field.txt'], timeout_seconds: 10 };
  const { preparedRef } = await callTool('prepare_dispatch', spec);
  const { job } = await callTool('dispatch_task', { ...spec, prepared_ref: preparedRef, endpoint });
  jobs.push(job);
  assert.equal((await callTool('task_status', { job, wait_seconds: 8 })).status, 'ready_for_review');
  assert.match((await callTool('task_result', { job })).summary, /^BRIDGE_PEER /);
  assert.equal(log('standard').length, 1);
  assert.doesNotMatch(log('standard')[0].content, /BRIDGE_PEER/);
});

for (const scenario of ['manual','decline-followup']) test('standard Z Code preserves the pending task submission on '+scenario, async t=>{
  const {project,jobs,log}=fixture(t,scenario);
  const spec={...selection, project,task:'Check',task_contract:contract,selection_reason:'fixture',read_scope:['field.txt'],timeout_seconds:20};
  const {preparedRef}=await callTool('prepare_dispatch',spec);
  const {job}=await callTool('dispatch_task',{...spec,prepared_ref:preparedRef,endpoint});
  jobs.push(job);
  for (let i=0;i<150 && !fs.existsSync(path.join(project,'../standard.jsonl'));i++) {
    await new Promise(resolve=>setTimeout(resolve,40));
  }
  const panel=createPanel(project,{archiveRoot:project+'/archive',native:{list:async()=>({sessions:[]})},botFile:null});
  t.after(()=>panel.close());
  const source=(await panel.call('sources')).sources.find(s=>s.platform==='Bridge');
  await panel.call('authorize',{id:source.id,enabled:true});
  const {bots:[bot],conversations:[room]}=await panel.call('inbox');
  assert.equal(bot.canSend,true);
  assert.equal(bot.group,'');
  assert.equal((await panel.call('snapshot')).tasks[0].sendable,false);
  const send=(text,c)=>panel.call('sendChat',{id:room.id,to:bot.id,text,version:room.version,confirmed:true,requestId:c.repeat(32)});
  await send('First?','1');
  await send('Second?','2');
  await assert.rejects(send('Over budget?','3'));
  fs.writeFileSync(path.join(project,'../continue'),'');
  const status=await callTool('task_status',{job,wait_seconds:12});
  assert.equal(status.status,'ready_for_review');
  assert.equal(status.quality.acceptanceStatus,'pending');
  const calls=log('standard');
  const final=(await panel.call('inbox')).conversations[0];
  assert.equal(final.messages.find(m=>m.to==='主 Agent').text,'Original response');
  assert.equal((await callTool('task_result',{job})).summary.trim(),'Original response');
  if (scenario==='decline-followup') {
    assert.equal(calls.length,2);
    assert.deepEqual(final.messages.filter(m=>m.role==='user').map(m=>m.status),['uncertain','expired']);
    return;
  }
  assert.equal(calls.length,3);
  assert.match(calls[1].content,/First\?/);
  assert.match(calls[2].content,/Second\?/);
  assert.equal(new Set(calls.map(c=>c.sessionId)).size,1);
  assert.doesNotMatch(JSON.stringify(calls),/Over budget|BRIDGE_PEER/);
  assert.equal(final.messages.filter(m=>m.status==='delivered').length,2);
  assert.deepEqual(final.messages.filter(m=>m.to==='我').map(m=>m.text),['Answer to: First?', 'Answer to: Second?']);
});
