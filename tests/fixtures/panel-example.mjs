// Synthetic local panel data. The shell is real, but no worker is connected.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { projectSnapshot } from '../../plugins/agent-bridge/scripts/panel-data.mjs';

export function write(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data));
}

export function fixture(t, demo = false) {
  const project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-usage-panel-')));
  t?.after(() => fs.rmSync(project, { recursive: true, force: true }));
  const scan = () => projectSnapshot(project).snapshot;
  const save = g => write(path.join(g.goal, 'goal.json'), g);
  function add(mode) {
    const goalId = demo ? 'sample-' + mode : mode;
    const goal = path.join(project, '.agent-bridge/goals', goalId);
    const g = { schema: 2, goal_id: goalId, goal, project, control: 'active', status: 'completed',
      objective: 'PRIVATE objective', context: 'PRIVATE context', read_scope: ['.'], allowed_edits: [],
      limits: { max_steps: 8, max_reworks: 2, max_no_progress: 3, max_parallel_workers: 2, max_parallel_total: 2 },
      base: { base_revision: 'a'.repeat(40), repository_id: project, base_fingerprint: 'b'.repeat(64) },
      created_at: 100, review: { status: 'accepted', at: mode === 'hybrid' ? 160 : 200 },
      attempts: [], tasks: [], participants: [], messages: [], acceptance_criteria: [{ id: 'verify' }] };
    if (mode === 'hybrid') g.collaboration = { mode, user_confirmed: true, participant_ids: ['p1', 'p2'], max_rounds: 2 };
    const jobs = [];
    for (const i of [1, 2]) {
      const id = 'attempt-' + String(i).repeat(24), root = path.join(goal, 'workspaces', id);
      const task_id = 'task-' + i, participant_id = 'p' + i, job = path.join(root, '.agent-bridge/tasks/job-' + i);
      const state = { schema: 1, id: path.basename(job), project: root, job, worker: 'codex', model: 'offline',
        status: 'ready_for_review', requestId: 'request-' + i, createdAt: 110 + i, sessionId: 's-' + i,
        usage: { inputTokens: mode === 'hybrid' ? 100 : 80, outputTokens: 20, cacheReadTokens: 10 } };
      write(path.join(job, 'state.json'), state);
      write(path.join(goal, 'workspace-records', id, 'workspace.json'), { status: 'ready', workspace_id: id, goal,
        path: root, project, base_revision: g.base.base_revision, repository_id: project });
      g.tasks.push({ id: task_id, mode: 'plan', kind: 'analysis', read_scope: ['.'] });
      g.participants.push({ id: participant_id, kind: 'worker', worker: 'codex', model: 'offline' });
      g.attempts.push({ id, participant_id, kind: 'worker', status: 'integrated', task_id, created_at: 110 + i,
        job, workspace: { path: root }, request_id: state.requestId, execution: { task: 'PRIVATE input' } });
      if (mode === 'hybrid') g.messages.push({ message_id: 'peer-' + i, channel: 'peer', from: participant_id,
        to: i === 1 ? 'p2' : 'p1', attempt_id: id, body: 'PRIVATE message', delivery: 'delivered' });
      jobs.push(state);
    }
    if (demo) {
      g.created_at = Date.now() - (mode === 'hybrid' ? 240000 : 480000);
      g.review.at = g.created_at + (mode === 'hybrid' ? 120000 : 200000);
      for (const [index, state] of jobs.entries()) {
        state.createdAt = g.created_at + index * 1000;
        state.model = 'offline-example';
        state.usage = { inputTokens: mode === 'hybrid' ? 1000 : 800, outputTokens: 200, cacheReadTokens: 100 };
        write(path.join(state.job, 'state.json'), state);
        const events = ['starting','waiting_for_model','tools','responding','completed'].map((phase, n) => ({
          at: new Date(state.createdAt + 2000 * n).toISOString(), phase,
          active: n === 2 ? 1 : 0, completed: n > 2 ? 1 : 0, failed: 0, blocked: false,
        }));
        write(path.join(state.job, 'progress.json'), { jobId: state.id, phase: 'completed', lastActivityAt: events.at(-1).at,
          events, tools: { completed: 1 } });
        fs.writeFileSync(path.join(state.project, 'README.txt'), 'Synthetic Agent Bridge sample. Local shell only. No model is connected.\n');
      }
    }
    save(g);
    return { g, jobs };
  }
  return { project, scan, save, add };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const demo = fixture(null, true);
  demo.add('standard');
  demo.add('hybrid');
  console.log(demo.project);
}
