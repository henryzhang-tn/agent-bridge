// Pure projection of already-authorized job and goal records. Never pass through
// prompts, provider metadata, session IDs, paths or message text to the panel.
import { WORKERS } from './workers.mjs';

const tokenFields = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens', 'totalTokens'];
const fields = [...tokenFields, 'messages', 'characters', 'estimatedMessageTokens'];
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value) ? value : null;
const modeOf = value => ['standard', 'hybrid'].includes(value) ? value : 'unknown';
const sum = (...values) => values.every(n => count(n) !== null) ? count(values.reduce((a, b) => a + b, 0)) : null;

function counters(worker, usage, sessionId) {
  // Z Code also returns an all-zero record when no usage store is available.
  if (!WORKERS.includes(worker) || !usage || usage.estimated === true || ['estimate', 'estimated'].includes(usage.source)) return {};
  if (worker === 'zcode' && (usage.modelRequestCount === 0 || (usage.sessionId && usage.sessionId !== sessionId))) return {};
  const result = Object.fromEntries(tokenFields.map(k => [k, count(usage[k])]));
  result.cacheWriteTokens ??= count(usage.cacheCreationTokens);
  if (worker === 'deepseek' && usage.stepCoverage) {
    const { steps, reportedSteps } = usage.stepCoverage;
    result.partialFields = tokenFields.filter(k => reportedSteps?.[k] !== steps);
  }
  // Retain runtime-native inputs. Claude's input excludes its two cache
  // counters. Codex already includes cached inputs and reasoning outputs.
  // Ignore last-call and per-model breakdowns: both overlap the job counts.
  if (usage.totalTokens === undefined || usage.totalTokens === null) {
    if (worker === 'claude') {
      result.totalTokens = sum(result.inputTokens, result.outputTokens, result.cacheReadTokens, result.cacheWriteTokens);
    } else if (worker === 'codex' || worker === 'zcode') {
      result.totalTokens = sum(result.inputTokens, result.outputTokens);
    }
  }
  return result;
}

function tokensFor(job, sessions) {
  const { state, usage = state.usage, sessionId = state.sessionId } = job;
  const { worker, project, resume } = state;
  const current = counters(worker, usage, sessionId);
  if (job.partialUsage === true) current.partialFields = tokenFields;
  // DeepSeek step_end and Claude result are scoped to this invocation, even
  // when they use an existing session. Codex and Z Code instead report
  // cumulative thread/session snapshots at the end of the job.
  if (worker !== 'codex' && worker !== 'zcode') return current;
  const resumed = resume?.mode === 'native';
  if (!sessionId) return resumed ? {} : current;
  if (resumed && resume.sessionId !== sessionId) return {};
  const key = JSON.stringify([project, worker, sessionId]);
  const prev = sessions.get(key);
  sessions.set(key, current);
  if (!resumed) return current;
  if (!prev) return {};
  // A stale or reset counter cannot be charged as a new job. Keep the
  // previous high-water mark so a subsequent replay cannot double count.
  if (tokenFields.some(k => current[k] != null && prev[k] != null && current[k] < prev[k])) {
    sessions.set(key, prev);
    return {};
  }
  const delta = Object.fromEntries(tokenFields.map(k => [k,
    current[k] == null || prev[k] == null ? null : current[k] - prev[k]]));
  // A live snapshot is a lower bound. If the prior run ended without a
  // final report, its remaining tokens could appear in the resumed delta.
  delta.partialFields = current.partialFields ?? prev.partialFields;
  return delta;
}

function traffic(job) {
  const texts = Array.isArray(job.messageTexts) && job.messageTexts.every(t => typeof t === 'string') ? job.messageTexts : null;
  const messages = count(job.messages) ?? texts?.length ?? null;
  const complete = texts && texts.length === messages;
  return {
    messages,
    characters: count(job.characters) ?? (complete ? texts.reduce((n, text) => n + [...text].length, 0) : null),
    estimatedMessageTokens: complete ? texts.reduce((n, text) => n + Math.ceil(Buffer.byteLength(text) / 4), 0) : null,
  };
}

function summary(labels = {}) {
  const coverage = Object.fromEntries(fields.map(k => [k, 0]));
  return { ...labels, jobs: 0, reported: 0, coverage, partialCoverage: { ...coverage },
    ...Object.fromEntries(fields.map(k => [k, null])) };
}

function add(group, values) {
  group.jobs++;
  for (const k of fields) {
    if (count(values[k]) === null) continue;
    group[k] = group.coverage[k] + group.partialCoverage[k] === 0 ? values[k] : sum(group[k], values[k]);
    const coverage = values.partialFields?.includes(k) ? group.partialCoverage : group.coverage;
    coverage[k]++;
  }
  group.reported = group.coverage.totalTokens;
}

function group(map, labels) {
  const key = JSON.stringify(labels);
  if (!map.has(key)) map.set(key, summary(labels));
  return map.get(key);
}

function goalDetails(g) {
  const quality = ['accepted', 'failed', 'pending'].includes(g.quality) ? g.quality : 'pending';
  const startedAt = count(g.startedAt);
  const acceptedAt = quality === 'accepted' ? count(g.acceptedAt) : null;
  const elapsedMs = startedAt !== null && acceptedAt !== null && acceptedAt >= startedAt ? acceptedAt - startedAt : null;
  const conditions = {};
  for (const k of ['source', 'input', 'permissions', 'checks', 'models']) {
    const hash = g.conditions?.[k];
    if (typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash)) conditions[k] = hash;
  }
  return { mode: modeOf(g.mode), quality, startedAt, acceptedAt, elapsedMs, conditions,
    retries: count(g.retries), reworks: count(g.reworks), expectedJobs: count(g.expectedJobs) };
}

const complete = g => g.jobs > 0 && g.jobs === g.reported && g.totalTokens !== null &&
  (g.expectedJobs === null || g.jobs === g.expectedJobs);
const percent = (delta, baseline) => delta === null || !baseline ? null : Math.round(delta * 10000 / baseline) / 100;
function compare(standard, hybrid, matched) {
  const status = !matched ? 'unmatched' : !standard ? 'missing_baseline' : !hybrid ? 'missing_hybrid'
    : standard.elapsedMs === null || hybrid.elapsedMs === null ? 'unaccepted'
      : complete(standard) && complete(hybrid) ? 'paired' : 'partial_usage';
  const elapsedMsDelta = ['paired', 'partial_usage'].includes(status) ? hybrid.elapsedMs - standard.elapsedMs : null;
  const workerTokensDelta = status === 'paired' ? hybrid.totalTokens - standard.totalTokens : null;
  return { standard, hybrid, status, elapsedMsDelta, elapsedPct: percent(elapsedMsDelta, standard?.elapsedMs),
    workerTokensDelta, workerTokensPct: percent(workerTokensDelta, standard?.totalTokens), allTokensDelta: null };
}

function compareGoals(goals, metadata) {
  const pairs = new Map(), comparisons = [];
  for (const g of goals) {
    const label = metadata.get(g.goalId)?.comparisonKey;
    if (typeof label !== 'string' || !label.trim() || g.mode === 'unknown') {
      comparisons.push(compare(g.mode === 'hybrid' ? null : g, g.mode === 'hybrid' ? g : null, false));
      continue;
    }
    const key = JSON.stringify([label, g.conditions]);
    if (!pairs.has(key)) pairs.set(key, { standard: [], hybrid: [] });
    pairs.get(key)[g.mode].push(g);
  }
  // Pair completed runs in time order, without reusing a baseline or
  // letting a failed attempt hide a later accepted run of the same task.
  const order = (a, b) => Number(a.elapsedMs === null) - Number(b.elapsedMs === null)
    || a.startedAt - b.startedAt || a.goalId.localeCompare(b.goalId);
  for (const { standard, hybrid } of pairs.values()) {
    standard.sort(order); hybrid.sort(order);
    for (let i = 0; i < Math.max(standard.length, hybrid.length); i++) {
      comparisons.push(compare(standard[i] ?? null, hybrid[i] ?? null, true));
    }
  }
  return comparisons;
}

export function analyzeUsage(jobs, goals = []) {
  const total = summary(), byGoal = new Map(), byTask = new Map(), byAgent = new Map(), byWorker = new Map(), byMode = new Map();
  const metadata = new Map();
  for (const g of goals) {
    const goalId = id(g.goalId);
    if (!goalId) continue;
    metadata.set(goalId, g);
    Object.assign(group(byGoal, { goalId }), goalDetails(g));
  }
  // Re-reading a job through both a goal and its workspace or replaying
  // request_id is idempotent. Real retries have new jobs and can cost tokens.
  const unique = new Map();
  for (const job of jobs) {
    const { state } = job;
    if (!state?.id || state.worker === 'host') continue;
    const key = JSON.stringify([state.project, state.id]);
    const old = unique.get(key);
    if (!old || state.updatedAt > old.state.updatedAt ||
        (state.updatedAt === old.state.updatedAt && !old.goalId && job.goalId)) unique.set(key, job);
  }
  const sessions = new Map();
  for (const job of [...unique.values()].sort((a, b) => a.state.createdAt - b.state.createdAt)) {
    const { state } = job, goalId = id(job.goalId), taskId = id(job.taskId) ?? id(state.id);
    const worker = WORKERS.includes(state.worker) ? state.worker : 'unknown';
    const participantId = id(job.participantId);
    const mode = modeOf(metadata.get(goalId)?.mode ?? job.mode);
    const values = { ...tokensFor(job, sessions), ...traffic(job) };
    add(total, values);
    if (goalId) {
      const row = group(byGoal, { goalId });
      if (!row.mode) Object.assign(row, goalDetails({ mode }));
      add(row, values);
    }
    add(group(byTask, { goalId, taskId }), values);
    add(group(byAgent, { goalId, participantId, worker }), values);
    add(group(byWorker, { worker }), values);
    add(group(byMode, { mode }), values);
  }
  const rows = [...byGoal.values()];
  total.expectedJobs = total.jobs;
  for (const g of rows) {
    const missing = Math.max(0, (g.expectedJobs ?? g.jobs) - g.jobs);
    total.expectedJobs += missing;
    const mode = group(byMode, { mode: g.mode });
    mode.expectedJobs = (mode.expectedJobs ?? mode.jobs) + missing;
  }
  return { total, goals: rows, tasks: [...byTask.values()], agents: [...byAgent.values()],
    workers: [...byWorker.values()], modes: [...byMode.values()], comparisons: compareGoals(rows, metadata),
    estimateMethod: 'utf8-bytes/4-ceil-per-message', hostTokens: null, allTokens: null };
}
