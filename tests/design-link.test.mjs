import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { hostName } from '../plugins/agent-bridge/scripts/destination.mjs';
import { validateGoalDesign, validateLinkedDesign } from '../plugins/agent-bridge/scripts/design-link.mjs';

// Exercise the actual CLI acceptance path with ended, local fixtures. No runtime,
// login, model call or external endpoint is needed to verify the review gate.
const bridge = fileURLToPath(new URL('../plugins/agent-bridge/scripts/bridge.mjs', import.meta.url));
const hash = value => createHash('sha256').update(value).digest('hex');
const criteria = [{ id: 'coverage', description: 'The proposal covers the requested behavior.', verification: 'Inspect the complete proposal.', verification_kind: 'source' }];
const contract = { complexity: 'standard', context: 'Local design linkage fixture.', allowed_edits: [], preserve: [], integration: 'Host reviews the complete design.', acceptance_criteria: criteria };
const proposal = { summary: 'Inspect the requested behavior.', decisions: ['Read permitted source.'], validation_plan: ['Verify every requirement.'], tasks: [
  { id: 'inspect', kind: 'research', mode: 'plan', depends_on: [], read_scope: ['src'], task_contract: contract },
] };
const resultText = () => '```agent-bridge-design\n' + JSON.stringify(proposal) + '\n```\n';
function fixture(t, schema = 1) {
  const project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-design-link-')));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  fs.mkdirSync(path.join(project, 'src'));
  const goal = path.join(project, '.agent-bridge/goals/design');
  const job = path.join(project, '.agent-bridge/tasks/design-worker');
  fs.mkdirSync(goal, { recursive: true }); fs.mkdirSync(job, { recursive: true });
  const state = { schema: 1, id: 'design-worker', project, job, host: hostName(), worker: 'claude', provider: 'fixture', model: 'fixture', effort: 'high',
    mode: 'plan', status: 'ready_for_review', createdAt: Date.now(), updatedAt: Date.now(), finishedAt: Date.now(), taskContract: contract };
  const g = { schema, goal, goal_id: 'design', project, host: hostName(), read_scope: ['src'], allowed_edits: ['src'], acceptance_criteria: criteria,
    ...(schema === 1 ? { steps: [{ operation_id: 'design', job, role: 'design', participant_id: 'designer', status: 'running' }] }
      : { attempts: [{ id: 'design-attempt', job, kind: 'worker', task_id: 'design-card', participant_id: 'designer', status: 'running' }],
        tasks: [{ id: 'design-card', kind: 'design', mode: 'plan' }] }) };
  const save = () => { fs.writeFileSync(path.join(goal, 'goal.json'), JSON.stringify(g)); fs.writeFileSync(path.join(job, 'state.json'), JSON.stringify(state)); };
  const link = (value = { goal, role: 'design' }) => fs.writeFileSync(path.join(job, 'goal-link.json'), JSON.stringify(value));
  const output = text => fs.writeFileSync(path.join(job, 'result.md'), text);
  const review = (id = 'review', status = 'passed') => {
    const checks = path.join(project, 'checks.json'); fs.writeFileSync(checks, JSON.stringify([{ criterion_id: 'coverage', status, evidence: 'Host inspected complete fixture output.', verification_kind: 'source' }]));
    try { return JSON.parse(execFileSync(process.execPath, [bridge, 'review', '--job', job, '--review-id', id, '--review-file', checks], { encoding: 'utf8', env: process.env })); }
    catch (error) { return JSON.parse(error.stdout); }
  };
  save(); output(resultText());
  return { project, goal, job, state, g, save, link, output, review };
}

test('standalone jobs without goal linkage retain their existing acceptance behavior', t => {
  const f = fixture(t); f.output('A standalone read-only analysis, without a structured design fence.');
  assert.equal(validateLinkedDesign(f.job), null);
  const reviewed = f.review(); assert.equal(reviewed.review.status, 'accepted');
});

test('linked malformed designs are rejected before review.json is written, while failed checks remain recordable', t => {
  const f = fixture(t); f.link(); f.output('```agent-bridge-design\n{"summary":\n```\n');
  const rejected = f.review(); assert.match(rejected.error, /Design prevalidation failed.*complete JSON/);
  assert.equal(fs.existsSync(path.join(f.job, 'review.json')), false);
  assert.equal(f.review('diagnostic-review', 'failed').review.status, 'changes_requested');
});

test('valid serial and parallel design output can be accepted before the goal controller reconciles its ended state', t => {
  for (const schema of [1, 2]) {
    const f = fixture(t, schema); f.link();
    assert.equal(validateGoalDesign(f.goal, f.job).valid, true);
    assert.equal(f.review().review.status, 'accepted');
  }
});

test('parallel linkage requires the design kind on the matching attempt task_id', t => {
  const f = fixture(t, 2); f.link(); f.g.tasks = [{ id: 'design-card', kind: 'research', mode: 'plan' }, { id: 'unrelated-design', kind: 'design', mode: 'plan' }]; f.save();
  assert.throws(() => validateGoalDesign(f.goal, f.job), /linked design worker/);
  assert.match(f.review().error, /linked design worker/);
  assert.equal(fs.existsSync(path.join(f.job, 'review.json')), false);
});

test('linked valid output cannot be accepted while its actual worker remains active or failed', t => {
  const f = fixture(t); f.link(); f.state.status = 'running'; f.state.runnerPid = process.pid; f.save();
  assert.match(f.review('active-review').error, /ended job/);
  delete f.state.runnerPid; f.state.status = 'failed'; f.save();
  assert.match(f.review('failed-review').error, /Only ready_for_review/);
});

test('an unchanged accepted design remains revalidatable and review-idempotent after its own parallel tasks are planned', t => {
  const f = fixture(t, 2); f.link(); assert.equal(f.review().review.status, 'accepted');
  const design = { ...proposal, source_job: f.job, source_result_fingerprint: hash(resultText()), fingerprint: 'a'.repeat(64), status: 'approved' };
  f.g.design = design; f.g.designs = [design];
  f.g.tasks.push({ ...proposal.tasks[0], status: 'ready', design_fingerprint: design.fingerprint }); f.save();
  assert.equal(validateGoalDesign(f.goal, f.job).valid, true);
  const repeated = f.review(); assert.equal(repeated.reused, true); assert.equal(repeated.review.status, 'accepted');
  f.g.design = { ...design, source_job: path.join(f.project, '.agent-bridge/tasks/later-design'), fingerprint: 'b'.repeat(64) };
  f.g.designs.push(f.g.design); f.g.tasks.at(-1).status = 'superseded'; f.save();
  assert.equal(validateGoalDesign(f.goal, f.job).valid, true);
  assert.equal(f.review().reused, true, 'a historical design review replay remains idempotent after a new revision');
});

test('a new design source cannot reuse task IDs from an older parallel design', t => {
  const f = fixture(t, 2); f.link();
  const olderJob = path.join(f.project, '.agent-bridge/tasks/old-design');
  f.g.design = { ...proposal, source_job: olderJob, source_result_fingerprint: hash(resultText()), fingerprint: 'a'.repeat(64), status: 'approved' };
  f.g.designs = [f.g.design]; f.g.tasks.push({ ...proposal.tasks[0], status: 'superseded', design_fingerprint: f.g.design.fingerprint }); f.save();
  const validation = validateGoalDesign(f.goal, f.job); assert.equal(validation.valid, false); assert.equal(validation.failure_kind, 'semantic');
  assert.ok(validation.errors.some(e => e.code === 'historical_task'));
  assert.match(f.review().error, /history is immutable/);
});

test('an existing malformed linkage fails closed rather than falling back to standalone acceptance', t => {
  const f = fixture(t); f.output('This malformed design must not become standalone.'); f.link({ goal: f.goal, role: 'unrecognized' });
  assert.throws(() => validateLinkedDesign(f.job), /linkage|role/i);
  assert.match(f.review().error, /linkage|role/i);
  assert.equal(fs.existsSync(path.join(f.job, 'review.json')), false);
});

test('a late design linkage invalidates acceptance recorded during the dispatch reply race', t => {
  const f = fixture(t); f.output('No structured design result yet.');
  assert.equal(f.review('accepted-before-link').review.status, 'accepted');
  f.link();
  const state = JSON.parse(execFileSync(process.execPath, [bridge, 'status', '--job', f.job], { encoding: 'utf8', env: process.env }));
  assert.equal(state.review.status, 'stale');
  assert.notEqual(state.quality.acceptanceStatus, 'accepted');
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.job, 'review.json'), 'utf8')).status, 'accepted', 'historical review evidence remains intact');
  assert.match(f.review('accepted-before-link').error, /Design prevalidation failed/);
});

test('a dangling linkage symlink is rejected instead of being interpreted as an absent link', t => {
  const f = fixture(t); f.output('Invalid design output.');
  fs.symlinkSync(path.join(f.project, 'missing-link.json'), path.join(f.job, 'goal-link.json'));
  assert.throws(() => validateLinkedDesign(f.job), /symlink|linkage/i);
  assert.match(f.review().error, /symlink|linkage/i);
});
