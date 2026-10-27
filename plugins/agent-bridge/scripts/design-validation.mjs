import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { contractSchema, taskContract } from './quality.mjs';

export const DESIGN_SCHEMA_VERSION = '1.0.0';
const MAX_RESULT_BYTES = 128 * 1024;
const text = (maxLength = 6000) => ({ type: 'string', minLength: 1, maxLength });
const id = { ...text(80), pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$' };
const object = (properties, required = Object.keys(properties)) => ({ type: 'object', additionalProperties: false, properties, required });
const strings = (maxItems = 50) => ({ type: 'array', maxItems, items: text(4096) });
const stable = value => JSON.stringify(value, (_, item) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
const hash = value => createHash('sha256').update(value).digest('hex');
const digest = value => hash(stable(value));

export const designTaskSchema = object({ id, kind: { type: 'string', enum: ['implement', 'research', 'review'] },
  depends_on: { type: 'array', maxItems: 100, items: id }, read_scope: strings(),
  mode: { type: 'string', enum: ['plan', 'edit'] }, task_contract: contractSchema, review_of: id,
}, ['id', 'kind', 'depends_on', 'read_scope', 'mode', 'task_contract']);
export const proposalSchema = object({ summary: text(), decisions: { ...strings(), minItems: 1 },
  validation_plan: { ...strings(), minItems: 1 }, tasks: { type: 'array', minItems: 1, maxItems: 100, items: designTaskSchema },
});
export const DESIGN_SCHEMA_FINGERPRINT = digest(proposalSchema);
const issue = (path, code, message) => ({ path, code, message });

// Keep the schema itself shared with submission and the worker instructions. Collect every
// independently checkable error so repairing one field does not need a new worker round.
export function collectDesignSchemaErrors(value, schema = proposalSchema, location = '$') {
  const errors = [];
  if (schema.type === 'object') {
    if (!value || Array.isArray(value) || typeof value !== 'object') return [issue(location, 'type', 'Expected an object')];
    for (const key of schema.required || []) if (!Object.hasOwn(value, key)) errors.push(issue(location + '.' + key, 'required', 'Missing required field'));
    for (const [key, item] of Object.entries(value)) {
      if (!Object.hasOwn(schema.properties, key)) errors.push(issue(location + '.' + key, 'unknown_field', 'Unknown field; use only the published schema fields'));
      else errors.push(...collectDesignSchemaErrors(item, schema.properties[key], location + '.' + key));
    }
  } else if (schema.type === 'array') {
    if (!Array.isArray(value)) return [issue(location, 'type', 'Expected an array')];
    if (value.length < (schema.minItems || 0) || value.length > (schema.maxItems ?? Infinity)) errors.push(issue(location, 'length', 'Array length is outside the schema bounds'));
    value.forEach((item, i) => errors.push(...collectDesignSchemaErrors(item, schema.items, location + '[' + i + ']')));
  } else if (schema.type === 'string') {
    if (typeof value !== 'string') return [issue(location, 'type', 'Expected a string')];
    if (!value.trim() || value.length < (schema.minLength || 0) || value.length > (schema.maxLength ?? Infinity)) errors.push(issue(location, 'length', 'String must be nonempty and within the schema bounds'));
  } else if (schema.type === 'integer') {
    if (!Number.isInteger(value)) return [issue(location, 'type', 'Expected an integer')];
    if (value < (schema.minimum ?? -Infinity) || value > (schema.maximum ?? Infinity)) errors.push(issue(location, 'range', 'Integer is outside the schema bounds'));
  }
  if (schema.enum && !schema.enum.includes(value)) errors.push(issue(location, 'enum', 'Expected one of: ' + schema.enum.join(', ')));
  if (schema.pattern && !new RegExp(schema.pattern).test(value)) errors.push(issue(location, 'pattern', 'Value does not match pattern: ' + schema.pattern));
  return errors;
}

function relative(value) {
  if (path.isAbsolute(value) || value.includes('\\') || value.includes('\0')) throw new Error('Design scopes must use relative project paths');
  // Check before normalization too: src/.git/../file must not hide reserved metadata.
  if (value.split('/').some(part => part === '.git' || part === '.agent-bridge')) throw new Error('Design scope includes reserved metadata');
  const normalized = path.posix.normalize(value);
  if (normalized === '..' || normalized.startsWith('../')) throw new Error('Design scope escapes the project');
  return normalized;
}
const within = (value, scopes) => scopes.some(scope => scope === '.' || value === scope || value.startsWith(scope + '/'));
function semanticTask(input, g, location) {
  const errors = [];
  const paths = (values, name) => values.flatMap((value, index) => {
    try { return [relative(value)]; }
    catch (error) { errors.push(issue(location + '.' + name + '[' + index + ']', 'scope_path', error.message)); return []; }
  });
  const read_scope = [...new Set(paths(input.read_scope, 'read_scope'))].sort();
  for (const value of read_scope) if (!within(value, g.read_scope || [])) errors.push(issue(location + '.read_scope', 'read_scope', 'Design task read scope exceeds the goal: ' + value));
  const allowed_edits = paths(input.task_contract.allowed_edits, 'task_contract.allowed_edits');
  for (const value of allowed_edits) {
    if (!within(value, read_scope)) errors.push(issue(location + '.task_contract.allowed_edits', 'edit_read_scope', 'allowed_edits must stay within read_scope: ' + value));
    if (!within(value, g.allowed_edits || [])) errors.push(issue(location + '.task_contract.allowed_edits', 'edit_goal_scope', 'Design task edit scope exceeds the goal: ' + value));
  }
  if (input.mode === 'plan' && input.task_contract.allowed_edits.length) errors.push(issue(location + '.task_contract.allowed_edits', 'plan_edits', 'plan task_contract.allowed_edits must be empty'));
  const ids = input.task_contract.acceptance_criteria.map(c => c.id);
  if (new Set(ids).size !== ids.length) errors.push(issue(location + '.task_contract.acceptance_criteria', 'duplicate_criterion', 'Duplicate acceptance criterion id'));
  if (new Set(input.depends_on).size !== input.depends_on.length) errors.push(issue(location + '.depends_on', 'duplicate_dependency', 'Duplicate design dependency'));
  if (input.kind === 'implement' && input.mode !== 'edit') errors.push(issue(location + '.mode', 'implementation_mode', 'Implementation design tasks must use edit mode'));
  if (input.kind !== 'implement' && input.mode !== 'plan') errors.push(issue(location + '.mode', 'readonly_mode', 'Research and review design tasks must use plan mode'));
  if (input.review_of && input.kind !== 'review') errors.push(issue(location + '.review_of', 'review_role', 'Only review tasks may specify review_of'));
  if (errors.length) return { errors, task: null };
  return { errors, task: { ...input, read_scope, task_contract: taskContract(input.task_contract, { mode: input.mode, readScope: read_scope }) } };
}

export function normalizeDesignTask(input, g) {
  const errors = collectDesignSchemaErrors(input, designTaskSchema);
  if (errors.length) throw validationError({ errors, failure_kind: 'format' });
  const checked = semanticTask(input, g, '$');
  if (checked.errors.length) throw validationError({ errors: checked.errors, failure_kind: 'semantic' });
  return checked.task;
}

export function validateDesignProposal(g, value) {
  const schemaErrors = collectDesignSchemaErrors(value);
  const semanticErrors = [], checkedTasks = new Map(), shapeTasks = [];
  for (const [index, task] of (Array.isArray(value?.tasks) ? value.tasks : []).entries()) {
    // A malformed task cannot be safely interpreted; other complete tasks can still be checked.
    if (collectDesignSchemaErrors(task, designTaskSchema).length) continue;
    const location = '$.tasks[' + index + ']';
    const checked = semanticTask(task, g, location);
    semanticErrors.push(...checked.errors);
    shapeTasks.push({ task, index });
    if (checked.task) checkedTasks.set(index, checked.task);
  }
  const byId = new Map(), retained = new Map((g.tasks || []).filter(t => t.status === 'integrated' && t.kind !== 'design').map(t => [t.id, t]));
  for (const entry of shapeTasks) {
    if (byId.has(entry.task.id)) semanticErrors.push(issue('$.tasks[' + entry.index + '].id', 'duplicate_task', 'Duplicate design task ID'));
    else byId.set(entry.task.id, entry);
    if ((g.tasks || []).some(old => old.id === entry.task.id)) semanticErrors.push(issue('$.tasks[' + entry.index + '].id', 'historical_task', 'Design revisions must use new task IDs; prior task history is immutable'));
  }
  for (const { task, index } of shapeTasks) {
    for (const dep of [...task.depends_on, ...(task.review_of ? [task.review_of] : [])]) {
      if (dep === task.id || (!byId.has(dep) && !retained.has(dep))) semanticErrors.push(issue('$.tasks[' + index + '].depends_on', 'dependency', 'Unknown or self design dependency: ' + dep));
    }
    const targetEntry = byId.get(task.review_of);
    const target = targetEntry ? checkedTasks.get(targetEntry.index) : retained.get(task.review_of);
    const current = checkedTasks.get(index);
    if (task.review_of && current && target && digest(current.read_scope) !== digest(target.read_scope)) semanticErrors.push(issue('$.tasks[' + index + '].read_scope', 'review_scope', 'Design review must read the target task scope'));
  }
  const visiting = new Set(), visited = new Set();
  function visit(entry) {
    if (visited.has(entry.task.id)) return;
    if (visiting.has(entry.task.id)) {
      semanticErrors.push(issue('$.tasks[' + entry.index + '].depends_on', 'dependency_cycle', 'Design task dependency cycle'));
      return;
    }
    visiting.add(entry.task.id);
    for (const dep of [...entry.task.depends_on, ...(entry.task.review_of ? [entry.task.review_of] : [])]) if (byId.has(dep) && dep !== entry.task.id) visit(byId.get(dep));
    visiting.delete(entry.task.id); visited.add(entry.task.id);
  }
  shapeTasks.forEach(visit);
  const errors = [...schemaErrors, ...semanticErrors];
  return { valid: errors.length === 0, errors,
    failure_kind: semanticErrors.length ? 'semantic' : schemaErrors.length ? 'format' : null,
    proposal: errors.length ? null : { ...value, tasks: value.tasks.map((_, index) => checkedTasks.get(index)) } };
}

export function readDesignResult(sourceJob) {
  if (typeof sourceJob !== 'string' || !path.isAbsolute(sourceJob)) throw new Error('Design source job must be absolute');
  // Goal membership and completed-worker provenance remain the controller's responsibility.
  if (fs.realpathSync(sourceJob) !== path.normalize(sourceJob)) throw new Error('Design source job symlinks are forbidden');
  const file = path.join(sourceJob, 'result.md'), stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_RESULT_BYTES) throw new Error('Design result must be a regular file of at most 128 KiB');
  return fs.readFileSync(file, 'utf8');
}

function baseValidation(result) {
  return { schema_version: DESIGN_SCHEMA_VERSION, schema_fingerprint: DESIGN_SCHEMA_FINGERPRINT,
    source_result_fingerprint: typeof result === 'string' ? hash(result) : null, proposal_fingerprint: null, proposal: null };
}
function incompleteJson(value) {
  let quoted = false, escaped = false, depth = 0;
  for (const char of value) {
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === '{' || char === '[') depth++;
    else if (char === '}' || char === ']') depth--;
  }
  return quoted || depth > 0;
}
export function validateDesignText(g, result) {
  const base = baseValidation(result);
  const fail = (code, message) => ({ ...base, valid: false, failure_kind: 'format', errors: [issue('$', code, message)] });
  if (typeof result !== 'string') return fail('result_type', 'Worker result must be text');
  if (Buffer.byteLength(result) > MAX_RESULT_BYTES) return fail('result_size', 'Worker result exceeds 128 KiB; produce a shorter complete design');
  const openings = [...result.matchAll(/^```agent-bridge-design[ \t]*\r?$/gm)];
  const matches = [...result.matchAll(/^```agent-bridge-design[ \t]*\r?\n([\s\S]*?)^```[ \t]*\r?$/gm)];
  if (openings.length !== 1 || matches.length !== 1) return fail(openings.length > 1 ? 'multiple_fences' : openings.length ? 'incomplete_fence' : 'missing_fence',
    'Worker result must contain exactly one complete agent-bridge-design JSON fence; an unclosed fence may indicate truncated output');
  let raw;
  try { raw = JSON.parse(matches[0][1]); }
  catch { return fail(incompleteJson(matches[0][1]) ? 'truncated_json' : 'invalid_json', 'Worker design fence must contain valid, complete JSON'); }
  const validation = validateDesignProposal(g, raw);
  return { ...base, ...validation, proposal_fingerprint: validation.valid ? digest(validation.proposal) : null };
}
export function validateDesignResult(g, { source_job }) {
  try { return validateDesignText(g, readDesignResult(source_job)); }
  catch (error) { return { ...baseValidation(null), valid: false, failure_kind: 'source', errors: [issue('source_job', 'source_result', error.message)] }; }
}
export function validationError(validation) {
  const error = new Error('Invalid worker design: ' + validation.errors.map(e => e.path + ': ' + e.message).join('; '));
  error.code = 'DESIGN_RESULT_INVALID';
  error.validation = validation;
  return error;
}

export function designResultContract(g = {}) {
  const existingIds = new Set((g.tasks || []).map(t => t.id));
  let exampleId = 'inspect';
  for (let index = 2; existingIds.has(exampleId); index++) exampleId = 'inspect-' + index;
  const example = { summary: 'Inspect the requested behavior and identify the bounded change.',
    decisions: ['Use the existing implementation as the source of truth.'],
    validation_plan: ['Check each proposed change against the goal acceptance criteria.'],
    tasks: [{ id: exampleId, kind: 'research', depends_on: [], read_scope: (g.read_scope || []).slice(0, 1), mode: 'plan',
      task_contract: { complexity: 'simple', context: 'Read the permitted source to identify the requested behavior.',
        allowed_edits: [], preserve: [], integration: 'Report evidence to the host for the next step.',
        acceptance_criteria: [{ id: 'evidence', description: 'Identify the source behavior.', verification: 'Cite the inspected source path and behavior.', verification_kind: 'source' }] } }] };
  return { schema_version: DESIGN_SCHEMA_VERSION, schema_fingerprint: DESIGN_SCHEMA_FINGERPRINT,
    fence: 'agent-bridge-design', schema: structuredClone(proposalSchema), example };
}
export function designTaskInstructions(g) {
  const contract = designResultContract(g);
  return [
    'Design output contract v' + contract.schema_version + ' (schema fingerprint ' + contract.schema_fingerprint + ').',
    'Return exactly one complete ```agent-bridge-design JSON fence. The proposal has only summary, decisions, validation_plan, and tasks; do not add a top-level id or schema_version.',
    'decisions and validation_plan are nonempty arrays of strings. Keep your full output below 120 KiB (the saved result reader allows 128 KiB including Bridge metadata); never abbreviate, truncate, or omit required fields.',
    'Use new task IDs, valid acyclic dependencies, and goal-bounded relative paths. Implementation tasks use edit mode; research/review tasks use plan mode with no allowed_edits. A review must read the same scope as its target.',
    'Goal read_scope: ' + JSON.stringify(g.read_scope || []) + '; allowed_edits: ' + JSON.stringify(g.allowed_edits || []) + '.',
    'Reserved historical task IDs: ' + JSON.stringify((g.tasks || []).map(t => t.id)) + '.',
    'Permitted integrated dependency IDs: ' + JSON.stringify((g.tasks || []).filter(t => t.status === 'integrated' && t.kind !== 'design').map(t => t.id)) + '.',
    'Exact JSON schema: ' + JSON.stringify(contract.schema),
    'Minimal valid syntax example (replace with your actual plan, scope, and acceptance criteria):',
    '```agent-bridge-design\n' + JSON.stringify(contract.example, null, 2) + '\n```',
    'The host validates format and scope before content acceptance. These instructions do not authorize implementation.',
  ].join('\n\n');
}
