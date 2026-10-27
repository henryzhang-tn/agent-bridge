import { createHash } from 'node:crypto';
import { validateValue, checksSchema, reviewChecks } from './quality.mjs';
import { normalizeDesignTask, validateDesignResult, readDesignResult, validationError } from './design-validation.mjs';
export { designTaskSchema, proposalSchema } from './design-validation.mjs';

const text = (maxLength = 6000) => ({ type: 'string', minLength: 1, maxLength });
const operationId = { ...text(80), pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$' };
const fingerprint = { ...text(64), pattern: '^[a-f0-9]{64}$' };
const object = (properties, required = Object.keys(properties)) => ({ type: 'object', additionalProperties: false, properties, required });
const stable = value => JSON.stringify(value, (_, item) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
const hash = value => createHash('sha256').update(value).digest('hex');
const digest = value => hash(stable(value));
export const delegationLevelSchema = { type: 'string', enum: ['low', 'medium', 'high', 'max'] };
export const taskRoleSchema = { type: 'string', enum: ['design', 'implement', 'research', 'review'] };
export const feedbackSchema = { type: 'array', maxItems: 50, items: object({
  criterion_id: checksSchema.items.properties.criterion_id, problem: text(), required_change: text(), verification: text(),
}) };
const designSchemas = {
  submit_goal_design: object({ goal: text(4096), operation_id: operationId, source_job: text(4096) }),
  review_goal_design: object({ goal: text(4096), operation_id: operationId, design_fingerprint: fingerprint,
    checks: checksSchema, feedback: feedbackSchema }, ['goal', 'operation_id', 'design_fingerprint', 'checks']),
};
export const designTools = Object.entries(designSchemas).map(([name, inputSchema]) => ({ name, inputSchema,
  description: name === 'submit_goal_design'
    ? 'Capture a structured design from an ended, accepted goal design worker result. The worker owns the proposal; no implementation authorization is granted.'
    : 'Review exact worker design coverage with source evidence. Every failed or unverified criterion needs structured change instructions. This is not final runtime acceptance.',
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
}));

export function level(g) { return g.delegation_level || 'medium'; }
export function requiresDesign(g) { return ['high', 'max'].includes(level(g)); }
export function delegationState(g) {
  const current = level(g);
  return { delegation_level: current, delegation_policy: {
    worker_design_first: requiresDesign(g), host_implementation: current !== 'max',
    host_role: current === 'max' ? 'review_and_orchestration' : current === 'low' ? 'primary_executor' : current === 'medium' ? 'designer_and_reviewer' : 'reviewer_and_helper',
    automatic_takeover: false,
  }, design_phase: g.design_phase || (requiresDesign(g) ? 'required' : 'optional'), design: g.design || null, designs: g.designs || [] };
}
export function assertDelegationActor(g, { kind, role, mode }) {
  if (role === 'design' && (kind !== 'worker' || mode !== 'plan')) throw new Error('Design tasks require a worker in plan mode');
  if (level(g) === 'max' && kind === 'host' && (role !== 'review' || mode !== 'plan')) {
    throw new Error('max delegation permits host review and orchestration only; no host design, research or implementation takeover');
  }
}
export function beginDesign(g) { g.design_phase = 'designing'; }

export function submitDesign(g, args, source) {
  if (g.design_phase !== 'designing') throw new Error('Start a linked design task before submitting a design revision');
  if (source.source_job !== args.source_job) throw new Error('Design source job differs from its linked attempt');
  if ((g.designs || []).some(d => d.source_job === args.source_job)) throw new Error('This design job already supplied a proposal; run a new design attempt for revision');
  const validation = validateDesignResult(g, { source_job: args.source_job });
  if (!validation.valid) throw validationError(validation);
  const proposal = validation.proposal;
  const contentFingerprint = validation.proposal_fingerprint;
  const progressFingerprint = digest({ decisions: proposal.decisions, validation_plan: proposal.validation_plan, tasks: proposal.tasks });
  const designs = g.designs || [];
  if (designs.some(d => d.progress_fingerprint === progressFingerprint)) g.design_no_progress = (g.design_no_progress || 0) + 1;
  const frozen = { ...proposal, ...source, version: designs.length + 1,
    schema_version: validation.schema_version, schema_fingerprint: validation.schema_fingerprint,
    source_result_fingerprint: validation.source_result_fingerprint, proposal_fingerprint: contentFingerprint, progress_fingerprint: progressFingerprint };
  const design = { ...frozen, fingerprint: digest(frozen), status: 'pending_review', submitted_at: Date.now(), reviews: [] };
  g.designs = [...designs, design]; g.design = design; g.design_phase = 'pending_review';
  return design;
}
function assertSource(design, accepted) {
  if (!accepted) throw new Error('Design source worker must remain ended and independently accepted');
  if (hash(readDesignResult(design.source_job)) !== design.source_result_fingerprint) throw new Error('Design worker result changed; its approval is stale');
}
export function validateFeedback(checks, feedback = [], required = false) {
  validateValue(feedback, feedbackSchema, 'feedback');
  const ids = new Set(checks.map(c => c.criterion_id));
  if (feedback.some(f => !ids.has(f.criterion_id))) throw new Error('Feedback references an unknown review criterion');
  if (required && checks.some(c => c.status !== 'passed' && !feedback.some(f => f.criterion_id === c.criterion_id))) {
    throw new Error('Every failed or unverified criterion requires structured feedback: problem, required_change and verification');
  }
  return feedback;
}
export function reviewDesign(g, args, { sourceAccepted, snapshot_fingerprint }) {
  const d = g.design;
  if (!d || d.fingerprint !== args.design_fingerprint || !['pending_review', 'changes_requested', 'approved'].includes(g.design_phase)) throw new Error('Design fingerprint is stale or a new design is in progress');
  assertSource(d, sourceAccepted);
  if (d.snapshot_fingerprint !== snapshot_fingerprint) throw new Error('Source changed since the design proposal; obtain a fresh worker design');
  // Approving coverage of a runtime criterion does not claim runtime success before implementation.
  const checks = reviewChecks({ acceptance_criteria: g.acceptance_criteria.map(c => ({ ...c, verification_kind: 'source' })) }, args.checks);
  const feedback = validateFeedback(checks, args.feedback, true);
  const status = checks.every(c => c.status === 'passed') ? 'approved' : 'changes_requested';
  if (status === 'approved' && d.status === 'changes_requested') throw new Error('A rejected design requires a fresh worker revision before approval');
  const outcome = digest({ proposal: d.progress_fingerprint, checks: checks.map(({ criterion_id, status }) => ({ criterion_id, status })).sort((a, b) => a.criterion_id.localeCompare(b.criterion_id)) });
  if (status !== 'approved' && (g.designs || []).some(design => design.reviews.some(r => r.outcome_fingerprint === outcome))) g.design_no_progress = (g.design_no_progress || 0) + 1;
  const review = { operation_id: args.operation_id, design_fingerprint: d.fingerprint, checks, feedback,
    evaluation: 'design_coverage', status, outcome_fingerprint: outcome, at: Date.now() };
  d.reviews.push(review); d.review = review; d.status = status; g.design_phase = status;
  // JSON persistence duplicates this record in history, so update both references on every review.
  g.designs = g.designs.map(item => item.fingerprint === d.fingerprint ? d : item);
  return d;
}
export function assertApprovedDesign(g, sourceAccepted) {
  const d = g.design;
  if (!d || g.design_phase !== 'approved' || d.status !== 'approved') throw new Error('Worker design approval is required before implementation or other planned work');
  assertSource(d, sourceAccepted); return d;
}
export function designIsCurrent(g, sourceAccepted) {
  try { assertApprovedDesign(g, sourceAccepted); return true; } catch { return false; }
}
export function approvedTask(g, taskId, sourceAccepted) {
  const d = assertApprovedDesign(g, sourceAccepted); const t = d.tasks.find(t => t.id === taskId);
  if (!t) throw new Error('Task is absent from the approved worker design');
  return t;
}
export function assertPlannedTask(g, input, sourceAccepted) {
  const expected = approvedTask(g, input.id, sourceAccepted);
  if (digest(normalizeDesignTask(input, g)) !== digest(expected)) throw new Error('Task must match the exact approved worker design contract');
  return expected;
}
export function designExecutionContext(g, taskId) { return 'Approved design: ' + g.design.fingerprint + '\nDesign task: ' + taskId; }
