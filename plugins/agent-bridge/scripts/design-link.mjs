import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { hostName } from './destination.mjs';
import { validateDesignResult, readDesignResult } from './design-validation.mjs';

export function validateGoalDesign(goal, sourceJob) {
  const dir = path.basename(goal) === 'goal.json' ? path.dirname(goal) : goal;
  if (!path.isAbsolute(dir) || fs.realpathSync(dir) !== dir ||
      path.basename(path.dirname(dir)) !== 'goals' || path.basename(path.dirname(path.dirname(dir))) !== '.agent-bridge') throw new Error('Invalid canonical goal path');
  const file = path.join(dir, 'goal.json');
  if (fs.lstatSync(file).isSymbolicLink()) throw new Error('Goal metadata symlink is forbidden');
  const g = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (![1, 2].includes(g.schema) || g.goal !== dir || g.project !== path.dirname(path.dirname(path.dirname(dir))) || g.host !== hostName()) throw new Error('Goal metadata or host does not match');
  const linked = g.schema === 1
    ? g.steps?.some(s => s.job === sourceJob && s.role === 'design')
    : g.attempts?.some(a => a.job === sourceJob && a.kind === 'worker' && g.tasks?.some(t => t.id === a.task_id && t.kind === 'design'));
  if (!linked) throw new Error('Design source is not a linked design worker attempt of this goal');
  const frozen = g.designs?.find(d => d.source_job === sourceJob);
  // Revalidation of a frozen source is not a new design revision. Its own
  // installed tasks must not become "historical ID" conflicts on an RPC retry.
  if (frozen && createHash('sha256').update(readDesignResult(sourceJob)).digest('hex') === frozen.source_result_fingerprint) {
    return validateDesignResult({ ...g, tasks: (g.tasks || []).filter(t => t.design_fingerprint !== frozen.fingerprint) }, { source_job: sourceJob });
  }
  return validateDesignResult(g, { source_job: sourceJob });
}

export function validateLinkedDesign(job) {
  const file = path.join(job, 'goal-link.json');
  let stat;
  try { stat = fs.lstatSync(file); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  if (stat.isSymbolicLink()) throw new Error('Goal linkage symlink is forbidden');
  const link = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (link.role !== 'design' || typeof link.goal !== 'string') throw new Error('Invalid design goal linkage');
  return validateGoalDesign(link.goal, job);
}
