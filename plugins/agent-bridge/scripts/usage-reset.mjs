import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { hostName } from './destination.mjs';
import { recoveryPlan } from './worker-recovery.mjs';

function append(file, record) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify(record, null, 2), { mode: 0o600, flag: 'wx' });
  try { fs.linkSync(temporary, file); return { saved: record, reused: false }; }
  catch (e) {
    if (e.code !== 'EEXIST') throw e;
    if (fs.lstatSync(file).isSymbolicLink()) throw new Error('Invalid reset ledger');
    return { saved: JSON.parse(fs.readFileSync(file, 'utf8')), reused: true };
  } finally { fs.unlinkSync(temporary); }
}

export function recordUsageReset(args) {
  const job = fs.realpathSync(args.job);
  if (job !== args.job || fs.lstatSync(path.join(job, 'state.json')).isSymbolicLink()) throw new Error('Invalid reset job');
  const state = JSON.parse(fs.readFileSync(path.join(job, 'state.json'), 'utf8'));
  if (state.job !== job || path.dirname(job) !== path.join(state.project, '.agent-bridge/tasks') || state.host !== hostName()) throw new Error('Reset must belong to this host and job');
  if (['queued', 'running', 'orphaned', 'cancelling'].includes(state.status)) throw new Error('Wait for the worker to end before quota recovery');
  if (!recoveryPlan(state, hostName()).reset.supported) throw new Error('No supported official reset for this job and authentication route');
  if (args.user_confirmed !== true || !args.confirmation?.trim() || !args.evidence?.trim()) throw new Error('Each reset needs explicit user confirmation and official tool evidence');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(args.reset_id)) throw new Error('reset_id must be the official reset idempotency UUID');
  const success = ['reset', 'alreadyRedeemed'].includes(args.outcome);
  if (!['reset', 'alreadyRedeemed', 'noCredit', 'nothingToReset', 'failed'].includes(args.outcome)) throw new Error('Invalid official reset outcome');
  if (args.remaining_percent !== undefined && (!Number.isFinite(args.remaining_percent) || args.remaining_percent < 0 || args.remaining_percent > 100)) throw new Error('Invalid verified remaining percent');
  const body = { schema: 1, job, reset_id: args.reset_id.toLowerCase(), destination: state.destination,
    user_confirmed: true, confirmation: args.confirmation, outcome: args.outcome,
    remaining_percent: args.remaining_percent ?? null, evidence: args.evidence,
    evidence_source: 'host_reported_official_tool', quota_verified: (success || args.outcome === 'nothingToReset') && args.remaining_percent > 0 };
  const fingerprint = createHash('sha256').update(JSON.stringify(body)).digest('hex');
  const dir = path.join(job, 'usage-resets');
  fs.mkdirSync(dir, { mode: 0o700, recursive: true });
  if (fs.lstatSync(dir).isSymbolicLink()) throw new Error('Invalid reset ledger');
  const file = path.join(dir, args.reset_id.toLowerCase() + '.json');
  const record = { ...body, fingerprint, recorded_at: new Date().toISOString() };
  let { saved, reused } = append(file, record);
  let supplemental = false;
  if (saved.fingerprint !== fingerprint) {
    if (saved.job !== job || saved.confirmation !== args.confirmation || JSON.stringify(saved.destination) !== JSON.stringify(state.destination)) {
      throw new Error('reset_id already recorded for a different confirmation or destination');
    }
    const priorSuccess = ['reset', 'alreadyRedeemed'].includes(saved.outcome);
    if (saved.outcome !== args.outcome && !(priorSuccess && success) && saved.outcome !== 'failed') {
      throw new Error('reset_id already recorded with an incompatible official outcome');
    }
    // A reset and its subsequent quota read are separate operations. Preserve
    // the original result and append verification without redeeming a second time.
    const updates = path.join(dir, body.reset_id);
    fs.mkdirSync(updates, { mode: 0o700, recursive: true });
    if (fs.lstatSync(updates).isSymbolicLink()) throw new Error('Invalid reset verification ledger');
    ({ saved, reused } = append(path.join(updates, fingerprint + '.json'), { ...record, original_record: file }));
    supplemental = true;
  }
  return { ...saved, reused, supplemental, resetExecutedByBridge: false,
    nextAction: saved.quota_verified ? 'Continue the original task with fresh destination preflight and its checkpoint; retain all goal history and budgets.'
      : 'Do not resume yet. Verify fresh quota or report reset unavailability; this record does not restore quota.' };
}
