// Log-safe projection of Bridge progress objects for the task panel.
//
// An entry is exactly {at, phase, active, completed, failed, blocked}: an ISO
// timestamp, a whitelisted phase, non-negative counts and a boolean. The input
// is untrusted, so anything that cannot be reduced to those six values is
// dropped (null) rather than repaired, and no other field ever reaches the
// output.

const PHASES = new Set([
  'starting',
  'waiting_for_model',
  'reasoning',
  'responding',
  'preparing_tool',
  'tools',
  'blocked',
  'collecting',
  'completed',
  'failed',
]);

// RFC 3339 timestamp with uppercase designators: 2026-12-19T13:04:30.714Z, +08:00.
const ISO_TIME =
  /^(\d{4})-(0[1-9]|1[0-2])-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const MAX_EVENTS = 80;

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const isPhase = (value) => typeof value === 'string' && PHASES.has(value);
const isCount = (value) => Number.isSafeInteger(value) && value >= 0;
// Optional fields may be absent, but a value that is present has to be well-typed.
const isOptionalBoolean = (value) => value === undefined || typeof value === 'boolean';

function isIsoTime(value) {
  const match = typeof value === 'string' ? ISO_TIME.exec(value) : null;
  if (!match) return false;
  const [year, month, day] = match.slice(1, 4).map(Number);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  return day >= 1 && day <= (month === 2 && leap ? 29 : MONTH_DAYS[month - 1]);
}

// The only place an entry is built, so every value passes the same checks on the way out.
function toEntry(at, phase, active, completed, failed, blocked) {
  if (typeof blocked !== 'boolean' || ![active, completed, failed].every(isCount)) return null;
  if (!isIsoTime(at) || !isPhase(phase)) return null;
  return { at, phase, active, completed, failed, blocked };
}

export function projectEvent(progress) {
  try {
    if (!isObject(progress)) return null;
    const { tools, hostInteractionRequired, pendingInteractions } = progress;
    const phase = progress.phase;
    // Only an absent count reads as zero; a present one has to be a valid count.
    const pending = pendingInteractions === undefined ? 0 : pendingInteractions;
    const count = (name) => (tools === undefined || tools[name] === undefined ? 0 : tools[name]);
    if (tools !== undefined && !isObject(tools)) return null;
    if (!isCount(pending) || !isOptionalBoolean(hostInteractionRequired)) return null;
    return toEntry(
      progress.lastActivityAt,
      phase,
      count('active'),
      count('completed'),
      count('failed'),
      hostInteractionRequired === true || pending > 0 || phase === 'blocked',
    );
  } catch {
    // An object that throws when read is not projectable either.
    return null;
  }
}

// Stored entries are untrusted too, so each one goes through the same gate.
function sanitizeEntry(stored) {
  try {
    if (!isObject(stored)) return null;
    return toEntry(stored.at, stored.phase, stored.active, stored.completed, stored.failed, stored.blocked);
  } catch {
    return null;
  }
}

// Same state means the same everything except the timestamp.
const sameState = (a, b) =>
  a.phase === b.phase &&
  a.active === b.active &&
  a.completed === b.completed &&
  a.failed === b.failed &&
  a.blocked === b.blocked;

export function appendEvent(events, progress) {
  const result = [];
  const add = (entry) => {
    const last = result.at(-1);
    // Consecutive entries with the same state collapse into the first one.
    if (entry && (!last || !sameState(entry, last))) result.push(entry);
  };
  // A stored log that is not an array carries nothing worth keeping.
  if (Array.isArray(events)) for (const stored of events) add(sanitizeEntry(stored));
  add(projectEvent(progress));
  return result.slice(-MAX_EVENTS);
}
