import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DESIGN_SCHEMA_VERSION, DESIGN_SCHEMA_FINGERPRINT, designResultContract, designTaskInstructions,
  validateDesignResult, validateDesignText, validateDesignProposal } from '../plugins/agent-bridge/scripts/design-validation.mjs';
import { beginDesign, submitDesign } from '../plugins/agent-bridge/scripts/delegation-policy.mjs';

const goal = () => ({ read_scope: ['src', 'tests'], allowed_edits: ['src', 'tests'], tasks: [] });
const task = (id = 'build') => ({ id, kind: 'implement', mode: 'edit', read_scope: ['src'], depends_on: [],
  task_contract: { complexity: 'standard', context: 'Implement the requested bounded behavior', allowed_edits: ['src'], preserve: [],
    integration: 'Host integrates after review', acceptance_criteria: [{ id: 'works', description: 'Requested behavior works',
      verification: 'Exercise normal and failure scenarios', verification_kind: 'runtime' }] } });
const proposal = () => ({ summary: 'Bounded change', decisions: ['Use existing storage'], validation_plan: ['Exercise actual application behavior'], tasks: [task()] });
const fence = value => '```agent-bridge-design\n' + JSON.stringify(value) + '\n```\n';
function fileFixture(t, result) {
  const job = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'design-validation-')));
  t.after(() => fs.rmSync(job, { recursive: true, force: true }));
  fs.writeFileSync(path.join(job, 'result.md'), result);
  return job;
}

test('published versioned schema, goal-aware example, and embedded instructions agree with submission', t => {
  const g = goal();
  g.tasks = [{ id: 'inspect', status: 'integrated', kind: 'research', read_scope: ['src'] }];
  const contract = designResultContract(g);
  assert.equal(contract.schema_version, DESIGN_SCHEMA_VERSION);
  assert.equal(contract.schema_fingerprint, DESIGN_SCHEMA_FINGERPRINT);
  assert.notEqual(contract.example.tasks[0].id, 'inspect');
  const output = fence(contract.example);
  const validation = validateDesignText(g, output);
  assert.equal(validation.valid, true);
  assert.equal(validateDesignText({}, fence(designResultContract().example)).valid, true);
  const instructions = designTaskInstructions(g);
  assert.match(instructions, /do not add a top-level id or schema_version/);
  assert.ok(instructions.includes(JSON.stringify(contract.schema)));
  assert.ok(instructions.includes(JSON.stringify(contract.example, null, 2)));
  const job = fileFixture(t, output);
  beginDesign(g);
  const design = submitDesign(g, { source_job: job }, { source_job: job });
  assert.equal(design.schema_version, contract.schema_version);
  assert.equal(design.schema_fingerprint, contract.schema_fingerprint);
  assert.equal(design.proposal_fingerprint, validation.proposal_fingerprint);
});

test('returns all independently checkable schema fields in one response without repairing the worker output', () => {
  const g = goal(), p = proposal();
  p.id = 'extra'; p.decisions = { storage: 'Keep existing storage' };
  p.tasks[0].extra = true; delete p.tasks[0].task_contract.integration;
  p.tasks[0].task_contract.acceptance_criteria[0].verification_kind = 'assumed';
  const output = fence(p), before = JSON.stringify(g);
  const validation = validateDesignText(g, output);
  assert.equal(validation.valid, false);
  assert.equal(validation.failure_kind, 'format');
  assert.deepEqual(validation.errors.map(e => e.path).sort(), [
    '$.decisions', '$.id', '$.tasks[0].extra', '$.tasks[0].task_contract.acceptance_criteria[0].verification_kind',
    '$.tasks[0].task_contract.integration',
  ].sort());
  assert.equal(validation.proposal, null);
  assert.equal(validation.proposal_fingerprint, null);
  assert.equal(validation.source_result_fingerprint, createHash('sha256').update(output).digest('hex'));
  assert.equal(JSON.stringify(g), before);
  assert.equal(fence(p), output);
});

test('reports missing, ambiguous, incomplete, truncated, and invalid result envelopes distinctly', () => {
  for (const [result, expected] of [
    ['Prose with no structured output', 'missing_fence'],
    [fence(proposal()) + fence(proposal()), 'multiple_fences'],
    [fence(proposal()) + '```agent-bridge-design\n{', 'multiple_fences'],
    ['```agent-bridge-design\n{"summary":"unfinished"', 'incomplete_fence'],
    ['```agent-bridge-design\n{"summary":"unfinished"\n```\n', 'truncated_json'],
    ['```agent-bridge-design\n{"summary":true,}\n```\n', 'invalid_json'],
  ]) {
    const validation = validateDesignText(goal(), result);
    assert.equal(validation.valid, false);
    assert.equal(validation.failure_kind, 'format');
    assert.equal(validation.errors[0].code, expected);
  }
  assert.equal(validateDesignText(goal(), 'Worker notes\r\n' + fence(proposal()).replaceAll('\n', '\r\n')).valid, true);
});

test('schema errors do not hide independently checkable scope and graph violations', () => {
  const p = proposal();
  p.id = 'extra';
  p.tasks[0].read_scope = ['../secret', 'src/.agent-bridge/../config', 'elsewhere'];
  p.tasks[0].task_contract.allowed_edits = ['tests'];
  p.tasks[0].depends_on = ['missing', 'missing'];
  p.tasks[0].review_of = 'build';
  const validation = validateDesignText(goal(), fence(p));
  assert.equal(validation.failure_kind, 'semantic');
  for (const expected of ['unknown_field', 'scope_path', 'read_scope', 'edit_read_scope', 'duplicate_dependency', 'dependency', 'review_role']) {
    assert.ok(validation.errors.some(e => e.code === expected), expected);
  }
  assert.equal(validation.proposal, null);
});

test('collects duplicate criteria, role, scope, and plan edit errors across different tasks', () => {
  const p = proposal(), second = task('inspect');
  p.tasks[0].mode = 'plan';
  p.tasks[0].task_contract.acceptance_criteria.push({ ...p.tasks[0].task_contract.acceptance_criteria[0] });
  second.kind = 'research'; second.task_contract.allowed_edits = ['outside'];
  p.tasks.push(second);
  const validation = validateDesignProposal(goal(), p);
  assert.equal(validation.failure_kind, 'semantic');
  for (const expected of ['implementation_mode', 'duplicate_criterion', 'plan_edits', 'readonly_mode', 'edit_goal_scope']) {
    assert.ok(validation.errors.some(e => e.code === expected), expected);
  }
});

test('rejects dependency cycles, duplicate and historical task IDs, and mismatched review scope', () => {
  const p = proposal(), second = task('test'), review = task('review');
  p.tasks[0].depends_on = ['test']; second.depends_on = ['build'];
  review.kind = 'review'; review.mode = 'plan'; review.review_of = 'build'; review.read_scope = ['tests']; review.task_contract.allowed_edits = [];
  p.tasks.push(second, review, task('build'));
  const g = goal(); g.tasks = [{ ...task('test'), status: 'integrated' }];
  const validation = validateDesignProposal(g, p);
  for (const expected of ['dependency_cycle', 'duplicate_task', 'historical_task', 'review_scope']) {
    assert.ok(validation.errors.some(e => e.code === expected), expected);
  }
  const retained = proposal(); retained.tasks[0].depends_on = ['test'];
  assert.equal(validateDesignProposal(g, retained).valid, true);
});

test('read-only result validation preserves bytes and goal state, and submission uses its diagnostics', t => {
  const g = goal(), p = proposal(); p.decisions = { invalid: 'shape' }; p.id = 'extra';
  const output = fence(p), job = fileFixture(t, output), before = JSON.stringify(g);
  const resultPath = path.join(job, 'result.md'), previousStat = fs.statSync(resultPath);
  const checked = validateDesignResult(g, { source_job: job });
  assert.equal(checked.errors.length, 2);
  assert.equal(JSON.stringify(g), before);
  assert.equal(fs.readFileSync(resultPath, 'utf8'), output);
  assert.equal(fs.statSync(resultPath).mtimeMs, previousStat.mtimeMs);
  beginDesign(g);
  assert.throws(() => submitDesign(g, { source_job: job }, { source_job: job }), error => {
    assert.equal(error.code, 'DESIGN_RESULT_INVALID');
    assert.deepEqual(error.validation, checked);
    return true;
  });
  assert.equal(g.design, undefined);
  assert.equal(g.design_phase, 'designing');
});

test('result access rejects symlinks, missing files and oversize source without mutating anything', t => {
  const job = fileFixture(t, fence(proposal()));
  assert.equal(validateDesignResult(goal(), { source_job: 'relative' }).failure_kind, 'source');
  const target = path.join(job, 'saved.md');
  fs.renameSync(path.join(job, 'result.md'), target);
  assert.equal(validateDesignResult(goal(), { source_job: job }).failure_kind, 'source');
  fs.symlinkSync(target, path.join(job, 'result.md'));
  assert.equal(validateDesignResult(goal(), { source_job: job }).failure_kind, 'source');
  fs.unlinkSync(path.join(job, 'result.md'));
  fs.writeFileSync(path.join(job, 'result.md'), 'x'.repeat(128 * 1024 + 1));
  assert.equal(validateDesignResult(goal(), { source_job: job }).failure_kind, 'source');
  assert.equal(validateDesignText(goal(), 'x'.repeat(128 * 1024 + 1)).errors[0].code, 'result_size');
});
