import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { goalBudget } from './goal-budgets.mjs';
import { analyzeUsage } from './token-analysis.mjs';
import { appendEvent } from './panel-log/index.mjs';
import { excerpts } from './live-channel.mjs';
import { WORKERS } from './workers.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value, (_, v) =>
  v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v)).digest('hex');
const validId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);
const label = value => validId(value) ? value : '';
const safeModel = value => typeof value === 'string' && /^[A-Za-z0-9_./:-]{1,120}$/.test(value) ? value : '';
const modeOf = g => g?.collaboration?.mode === 'hybrid' ? 'hybrid' : 'standard';
function endpointLabel(state) {
  try {
    const url = new URL(state.destination.endpoint);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash ? url.origin + url.pathname : '';
  } catch { return ''; }
}
function isDir(dir) {
  try { return fs.realpathSync(dir) === dir && fs.lstatSync(dir).isDirectory(); } catch { return false; }
}
function dirs(root) {
  return isDir(root) ? fs.readdirSync(root, { withFileTypes: true })
    .filter(e => e.isDirectory() && validId(e.name)).map(e => path.join(root, e.name)) : [];
}
function json(file, limit = 2 * 1024 * 1024) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit || fs.realpathSync(file) !== file) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { return null; }
}
function active(s) {
  if (s.status !== 'running' || !Number.isInteger(s.childPid) || s.childPid <= 1 ||
      fs.existsSync(path.join(s.job, 'cancel.request'))) return false;
  try { process.kill(s.childPid, 0); return true; } catch { return false; }
}

function goalSummary(g, steps) {
  // Compare immutable planned inputs, not operation IDs, private prompts, execution
  // order, durations, review evidence or retry counts. These are outcomes.
  const planned = [...(g.tasks || [])].sort((a,b) => a.id.localeCompare(b.id));
  const first = planned.map(t => steps.find(s => s.task_id === t.id && s.status !== 'dispatch_rejected'));
  const source = g.base?.base_fingerprint || g.initial_snapshot;
  const conditions = {
    source: source && hash(source),
    input: hash([g.objective, g.context, planned.map(t => [t.id, t.kind, t.depends_on, t.contract?.context,
      t.contract?.preserve, t.contract?.integration]), first.map(s => s?.execution?.task)]),
    permissions: hash([g.host, g.delegation_level, g.read_scope, g.allowed_edits, g.limits,
      planned.map(t => [t.mode, t.read_scope, t.contract?.allowed_edits])]),
    checks: hash([g.acceptance_criteria, planned.map(t => t.contract?.acceptance_criteria)]),
    models: hash([g.participants, first.map(s => s?.participant_id)]),
  };
  const comparable = g.schema === 2 && !!source && planned.length > 0 && first.every(s => s?.kind === 'host' || s?.execution?.task);
  const accepted = g.review?.status === 'accepted' && (g.schema === 1 ? g.status === 'completed' : g.control === 'active');
  return { goalId: g.goal_id, mode: modeOf(g), conditions, comparisonKey: comparable ? hash(conditions) : null,
    startedAt: g.created_at, acceptedAt: accepted ? g.review.at : null,
    quality: accepted ? 'accepted' : ['stale','changes_requested'].includes(g.review?.status) || g.control === 'cancelled' ? 'failed' : 'pending',
    retries: steps.filter(s => s.retry_kind && !s.rework).length, reworks: goalBudget(g, steps, 0).used.reworks,
    expectedJobs: steps.filter(s => s.job && s.kind !== 'host' && s.status !== 'dispatch_rejected').length };
}

function workspace(g, a) {
  if (g.schema === 1) return g.project;
  if (!/^attempt-[a-f0-9]{24}$/.test(a.id)) return null;
  const root = path.join(g.goal, 'workspaces', a.id);
  if (!isDir(root) || a.workspace?.path !== root) return null;
  const record = json(path.join(g.goal, 'workspace-records', a.id, 'workspace.json'), 24 * 1024 * 1024);
  if (record?.status !== 'ready' || record.workspace_id !== a.id || record.goal !== g.goal || record.path !== root ||
      record.project !== g.project || record.base_revision !== g.base?.base_revision ||
      record.repository_id !== g.base?.repository_id) return null;
  return root;
}

// Never follow a path supplied by the UI or a goal file to discover workspaces.
// Only scan direct tasks and the deterministic registered attempts of this root.
export function projectSnapshot(project) {
  if (!path.isAbsolute(project) || !isDir(project)) throw new Error('Invalid project');
  const records = new Map(), jobs = [], goals = [], seen = new Set();
  const add = (root, job, g, a, messages = []) => {
    if (job && (seen.has(job) || path.dirname(job) !== path.join(root, '.agent-bridge', 'tasks') ||
        !validId(path.basename(job)) || !isDir(job))) return;
    const host = a?.kind === 'host';
    const state = host ? null : json(path.join(job, 'state.json'));
    if (!host && (state?.schema !== 1 || state.project !== root || state.job !== job || state.id !== path.basename(job) ||
        !WORKERS.includes(state.worker) || (a && a.request_id !== state.requestId))) return;
    if (job) seen.add(job);
    const goalId = label(g?.goal_id);
    const taskId = label(a?.task_id || a?.design_task_id || a?.host_task_id || a?.operation_id || state?.id);
    const participant = label(a?.participant_id || state?.worker || 'host');
    const id = hash([root, job, a?.id, taskId, state?.createdAt, state?.destination, state?.worker, participant,
      state?.readScope, state?.model, state?.requestId]);
    const progress = job && json(path.join(job, 'progress.json'));
    const events = progress?.jobId === state?.id && progress ? appendEvent(progress.events || [], progress) : [];
    const endpoint = endpointLabel(state);
    const running = !!(state && endpoint && active(state) && (!g || (g.schema === 2 ? g.control === 'active' : g.status === 'running')));
    const sendable = !!(running &&
      (state.transport === 'codex' && state.liveInput === 'turn/steer' || state.transport === 'app-server' && state.peerBinding && state.liveInput === 'between-prompts'));
    const task = { id, goalId, taskId, participant, worker: state?.worker || 'host', model: safeModel(state?.model),
      workspace: root, endpoint, mode: modeOf(g), sendable, events, status: label(a?.status === 'integrated' ? 'integrated' : state?.status || a?.status),
      phase: events.at(-1)?.phase || '' };
    const chatOnly = running && state.worker==='zcode' && state.transport==='app-server' && state.liveInput==='questions-only';
    records.set(id, { task, state, chatOnly, scope: state?.readScope || g?.tasks?.find(t => t.id === a?.task_id)?.read_scope,
      created: state?.createdAt ?? a?.created_at, goal: g, attempt: a });
    if (state) {
      const live = json(path.join(job, 'usage.json'));
      let manual = [];
      try { manual = excerpts(state).map(e => e.body); } catch { /* Malformed metadata is not rendered. */ }
      jobs.push({ state, sessionId: state.sessionId || live?.sessionId, usage: state.usage ?? live?.usage, partialUsage: !state.usage && !!live?.usage,
        goalId, taskId, participantId: participant, mode: task.mode, messageTexts: [...messages, ...manual] });
    }
  };
  for (const dir of dirs(path.join(project, '.agent-bridge', 'goals'))) {
    const g = json(path.join(dir, 'goal.json'), 24 * 1024 * 1024);
    if (!g || g.project !== project || g.goal !== dir || g.goal_id !== path.basename(dir) || ![1,2].includes(g.schema)) continue;
    const steps = g.schema === 2 ? g.attempts : g.steps;
    if (!Array.isArray(steps) || !Array.isArray(g.messages)) continue;
    try {
      goals.push(goalSummary(g, steps));
      const traffic = new Map();
      for (const m of g.messages) {
        if (typeof m?.body !== 'string') continue;
        const owner = steps.find(s => s.job && (s.job === m.source_job || s.id && s.id === m.attempt_id)) ||
          steps.find(s => s.job && s.participant_id === m.to && s.created_at >= m.at) ||
          steps.find(s => s.job && s.participant_id === m.to);
        if (!owner) continue;
        if (!traffic.has(owner)) traffic.set(owner, []);
        traffic.get(owner).push(m.body);
      }
      for (const a of steps) {
        if (a.status === 'dispatch_rejected' || (!a.job && a.kind !== 'host')) continue;
        const root = workspace(g,a);
        if (root) add(root, a.job, g, a, traffic.get(a));
      }
    } catch { /* Skip corrupt goal records. Do not expose their contents. */ }
  }
  for (const job of dirs(path.join(project, '.agent-bridge', 'tasks'))) add(project, job);
  const tasks = [...records.values()].sort((a,b) => b.created - a.created).map(r => r.task);
  return { records, snapshot: { tasks, usage: analyzeUsage(jobs, goals) },
    usageFor(allowed) {
      const selected = [...records.values()].filter(r => allowed.has(r.task.id));
      const selectedJobs = new Set(selected.map(r => r.state?.job));
      const selectedGoals = new Set(selected.map(r => r.task.goalId));
      return analyzeUsage(jobs.filter(j => selectedJobs.has(j.state.job)), goals.filter(g => selectedGoals.has(g.goalId)));
    } };
}
