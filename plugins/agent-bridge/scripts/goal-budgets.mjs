// Shared accounting for serial and parallel goals. Categories are derived from
// persisted execution evidence, never accepted as a caller's exemption claim.
export const retryKindSchema = { type: 'string', enum: ['startup_retry', 'format_repair', 'quota_recovery', 'design_rework', 'implementation_rework'] };
export const recoveryLimitProperties = Object.fromEntries(['max_design_reworks', 'max_implementation_reworks', 'max_startup_retries', 'max_format_repairs', 'max_quota_recoveries'].map(key => [key, { type: 'integer', minimum: 0, maximum: 1000 }]));
const counters = ['design_reworks', 'implementation_reworks', 'startup_retries', 'format_repairs', 'quota_recoveries'];
const counterFor = { design_rework: 'design_reworks', implementation_rework: 'implementation_reworks', startup_retry: 'startup_retries', format_repair: 'format_repairs', quota_recovery: 'quota_recoveries' };
export function effectiveLimits(g) {
  return { ...g.limits, max_design_reworks: g.limits.max_design_reworks ?? g.limits.max_reworks,
    max_implementation_reworks: g.limits.max_implementation_reworks ?? g.limits.max_reworks,
    max_startup_retries: g.limits.max_startup_retries ?? 2, max_format_repairs: g.limits.max_format_repairs ?? 2,
    max_quota_recoveries: g.limits.max_quota_recoveries ?? 2 };
}
export function goalBudget(g, records, noProgress) {
  const limit = effectiveLimits(g);
  const used = { steps: records.length, reworks: 0, ...Object.fromEntries(counters.map(key => [key, 0])), no_progress: noProgress,
    seconds: Math.floor((Date.now() - g.created_at) / 1000) };
  for (const item of records) {
    let kind = item.retry_kind || (item.rework ? item.role === 'design' ? 'design_rework' : 'implementation_rework' : null);
    // A confirmed pre-launch rejection has produced no quality outcome. Keep
    // recovery retries consumed so repeated preflight failures remain bounded.
    if ((item.status === 'dispatch_rejected' || item.failure_category) && ['design_rework', 'implementation_rework'].includes(kind)) kind = null;
    if (counterFor[kind]) used[counterFor[kind]]++;
  }
  used.reworks = used.design_reworks + used.implementation_reworks;
  const exhausted = [];
  if (used.steps >= limit.max_steps) exhausted.push('max_steps');
  if (used.no_progress >= limit.max_no_progress) exhausted.push('max_no_progress');
  if (limit.timeout_seconds && used.seconds >= limit.timeout_seconds) exhausted.push('timeout_seconds');
  const remaining = { steps: Math.max(0, limit.max_steps - used.steps), no_progress: Math.max(0, limit.max_no_progress - used.no_progress),
    seconds: limit.timeout_seconds ? Math.max(0, limit.timeout_seconds - used.seconds) : null };
  const blocked_actions = [];
  if (exhausted.length) blocked_actions.push({ action: 'new_execution', reasons: [...exhausted] });
  for (const counter of counters) {
    remaining[counter] = Math.max(0, limit['max_' + counter] - used[counter]);
    if (!remaining[counter]) blocked_actions.push({ action: Object.keys(counterFor).find(k => counterFor[k] === counter), reasons: ['max_' + counter] });
  }
  remaining.reworks = remaining.implementation_reworks;
  return { used, limits: limit, remaining, exhausted, blocked_actions };
}
export function chooseRetryKind({ previous, role, rework, requested, formatValid = false }) {
  const inferred = previous?.status === 'dispatch_rejected' || ['startup', 'authentication', 'rate_limited', 'timeout'].includes(previous?.failure_category) ? 'startup_retry'
    : previous?.failure_category === 'quota_exhausted' ? 'quota_recovery'
      : requested === 'format_repair' && role === 'design' && formatValid ? 'format_repair'
        : rework ? role === 'design' ? 'design_rework' : 'implementation_rework' : null;
  if (requested && requested !== inferred) throw new Error('retry_kind does not match persisted failure evidence; quality work cannot be classified as recovery');
  return inferred;
}
export function assertRetryBudget(budget, kind) {
  if (!kind) return;
  const counter = counterFor[kind];
  if (budget.remaining[counter] <= 0) throw new Error('Goal max_' + counter + ' budget exhausted' + (counter.endsWith('reworks') ? ' (rework budget; max_reworks compatibility default)' : ''));
}
export function applyFailureEvidence(record, state) {
  // Only structured evidence emitted by the bridge classifier qualifies.
  const failure = state?.failure;
  if (['failed', 'cancelled', 'timed_out', 'timeout', 'interrupted', 'needs_attention'].includes(state?.status) && ['quota_exhausted', 'startup', 'authentication', 'rate_limited', 'timeout'].includes(failure?.kind)) record.failure_category = failure.kind;
}
export function amendmentLimits(g, increments = {}) {
  const next = { ...g.limits }, current = effectiveLimits(g);
  for (const [key, increase] of Object.entries(increments)) {
    if (!Number.isInteger(increase) || increase <= 0) throw new Error('Budget amendments require positive increments');
    const base = current[key];
    if (base === undefined) throw new Error('Cannot increment an unlimited or unknown budget: ' + key);
    const maximum = key === 'timeout_seconds' ? 2592000 : key.startsWith('max_parallel_') ? 32 : 1000;
    if (base + increase > maximum) throw new Error('Budget amendment exceeds the supported maximum: ' + key);
    next[key] = base + increase;
  }
  return next;
}
