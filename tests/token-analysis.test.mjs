import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { analyzeUsage } from '../plugins/agent-bridge/scripts/token-analysis.mjs';

function job(n, worker, usage, overrides = {}) {
  const { state, ...rest } = overrides;
  return { goalId: 'goal', mode: 'standard', taskId: 'build', participantId: 'one',
    sessionId: 'session-' + n, usage, messages: 0, characters: 0, messageTexts: [],
    state: { worker, id: 'job-' + n, project: '/private/project', createdAt: 100 * n, updatedAt: 100 * n + 5, ...state },
    ...rest };
}

function goal(goalId, mode, changes = {}) {
  return { goalId, mode, comparisonKey: 'pair-1', startedAt: 10, acceptedAt: 110,
    expectedJobs: 1, quality: 'accepted', retries: 0, reworks: 0, ...changes };
}

test('per-runtime counters retain their own units and exclude overlapping breakdowns and private fields', () => {
  const result = analyzeUsage([
    job(1, 'codex', { inputTokens: 90, outputTokens: 20, cacheReadTokens: 80, reasoningTokens: 10,
      totalTokens: 110, lastInputTokens: 90, lastOutputTokens: 20, auth: 'PRIVATE' }),
    job(2, 'claude', { inputTokens: 5, outputTokens: 15, cacheReadTokens: 15, cacheCreationTokens: 30,
      modelUsage: { PRIVATE: { inputTokens: 5, outputTokens: 15 } } }, { participantId: 'two' }),
    job(3, 'zcode', { inputTokens: 100, outputTokens: 20, totalTokens: 125, cacheReadTokens: 50,
      cacheCreationTokens: 10, reasoningTokens: 18, inputBaselineBySource: { PRIVATE: 500 } }, { taskId: 'analyze' }),
    job(4, 'deepseek', { inputTokens: 90, outputTokens: 20, totalTokens: 110, cacheWriteTokens: 5 }),
    job(5, 'antigravity', { inputTokens: 3, outputTokens: 2, totalTokens: 15, reasoningTokens: 10 }),
    job(6, 'hermes', { inputTokens: 90, outputTokens: 20, totalTokens: 110, cacheReadTokens: null }),
  ]);
  const { total, goals, tasks, agents, workers, modes } = result;
  assert.equal(total.totalTokens, 535);
  assert.equal(total.inputTokens, 378);
  assert.equal(total.outputTokens, 97);
  assert.equal(total.cacheReadTokens, 145);
  assert.equal(total.coverage.cacheReadTokens, 3);
  assert.equal(total.cacheWriteTokens, 45);
  assert.equal(total.reasoningTokens, 38);
  assert.equal(total.reported, 6);
  assert.equal(goals[0].totalTokens, total.totalTokens);
  assert.equal(tasks.find(x => x.taskId === 'build').totalTokens, 410);
  assert.equal(agents.find(x => x.participantId === 'two').totalTokens, 65);
  assert.equal(workers.find(x => x.worker === 'zcode').totalTokens, 125);
  assert.equal(modes[0].totalTokens, total.totalTokens);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|session-|private|auth|modelUsage/);
});

test('missing counters and unsupported session stores stay unknown, including partial cache reports', () => {
  const { total, workers, hostTokens, allTokens } = analyzeUsage([
    job(1, 'codex', null),
    job(2, 'claude', { inputTokens: 20, outputTokens: 5, cacheReadTokens: 7 }),
    job(3, 'zcode', { modelRequestCount: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 }),
    job(4, 'hermes', { inputTokens: '55', outputTokens: -1, totalTokens: 1.3, cacheReadTokens: NaN }),
    job(5, 'zcode', { modelRequestCount: 2, sessionId: 'wrong', totalTokens: 98 }),
    job(6, 'antigravity', { totalTokens: 0 }),
    job(7, 'host', { totalTokens: 5000 }),
  ]);
  assert.equal(hostTokens, null);
  assert.equal(allTokens, null);
  assert.equal(total.jobs, 6);
  assert.equal(total.reported, 1);
  assert.equal(total.totalTokens, 0);
  assert.equal(total.inputTokens, 20);
  assert.equal(total.cacheReadTokens, 7);
  assert.equal(total.cacheWriteTokens, null);
  assert.equal(total.coverage.outputTokens, 1);
  assert.equal(workers.find(x => x.worker === 'zcode').totalTokens, null);
  assert.equal(analyzeUsage([]).total.totalTokens, null);
});

test('deduplicate replayed records, count actual retries and difference only cumulative native sessions', () => {
  for (const worker of ['codex', 'zcode', 'deepseek', 'claude']) {
    const first = job(1, worker, { inputTokens: 80, outputTokens: 20, totalTokens: 100, cacheReadTokens: 5 });
    const retry = job(2, worker, { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
      { state: { status: 'failed' }, participantId: 'two' });
    const resumed = job(3, worker, { inputTokens: 100, outputTokens: 25, totalTokens: 125, cacheReadTokens: 9 },
      { taskId: 'fix', sessionId: first.sessionId, state: { resume: { mode: 'native', sessionId: first.sessionId } } });
    const stale = { ...first, usage: null, state: { ...first.state, updatedAt: 1 } };
    const { total, tasks, agents } = analyzeUsage([resumed, retry, stale, first, retry, first]);
    const cumulative = ['codex', 'zcode'].includes(worker);
    assert.equal(total.jobs, 3);
    assert.equal(total.reported, 3);
    assert.equal(total.totalTokens, cumulative ? 155 : 255);
    assert.equal(agents.find(a => a.participantId === 'two').totalTokens, 30);
    const { inputTokens, outputTokens, cacheReadTokens } = tasks.find(t => t.taskId === 'fix');
    assert.deepEqual([inputTokens, outputTokens, cacheReadTokens], cumulative ? [20, 5, 4] : [100, 25, 9]);
  }
});

test('no charges for orphaned resumptions, reverted counters or session mismatches', () => {
  const resume = { mode: 'native', sessionId: 'session-1' };
  const next = (n, totalTokens) => job(n, 'codex', { totalTokens }, { sessionId: resume.sessionId, state: { resume } });
  assert.equal(analyzeUsage([next(2, 300)]).total.totalTokens, null);
  const first = job(1, 'codex', { totalTokens: 100 });
  const mismatch = job(5, 'codex', { totalTokens: 40 }, { state: { resume } });
  const { total } = analyzeUsage([next(2, 50), next(3, 150), first, mismatch]);
  assert.equal(total.reported, 2);
  assert.equal(total.totalTokens, 150);
  assert.equal(analyzeUsage([first, job(2, 'codex', { totalTokens: 100 },
    { state: { project: '/other' }, sessionId: first.sessionId })]).total.totalTokens, 200);
});

test('message estimates use body bytes only once and never fill in usage', () => {
  const item = job(1, 'codex', null, { messages: 2, characters: undefined, messageTexts: ['abcde', '中国'] });
  const { total, estimateMethod } = analyzeUsage([item, item]);
  assert.equal(estimateMethod, 'utf8-bytes/4-ceil-per-message');
  assert.equal(total.messages, 2);
  assert.equal(total.characters, 7);
  assert.equal(total.estimatedMessageTokens, 4);
  assert.equal(total.totalTokens, null);
  assert.equal(analyzeUsage([{ ...item, messages: 3 }]).total.estimatedMessageTokens, null);
  assert.doesNotMatch(JSON.stringify(analyzeUsage([item])), /abcde|中国/);
  assert.equal(analyzeUsage([job(1, 'zcode', { totalTokens: 200, source: 'estimated' })]).total.totalTokens, null);
});

test('DeepSeek does not advertise partial step subtotals as complete job usage', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-steps-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = path.join(dir, 'config.json'), entry = path.join(dir, 'fixture.mjs');
  const state = { id: 'one', worker: 'deepseek', provider: 'deepseek-official', model: 'model', effort: 'high',
    project: dir, job: dir, mode: 'plan', entry };
  fs.writeFileSync(config, JSON.stringify({ provider: state.provider, baseURL: 'http://127.0.0.1:9000',
    model: state.model, models: [{ id: state.model, reasoningLevels: ['high'] }],
    credentialPath: path.join(dir, 'credentials.yaml'), apiKeyEnv: 'EXAMPLE_API_KEY' }));
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state));
  for (const file of ['task.md', 'prompt.md']) fs.writeFileSync(path.join(dir, file), 'Offline fixture.');
  const events = [
    { type: 'session', sessionId: 's' },
    { type: 'bridge_request', sessionId: 's', provider: state.provider, model: state.model, effort: state.effort },
    { type: 'status', phase: 'step_end', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } },
    { type: 'status', phase: 'step_end', usage: { inputTokens: 7 } },
    { type: 'status', phase: 'turn_end', reason: { kind: 'completed' } }, { type: 'final', text: 'ok' },
  ];
  fs.writeFileSync(entry, 'for await (const _ of process.stdin) {}\nfor (const e of ' + JSON.stringify(events) + ') console.log(JSON.stringify(e))');
  execFileSync(process.execPath, [fileURLToPath(new URL('../plugins/agent-bridge/scripts/deepseek-adapter.mjs', import.meta.url)), dir],
    { env: { ...process.env, DEEPSEEK_WORKER_CONFIG: config, EXAMPLE_API_KEY: 'synthetic' }, timeout: 10000 });
  const { usage } = JSON.parse(fs.readFileSync(path.join(dir, 'adapter-result.json')));
  assert.equal(usage.totalTokens, 12);
  assert.equal(usage.stepCoverage.steps, 2);
  const { total } = analyzeUsage([{ state, usage }]);
  assert.equal(total.inputTokens, 17);
  assert.equal(total.outputTokens, 2);
  assert.equal(total.totalTokens, 12);
  assert.equal(total.coverage.inputTokens, 1);
  assert.equal(total.partialCoverage.outputTokens, 1);
  assert.equal(total.partialCoverage.totalTokens, 1);
  assert.equal(total.reported, 0);
});

test('live and interrupted snapshots remain visible without claiming complete token coverage', () => {
  const initial = job(1, 'codex', { inputTokens: 60, outputTokens: 20, totalTokens: 80 },
    { goalId: 'base', partialUsage: true, messageTexts: ['hi'], messages: 1 });
  const resumed = job(2, 'codex', { inputTokens: 70, outputTokens: 30, totalTokens: 100 },
    { goalId: 'base', sessionId: initial.sessionId, state: { resume: { mode: 'native', sessionId: initial.sessionId } } });
  const completed = job(3, 'codex', { totalTokens: 150 }, { goalId: 'new' });
  const goals = [goal('base', 'standard', { expectedJobs: 2 }), goal('new', 'hybrid')];
  const { total, comparisons } = analyzeUsage([initial, resumed, completed], goals);
  assert.equal(total.totalTokens, 250);
  assert.equal(total.reported, 1);
  assert.equal(total.coverage.totalTokens, 1);
  assert.equal(total.partialCoverage.totalTokens, 2);
  assert.equal(total.partialCoverage.inputTokens, 2);
  assert.equal(total.coverage.messages, 3);
  assert.equal(comparisons[0].status, 'partial_usage');
  assert.equal(comparisons[0].workerTokensDelta, null);
  assert.equal(comparisons[0].workerTokensPct, null);
  const complete = analyzeUsage([{ ...initial, partialUsage: false }, resumed, completed], goals);
  assert.equal(complete.comparisons[0].workerTokensDelta, 50);
});

test('time is creation through final acceptance, comparison is hybrid minus standard, host is never inferred', () => {
  const jobs = [job(1, 'codex', { totalTokens: 80 }, { goalId: 'base' }),
    job(2, 'codex', { totalTokens: 100 }, { goalId: 'new', messages: 1, messageTexts: ['1'] })];
  const goals = [goal('new', 'hybrid', { acceptedAt: 85, retries: 1, reworks: 2 }), goal('base', 'standard')];
  const { comparisons, modes } = analyzeUsage(jobs, goals);
  assert.equal(comparisons.length, 1);
  const pair = comparisons[0];
  assert.equal(pair.status, 'paired');
  assert.equal(pair.elapsedMsDelta, -25);
  assert.equal(pair.elapsedPct, -25);
  assert.equal(pair.workerTokensDelta, 20);
  assert.equal(pair.workerTokensPct, 25);
  assert.equal(pair.allTokensDelta, null);
  assert.equal(pair.hybrid.retries, 1);
  assert.equal(pair.hybrid.reworks, 2);
  assert.equal(modes.find(m => m.mode === 'hybrid').messages, 1);
});

test('missing, stale, rejected or incomparable goals cannot imply savings; no reuse of a baseline', () => {
  const base = goal('base', 'standard');
  const variant = goal('new', 'hybrid');
  const jobs = [job(1, 'codex', { totalTokens: 10 }, { goalId: 'base' }),
    job(2, 'codex', { totalTokens: 9 }, { goalId: 'new' })];
  const compare = changes => analyzeUsage(jobs, [base, { ...variant, ...changes }]).comparisons[0];
  for (const change of [{ acceptedAt: null }, { acceptedAt: 5 }, { quality: 'failed' }, { quality: 'pending' }]) {
    const pair = compare(change);
    assert.equal(pair.status, 'unaccepted');
    assert.equal(pair.elapsedPct, null);
    assert.equal(pair.workerTokensDelta, null);
  }
  const partial = compare({ expectedJobs: 2 });
  assert.equal(partial.status, 'partial_usage');
  assert.equal(partial.workerTokensPct, null);
  assert.equal(partial.elapsedMsDelta, 0);
  const noBaseline = analyzeUsage(jobs, [base, { ...variant, comparisonKey: 'other' }]).comparisons;
  assert.deepEqual(noBaseline.map(p => p.status), ['missing_hybrid', 'missing_baseline']);
  assert.ok(noBaseline.every(p => p.workerTokensDelta === null && p.elapsedMsDelta === null));
  const extra = goal('extra', 'hybrid', { startedAt: 2, quality: 'failed' });
  const pairs = analyzeUsage(jobs, [extra, variant, base]).comparisons;
  assert.deepEqual(pairs.map(p => p.status), ['paired', 'missing_baseline']);
  const missingKey = goal('none', 'standard', { comparisonKey: null, conditions: { input: 'a'.repeat(64), source: '/private', irrelevant: 'sensitive' } });
  const missing = analyzeUsage([], [missingKey]).comparisons[0];
  assert.equal(missing.status, 'unmatched');
  assert.deepEqual(missing.standard.conditions, { input: 'a'.repeat(64) });
});

test('zero baselines and missing worker coverage cannot produce percentages', () => {
  const jobs = [job(1, 'codex', { totalTokens: 0 }, { goalId: 'base' }),
    job(2, 'codex', { totalTokens: 77 }, { goalId: 'new' })];
  const goals = [goal('new', 'hybrid'), goal('base', 'standard', { acceptedAt: 10 })];
  const pair = analyzeUsage(jobs, goals).comparisons[0];
  assert.equal(pair.elapsedPct, null);
  assert.equal(pair.workerTokensPct, null);
  assert.equal(pair.workerTokensDelta, 77);
  assert.equal(analyzeUsage([], goals).comparisons[0].workerTokensDelta, null);
});
