import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fixture, write } from './fixtures/panel-example.mjs';
import { queueExcerpt } from '../plugins/agent-bridge/scripts/live-channel.mjs';

test('workspace snapshots pair comparable goals and count each shared message once without exposing text', t => {
  const { project, scan, add } = fixture(t);
  add('standard');
  const { jobs } = add('hybrid');
  for (let i = 0; i < 2; i++) queueExcerpt(jobs[0], 'PRIVATE note', 'd'.repeat(64));
  const { tasks, usage } = scan();
  assert.equal(tasks.length, 4);
  assert.equal(usage.total.jobs, 4);
  assert.equal(usage.total.totalTokens, 440);
  assert.equal(usage.total.cacheReadTokens, 40);
  assert.equal(usage.hostTokens, null);
  assert.equal(usage.comparisons.length, 1);
  const [pair] = usage.comparisons;
  assert.equal(pair.status, 'paired');
  assert.equal(pair.elapsedPct, -40);
  assert.equal(pair.workerTokensPct, 20);
  assert.equal(pair.standard.messages, 0);
  assert.equal(pair.hybrid.messages, 3);
  assert.equal(pair.hybrid.estimatedMessageTokens, 11);
  assert.equal(usage.agents.find(a => a.goalId === 'hybrid' && a.participantId === 'p1').messages, 2);
  assert.deepEqual(scan().usage, usage);
  assert.doesNotMatch(JSON.stringify(usage), /PRIVATE|sessionId|read_scope|jobPath/);
  assert.ok(!JSON.stringify(usage).includes(project));
});

test('a final report replaces the live snapshot instead of charging it twice', t => {
  const { scan, add } = fixture(t);
  add('standard');
  const { jobs: [job] } = add('hybrid');
  write(path.join(job.job, 'usage.json'), { sessionId: job.sessionId, usage: { inputTokens: 10, outputTokens: 5 } });
  write(path.join(job.job, 'state.json'), { ...job, usage: null, status: 'interrupted' });
  const interim = scan().usage;
  assert.equal(interim.total.totalTokens, 335);
  assert.equal(interim.total.partialCoverage.totalTokens, 1);
  assert.equal(interim.total.reported, 3);
  assert.equal(interim.comparisons[0].status, 'partial_usage');
  assert.equal(interim.comparisons[0].workerTokensPct, null);
  write(path.join(job.job, 'state.json'), job);
  const final = scan().usage;
  assert.equal(final.total.totalTokens, 440);
  assert.equal(final.total.reported, 4);
  assert.equal(final.comparisons[0].workerTokensPct, 20);
});

test('a changed starting tree, task, permissions, checks or model prevents pairing', t => {
  const { scan, add, save } = fixture(t);
  add('standard');
  const { g } = add('hybrid');
  for (const [field, change] of Object.entries({
    source: copy => { copy.base.base_fingerprint = 'c'.repeat(64); },
    input: copy => { copy.attempts[0].execution.task = 'Different task'; },
    permissions: copy => { copy.allowed_edits = ['lib']; },
    checks: copy => { copy.acceptance_criteria = [{ id: 'runtime' }]; },
    models: copy => { copy.participants[0].model = 'other'; },
  })) {
    const copy = structuredClone(g);
    change(copy);
    save(copy);
    const { goals, comparisons } = scan().usage;
    assert.notEqual(goals[0].conditions[field], goals[1].conditions[field]);
    assert.deepEqual(comparisons.map(p => p.status).sort(), ['missing_baseline', 'missing_hybrid']);
    assert.ok(comparisons.every(p => p.elapsedPct === null && p.workerTokensPct === null));
  }
});

test('missing baseline, rejected quality and an unavailable workspace never imply token savings', t => {
  const { scan, add, save } = fixture(t);
  const { g, jobs: [job] } = add('hybrid');
  assert.equal(scan().usage.comparisons[0].status, 'missing_baseline');
  add('standard');
  save({ ...g, review: { status: 'changes_requested', at: 160 } });
  const [rejected] = scan().usage.comparisons;
  assert.equal(rejected.status, 'unaccepted');
  assert.equal(rejected.hybrid.quality, 'failed');
  assert.equal(rejected.elapsedPct, null);
  save(g);
  write(path.join(job.job, 'state.json'), { ...job, project: '/wrong' });
  const missing = scan().usage;
  assert.equal(missing.total.expectedJobs, 4);
  assert.equal(missing.total.jobs, 3);
  assert.equal(missing.comparisons[0].status, 'partial_usage');
  assert.equal(missing.comparisons[0].workerTokensPct, null);
});

test('standalone and serial workspace scans do not charge the same saved job twice', t => {
  const { project, save, scan } = fixture(t);
  assert.equal(scan().usage.total.totalTokens, null);
  const job = path.join(project, '.agent-bridge/tasks/saved');
  write(path.join(job, 'state.json'), { schema: 1, project, job, id: 'saved', worker: 'codex', requestId: 'req',
    usage: { totalTokens: 88 }, status: 'ready_for_review' });
  const goal = path.join(project, '.agent-bridge/goals/serial');
  save({ schema: 1, project, goal, goal_id: 'serial', limits: { max_steps: 3, max_reworks: 1, max_no_progress: 1 },
    steps: [{ job, participant_id: 'one', operation_id: 'run', request_id: 'req' }],
    messages: [{ to: 'one', body: 'PRIVATE host note' }] });
  const { usage } = scan();
  assert.equal(usage.total.jobs, 1);
  assert.equal(usage.total.totalTokens, 88);
  assert.equal(usage.total.messages, 1);
  assert.equal(usage.comparisons[0].status, 'unmatched');
});
