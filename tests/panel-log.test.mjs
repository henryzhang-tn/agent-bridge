import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { appendEvent, projectEvent } from '../plugins/agent-bridge/scripts/panel-log/index.mjs';

// The whitelist as the task card states it, kept apart from the implementation so
// the tests judge the output instead of the module's own tables.
const PHASES = [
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
];
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const ENTRY_KEYS = ['at', 'phase', 'active', 'completed', 'failed', 'blocked'];
const SECRET = /SECRET/i;
const MAX_EVENTS = 80;

const at = (second) => new Date(Date.UTC(2026, 11, 19, 13, 4, 0) + second * 1000).toISOString();

// Modelled on a Bridge progress record: many fields, of which only a few may survive.
const progress = (overrides = {}) => ({
  schema: 1,
  jobId: 'request_SECRET_JOB',
  source: 'zcode-session-events',
  worker: 'zcode',
  sessionId: 'sess_SECRET_SESSION',
  selectedModel: { providerId: 'provider-SECRET', modelId: 'SECRET-MODEL' },
  phase: 'tools',
  lastActivityAt: at(30),
  lastActivity: { type: 'tool.updated', kind: 'started', toolName: 'SECRET_TOOL' },
  reasoningCharacters: 1234,
  responseCharacters: 56,
  hostInteractionRequired: false,
  reportedAt: at(30),
  pendingInteractions: 0,
  tools: {
    total: 6,
    active: 1,
    completed: 5,
    failed: 0,
    byName: { SECRET_TOOL: { total: 1, completed: 1, failed: 0 } },
  },
  current: [{ id: 'call_SECRET', name: 'SECRET_TOOL', status: 'running' }],
  lastCompleted: { id: 'call_SECRET_DONE', name: 'SECRET_TOOL', status: 'completed' },
  ...overrides,
});

// A log entry, i.e. what appendEvent hands back and may later receive again.
const entry = (overrides = {}) => ({
  at: at(0),
  phase: 'reasoning',
  active: 0,
  completed: 0,
  failed: 0,
  blocked: false,
  ...overrides,
});

// Entries that each differ from their neighbours, so none of them collapse.
const distinctStates = (count, from = 0) =>
  Array.from({ length: count }, (_, i) => entry({ at: at(from + i), completed: from + i }));

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    Object.freeze(value);
    Object.values(value).forEach(deepFreeze);
  }
  return value;
}

function assertSafeEntries(entries) {
  for (const event of entries) {
    assert.deepStrictEqual(Object.keys(event), ENTRY_KEYS);
    assert.match(event.at, ISO_TIME);
    assert.ok(PHASES.includes(event.phase), `phase ${String(event.phase)}`);
    for (const key of ['active', 'completed', 'failed']) {
      assert.ok(Number.isSafeInteger(event[key]) && event[key] >= 0, `${key}=${String(event[key])}`);
    }
    assert.equal(typeof event.blocked, 'boolean');
    assert.doesNotMatch(JSON.stringify(event), SECRET);
  }
}

describe('projectEvent', () => {
  it('projects a progress object to exactly the six whitelisted fields', () => {
    const output = projectEvent(progress());
    assert.deepStrictEqual(output, {
      at: at(30),
      phase: 'tools',
      active: 1,
      completed: 5,
      failed: 0,
      blocked: false,
    });
    assert.deepStrictEqual(Object.keys(output), ENTRY_KEYS);
  });

  it('accepts every whitelisted phase', () => {
    for (const phase of PHASES) {
      assert.equal(projectEvent(progress({ phase })).phase, phase);
    }
  });

  it('reads missing counts as zero', () => {
    const zeros = { at: at(30), phase: 'tools', active: 0, completed: 0, failed: 0, blocked: false };
    const { tools, ...withoutTools } = progress();
    assert.deepStrictEqual(projectEvent(withoutTools), zeros);
    assert.deepStrictEqual(projectEvent(progress({ tools: {} })), zeros);
    assert.deepStrictEqual(projectEvent(progress({ tools: { failed: 2 } })), { ...zeros, failed: 2 });
  });

  it('accepts any non-negative safe integer as a count', () => {
    const max = Number.MAX_SAFE_INTEGER;
    assert.deepStrictEqual(projectEvent(progress({ tools: { active: max, completed: max, failed: max } })), {
      at: at(30),
      phase: 'tools',
      active: max,
      completed: max,
      failed: max,
      blocked: false,
    });
  });

  it('keeps an accepted timestamp as given', () => {
    for (const lastActivityAt of [
      '2026-12-19T13:04:30.714Z', // Date#toISOString()
      '2026-12-19T13:04:30Z',
      '2026-12-19T21:04:30.123456+08:00',
      '2024-02-29T00:00:00Z', // leap day in a leap year
      '2000-02-29T00:00:00Z', // and in a century leap year
    ]) {
      assert.equal(projectEvent(progress({ lastActivityAt })).at, lastActivityAt);
    }
  });

  it('derives blocked from the host flag, pending interactions and the blocked phase', () => {
    assert.equal(projectEvent(progress({ hostInteractionRequired: true })).blocked, true);
    assert.equal(projectEvent(progress({ pendingInteractions: 1 })).blocked, true);
    assert.equal(projectEvent(progress({ phase: 'blocked' })).blocked, true);
    assert.equal(projectEvent(progress({ hostInteractionRequired: false, pendingInteractions: 0 })).blocked, false);
    const { hostInteractionRequired, pendingInteractions, ...bare } = progress();
    assert.equal(projectEvent(bare).blocked, false);
  });

  it('drops every other field of the progress object', () => {
    const source = progress({
      prompt: 'SECRET_PROMPT',
      apiKey: 'SECRET_KEY',
      cwd: '/Users/SECRET/',
      history: [{ text: 'SECRET_HISTORY' }],
    });
    const output = projectEvent(source);
    assert.deepStrictEqual(Object.keys(output), ENTRY_KEYS);
    assert.doesNotMatch(JSON.stringify(output), SECRET);
    assert.notStrictEqual(output, source);
    assert.notStrictEqual(output.tools, source.tools);
  });

  it('returns null for anything that is not a progress object', () => {
    for (const input of [undefined, null, true, 42, 'SECRET', [], ['SECRET'], () => 'SECRET', new Date(at(0)), new Map()]) {
      assert.equal(projectEvent(input), null, `input of type ${typeof input}`);
    }
  });

  it('returns null unless lastActivityAt is a real ISO timestamp', () => {
    const badTimes = [
      undefined, // missing
      null,
      1797685470714, // epoch milliseconds
      new Date(at(0)), // Date object
      'SECRET',
      '',
      '2026-12-19', // date only
      '2026-12-19 13:04:30Z', // space instead of T
      '2026-12-19T13:04:30', // no zone
      '2026-12-19T13:04Z', // no seconds
      '2026-12-19t13:04:30z', // lowercase designators
      '2026-13-01T13:04:30Z', // month 13
      '2026-12-32T13:04:30Z',
      '2026-12-00T13:04:30Z', // day zero
      '2026-04-31T13:04:30Z', // April has 30 days
      '2026-02-30T13:04:30Z',
      '2026-02-29T13:04:30Z', // not a leap year
      '1900-02-29T13:04:30Z', // century years are not leap years
      '2026-12-19T24:00:00Z',
      '2026-12-19T13:60:30Z',
      '2026-12-19T13:04:60Z',
      '2026-12-19T13:04:30+24:00', // zone offset out of range
      '2026-12-19T13:04:30+08:00SECRET',
      '2026-12-19T13:04:30Z\n',
      ' 2026-12-19T13:04:30Z',
      '2026-12-19T13:04:30Z; drop table tasks; --',
      '2026-12-19T13:04:30.1234567890Z', // ten fractional digits
      '２０２６-12-19T13:04:30Z', // fullwidth digits
    ];
    for (const lastActivityAt of badTimes) {
      assert.equal(projectEvent(progress({ lastActivityAt })), null, String(lastActivityAt));
    }
  });

  it('returns null unless phase is one of the whitelisted values', () => {
    const badPhases = [undefined, null, '', 'SECRET_PHASE', 'Tools', 'tool', 'done', 'starting ', 7, true, ['tools'], { toString: () => 'tools' }];
    for (const phase of badPhases) {
      assert.equal(projectEvent(progress({ phase })), null, `phase ${String(phase)}`);
    }
  });

  it('returns null when a present count is not a non-negative safe integer', () => {
    const badCounts = [-1, 1.5, '3', NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, null, 3n, [3], { valueOf: () => 3 }];
    for (const key of ['active', 'completed', 'failed']) {
      for (const value of badCounts) {
        assert.equal(projectEvent(progress({ tools: { [key]: value } })), null, `${key}=${String(value)}`);
      }
    }
    // Absent means zero; null is present and therefore rejected.
    assert.equal(projectEvent(progress({ tools: { active: null } })), null);
  });

  it('returns null when tools is present but not an object', () => {
    for (const tools of [null, 'SECRET', 7, true, [], [1, 2]]) {
      assert.equal(projectEvent(progress({ tools })), null, `tools ${String(tools)}`);
    }
  });

  it('returns null when the interaction fields have the wrong type', () => {
    for (const hostInteractionRequired of ['true', 'yes', 1, 0, null, {}]) {
      assert.equal(projectEvent(progress({ hostInteractionRequired })), null, String(hostInteractionRequired));
    }
    for (const pendingInteractions of ['1', -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, null]) {
      assert.equal(projectEvent(progress({ pendingInteractions })), null, String(pendingInteractions));
    }
  });

  it('returns null instead of throwing for objects that throw when read', () => {
    const poisoned = progress();
    Object.defineProperty(poisoned, 'tools', {
      get() {
        throw new Error('SECRET_TOOL');
      },
    });
    assert.equal(projectEvent(poisoned), null);
    const proxy = new Proxy(progress(), {
      get() {
        throw new Error('SECRET_GET');
      },
    });
    assert.equal(projectEvent(proxy), null);
  });

  it('leaves its input untouched', () => {
    const source = deepFreeze(progress());
    assert.deepStrictEqual(projectEvent(source), {
      at: at(30),
      phase: 'tools',
      active: 1,
      completed: 5,
      failed: 0,
      blocked: false,
    });
  });
});

describe('appendEvent', () => {
  it('starts a log and appends the projected event', () => {
    const first = entry({ at: at(30), phase: 'tools', active: 1, completed: 5 });
    const next = entry({ at: at(31), phase: 'completed', completed: 6 });
    const log = appendEvent([], progress());
    assert.deepStrictEqual(log, [first]);
    assert.deepStrictEqual(
      appendEvent(log, progress({ lastActivityAt: at(31), phase: 'completed', tools: { active: 0, completed: 6 } })),
      [first, next],
    );
  });

  it('treats a stored log that is not an array as empty', () => {
    const only = entry({ at: at(30), phase: 'tools', active: 1, completed: 5 });
    for (const events of [undefined, null, 'SECRET', 42, { length: 3 }, new Set([entry()])]) {
      assert.deepStrictEqual(appendEvent(events, progress()), [only]);
    }
    assert.deepStrictEqual(appendEvent([], undefined), []);
  });

  it('re-cleans untrusted stored entries', () => {
    const clean = entry({ at: at(1), phase: 'tools', active: 1, completed: 5 });
    const stored = [
      entry({ note: 'SECRET_NOTE', prompt: ['SECRET_PROMPT'] }), // extra fields
      null,
      42,
      'SECRET_ENTRY',
      true,
      [],
      entry({ at: 'SECRET_TIME' }), // bad timestamp
      entry({ phase: 'SECRET_PHASE' }), // bad phase
      entry({ active: 'SECRET_COUNT' }), // bad count
      entry({ blocked: 'SECRET_FLAG' }), // bad flag
      entry({ failed: undefined }), // incomplete
      progress({ phase: 'collecting' }), // a progress object is not an entry
      clean,
    ];
    const result = appendEvent(stored, undefined);
    assert.deepStrictEqual(result, [entry(), clean]);
    assert.ok(result.every((event, i) => event !== stored[i]));
    assertSafeEntries(result);
    assert.doesNotMatch(JSON.stringify(result), SECRET);
  });

  it('drops a stored entry that throws when read without losing its neighbours', () => {
    const poisoned = entry({ at: at(1) });
    Object.defineProperty(poisoned, 'at', {
      get() {
        throw new Error('SECRET_TIME');
      },
    });
    const last = entry({ at: at(2), phase: 'failed', failed: 1 });
    assert.deepStrictEqual(appendEvent([entry(), poisoned, last], undefined), [entry(), last]);
  });

  it('returns a new array and leaves its input untouched', () => {
    const stored = deepFreeze([entry({ note: { text: 'SECRET' } }), entry({ at: at(1), phase: 'failed', failed: 1 })]);
    const snapshot = JSON.stringify(stored);
    const source = deepFreeze(progress());
    const result = appendEvent(stored, source);
    assert.notStrictEqual(result, stored);
    assert.ok(result.every((event, i) => event !== stored[i]));
    assert.equal(JSON.stringify(stored), snapshot);
    assert.deepStrictEqual(result, [
      entry(),
      entry({ at: at(1), phase: 'failed', failed: 1 }),
      entry({ at: at(30), phase: 'tools', active: 1, completed: 5 }),
    ]);
  });

  it('collapses consecutive entries with the same state, whatever their timestamps', () => {
    const same = { phase: 'waiting_for_model', active: 1, completed: 5 };
    const other = { phase: 'reasoning', active: 1, completed: 5 };
    const stored = [entry({ at: at(0), ...same }), entry({ at: at(1), ...same }), entry({ at: at(2), ...same }), entry({ at: at(3), ...other }), entry({ at: at(4), ...same })];
    // The incoming event repeats the last stored state, so it is ignored too.
    const result = appendEvent(stored, progress({ ...same, lastActivityAt: at(5) }));
    assert.deepStrictEqual(result, [entry({ at: at(0), ...same }), entry({ at: at(3), ...other }), entry({ at: at(4), ...same })]);
  });

  it('keeps only the latest 80 entries', () => {
    const stored = distinctStates(120);
    const latest = progress({ phase: 'completed', lastActivityAt: at(500), tools: { active: 0, completed: 120 } });
    const result = appendEvent(stored, latest);
    assert.equal(result.length, MAX_EVENTS);
    // 79 stored entries survive and the newest event is always kept.
    assert.deepStrictEqual(
      result.map((event) => event.completed),
      Array.from({ length: MAX_EVENTS }, (_, i) => 41 + i),
    );

    // An event that repeats the last stored state adds nothing, so the window stays put.
    const repeat = progress({ phase: 'reasoning', lastActivityAt: at(500), tools: { active: 0, completed: 119 } });
    const kept = appendEvent(stored, repeat);
    assert.equal(kept.length, MAX_EVENTS);
    assert.deepStrictEqual(
      kept.map((event) => event.completed),
      Array.from({ length: MAX_EVENTS }, (_, i) => 40 + i),
    );
  });

  it('collapses long runs before applying the window', () => {
    const run = Array.from({ length: 500 }, (_, i) => entry({ at: at(i) }));
    assert.deepStrictEqual(appendEvent(run, undefined), [entry()]);

    const alternating = Array.from({ length: 200 }, (_, i) => entry({ at: at(i), phase: i % 2 ? 'reasoning' : 'responding' }));
    const tail = appendEvent(alternating, undefined);
    assert.equal(tail.length, MAX_EVENTS);
    assert.deepStrictEqual(tail.at(0), entry({ at: at(120), phase: 'responding' }));
    assert.deepStrictEqual(tail.at(-1), entry({ at: at(199), phase: 'reasoning' }));
  });

  it('ignores an unusable progress object but still re-cleans the stored log', () => {
    const stored = [entry({ note: 'SECRET' }), 'SECRET_ENTRY', entry({ at: at(1) })];
    for (const bad of [undefined, null, 'SECRET', progress({ lastActivityAt: 'SECRET' })]) {
      assert.deepStrictEqual(appendEvent(stored, bad), [entry()]);
    }
  });

  it('never lets stored or incoming text survive cleaning, collapsing and truncation', () => {
    const stored = distinctStates(300).map((event, i) => ({
      ...event,
      note: `SECRET_NOTE_${i}`,
      nested: { prompt: 'SECRET_PROMPT' },
    }));
    stored.push({ ...entry({ at: at(999) }), phase: 'SECRET_PHASE' }, 'SECRET_ENTRY', progress());
    const incoming = progress({ prompt: 'SECRET_PROMPT', lastActivityAt: at(999) });
    const result = appendEvent(stored, incoming);
    assert.equal(result.length, MAX_EVENTS);
    assertSafeEntries(result);
    assert.doesNotMatch(JSON.stringify(result), SECRET);
    assert.deepStrictEqual(result.at(-1), projectEvent(incoming));
  });

  it('is idempotent for a repeated progress object', () => {
    const once = appendEvent([], progress());
    assert.deepStrictEqual(appendEvent(once, progress({ lastActivityAt: at(59) })), once);
    assert.deepStrictEqual(appendEvent(undefined, progress()), once);
  });
});
