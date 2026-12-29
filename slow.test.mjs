import assert from 'node:assert/strict';
import test from 'node:test';
import { attachRouteSignals, scoreGroup, __test } from './tuner-core.mjs';

const index = { ids: new Set(['a']), alias: new Map() };
const now = Date.now();
const iso = (msAgo = 0) => new Date(now - msAgo).toISOString();
const baseCfg = {
  minWeight: 8, maxRatio: 3, probeWeight: 2, restingWeight: 4, gamma: 0.6, priorSamples: 4,
  balanceScale: 0.35, balanceMinFactor: 0.6, balanceMaxFactor: 1.4, lowBalanceUsd: 1,
  warmupSuccesses: 3, warmupMaxRatio: 2, exponents: { quality: 1, balance: 1, price: 1 },
  metrics: { minSamples: 5, weights: { ttft: 1, firstText: 0, duration: 0, endToEnd: 0, speed: 0 } },
  health: { minSamples: 5, minSuccessRate: 0.75, failureStreak: 3, streakWindowMinutes: 60, recoverySuccesses: 3 },
  feedback: { enabled: false }, expiring: { minUsd: 0.3, boostHours: 24, boost: 2 }, secondaryMax: 1.25,
};
const row = (extra = {}) => ({
  t: iso(1000), provider: 'a', model: 'm', status: 200, in: 200000, cache_read: 150000, out: 200,
  ms: 5000, ttft_ms: 1000, first_text_ms: 1100, ...extra,
});
const stats = (rows, extra = {}) => __test.usageStats(rows, index, 24, now, extra);
const score = (s, cfg = baseCfg) => scoreGroup(
  { members: ['a/m'], unavailable: new Set() },
  { usage: new Map([['a/m', s]]), balances: new Map(), credits: new Map(), rates: new Map(), expiring: [], cfg, now },
)[0];

test('slow TTFT health defaults are configurable and documented in defaults', () => {
  const cfg = __test.withDefaults({});
  assert.equal(cfg.health.slowTtftMs, 60000);
  assert.equal(cfg.health.slowTtftMinSamples, 5);
  assert.equal(cfg.health.slowTtftStreak, 2);
  assert.equal(cfg.health.slowCancelMs, 60000);
  const custom = __test.withDefaults({ health: { slowTtftMs: 12000, slowTtftMinSamples: 3, slowTtftStreak: 4, slowCancelMs: 90000 } });
  assert.equal(custom.health.slowTtftMs, 12000);
  assert.equal(custom.health.slowTtftMinSamples, 3);
  assert.equal(custom.health.slowTtftStreak, 4);
  assert.equal(custom.health.slowCancelMs, 90000);
});

test('large|warm with no comparable members falls back to neutral latency 1.0', () => {
  const samples = [{
    w: 1, t: now - 1000, ttft: 900, firstText: 950, duration: 1200, speed: 100,
    profile: 'unknown|large|warm', completionProfile: 'unknown|large|warm|short', endToEnd: 1300, endToEndTtft: 900,
  }];
  const s = { n: 5, ok: 5, calls: 5, okCount: 5, samples, failures: 0, events: [] };
  const r = score(s);
  assert.equal(r.metrics.ttft.factor, 1);
  assert.equal(r.latFactor, 1);
});

test('five real slow TTFT samples with two consecutive slow responses degrade long-tail health', () => {
  const rows = [
    row({ t: iso(60000), ttft_ms: 61000, ms: 70000 }),
    row({ t: iso(50000), ttft_ms: 62000, ms: 70000 }),
    row({ t: iso(40000), ttft_ms: 63000, ms: 70000 }),
    row({ t: iso(30000), ttft_ms: 64000, ms: 70000 }),
    row({ t: iso(20000), ttft_ms: 65000, ms: 70000 }),
  ];
  const s = stats(rows);
  assert.equal(s.get('a/m').samples.filter(x => x.ttft > 0).length, 5);
  const r = score(s.get('a/m'));
  assert.equal(r.slowTtft, true);
  assert.equal(r.state, 'degraded');
  assert.equal(r.reason, 'degraded:slow-ttft');
  assert.equal(r.weight, 4);
});

test('fewer than five real TTFT samples or a fast tail does not trigger slow TTFT degradation', () => {
  const four = [0, 1, 2, 3].map(i => row({ t: iso(5000 + i * 1000), ttft_ms: 70000, ms: 80000 }));
  assert.equal(score(stats(four).get('a/m')).slowTtft, false);
  const fastTail = [
    row({ t: iso(50000), ttft_ms: 70000, ms: 80000 }),
    row({ t: iso(40000), ttft_ms: 71000, ms: 80000 }),
    row({ t: iso(30000), ttft_ms: 72000, ms: 80000 }),
    row({ t: iso(20000), ttft_ms: 73000, ms: 80000 }),
    row({ t: iso(10000), ttft_ms: 1000, ms: 120000 }),
  ];
  const r = score(stats(fastTail).get('a/m'));
  assert.equal(r.slowTtft, false);
  assert.equal(r.state, 'healthy');
});

test('long total generation without slow TTFT is not punished', () => {
  const rows = [0, 1, 2, 3, 4].map(i => row({ t: iso(60000 + i * 1000), ttft_ms: 1200, ms: 180000 }));
  const s = stats(rows).get('a/m');
  assert.equal(s.samples.every(x => x.ttft === 1200), true);
  const r = score(s);
  assert.equal(r.slowTtft, false);
  assert.equal(r.state, 'healthy');
  // Total ms alone must never substitute for TTFT.
  const noTtft = [0, 1, 2, 3, 4].map(i => row({ t: iso(60000 + i * 1000), ttft_ms: undefined, first_text_ms: undefined, ms: 180000 }));
  const s2 = stats(noTtft).get('a/m');
  assert.equal(s2.samples.every(x => x.ttft === null), true);
  assert.equal(score(s2).slowTtft, false);
});

test('custom slow TTFT threshold and sample/streak settings are honored', () => {
  const rows = [0, 1, 2].map(i => row({ t: iso(5000 + i * 1000), ttft_ms: 12000, ms: 20000 }));
  const defaultR = score(stats(rows).get('a/m'));
  assert.equal(defaultR.slowTtft, false);
  const cfg = { ...baseCfg, health: { ...baseCfg.health, slowTtftMs: 10000, slowTtftMinSamples: 3, slowTtftStreak: 2 } };
  const customR = score(stats(rows).get('a/m'), cfg);
  assert.equal(customR.slowTtft, true);
  assert.equal(customR.state, 'degraded');
});

test('recovery cutoff excludes pre-recovery slow TTFT history from degradation', () => {
  const rows = [0, 1, 2, 3, 4].map(i => row({ t: iso(2 * 3600_000 + i * 1000), ttft_ms: 70000, ms: 80000 }));
  const s = stats(rows).get('a/m');
  const r = scoreGroup(
    { members: ['a/m'], unavailable: new Set() },
    { usage: new Map([['a/m', s]]), balances: new Map(), credits: new Map(), rates: new Map(), expiring: [], cfg: baseCfg, now,
      recoverySince: new Map([['a/m', { since: now, kind: 'recovered' }]]) },
  )[0];
  assert.equal(r.slowTtft, false);
  assert.equal(r.state, 'recovering');
  assert.equal(r.weight, 2);
});

test('a long confirmed 499 cancel is weak slow evidence, never a reliability failure', () => {
  const usage = [row({
    t: iso(1000), route_id: 501, status: 499, ms: 65000, ttft_ms: undefined, first_text_ms: undefined, handed_on: false,
  })];
  const traces = [{
    id: 501, time: iso(1000), group: { ref: 'auto/m' },
    tries: [{ id: 'a', model: 'm', status: 499, ms: 65000, sent: true, done: true }],
  }];
  const s = stats(attachRouteSignals(usage, traces, index), { slowCancelMs: 60000 }).get('a/m');
  assert.equal(s.calls, 0);
  assert.equal(s.failures, 0);
  assert.equal(s.okCount, 0);
  assert.equal(s.successStreak, 0);
  assert.equal(s.slowCanceled, 1);
  assert.equal(s.samples.length, 0);
});

test('unconfirmed, short or post-content 499 cancels stay ignored without attribution', () => {
  const make = (tryOverrides, usageOverrides = {}) => {
    const usage = [row({
      t: iso(1000), route_id: 502, status: 499, ms: 65000, ttft_ms: undefined, first_text_ms: undefined, ...usageOverrides,
    })];
    const traces = [{
      id: 502, time: iso(1000), group: { ref: 'auto/m' },
      tries: [{ id: 'a', model: 'm', status: 499, ms: 65000, done: true, ...tryOverrides }],
    }];
    return stats(attachRouteSignals(usage, traces, index));
  };
  // No sent proof: asks or candidate order is not proof.
  assert.equal(make({ net: { asks: 1 } }).get('a/m')?.slowCanceled ?? 0, 0);
  // Short wait.
  assert.equal(make({ sent: true, ms: 5000 }).get('a/m')?.slowCanceled ?? 0, 0);
  // Content had already started.
  assert.equal(make({ sent: true, ttft: 500 }).get('a/m')?.slowCanceled ?? 0, 0);
  assert.equal(make({ sent: true, firstText: 500 }).get('a/m')?.slowCanceled ?? 0, 0);
  // Trusted network timing without the explicit flag.
  assert.equal(make({ net: { send: 12, wait: 65000 } }).get('a/m').slowCanceled, 1);
  // Missing candidate match: must not be attributed to another provider.
  const usage = [row({ t: iso(1000), route_id: 503, provider: 'a', status: 499, ms: 65000, ttft_ms: undefined, first_text_ms: undefined })];
  const traces = [{ id: 503, time: iso(1000), group: { ref: 'auto/m' }, tries: [{ id: 'other', model: 'm', status: 499, ms: 65000, sent: true, done: true }] }];
  assert.equal(stats(attachRouteSignals(usage, traces, index)).get('a/m')?.slowCanceled ?? 0, 0);
});

test('499 cancels do not reset a success streak', () => {
  const rows = [
    row({ t: iso(4000), route_id: 601 }),
    row({ t: iso(3000), route_id: 602 }),
    row({ t: iso(2000), route_id: 603, status: 499, ms: 65000, ttft_ms: undefined, first_text_ms: undefined }),
    row({ t: iso(1000), route_id: 604 }),
  ];
  const s = stats(rows).get('a/m');
  assert.equal(s.calls, 3);
  assert.equal(s.okCount, 3);
  assert.equal(s.successStreak, 3);
  assert.equal(s.failures, 0);
  assert.equal(s.slowCanceled, 0);
});

test('weak long-cancel evidence combines with one real slow TTFT tail but cannot trigger alone', () => {
  const rows = [
    row({ t: iso(50000), ttft_ms: 70000, ms: 80000, route_id: 701 }),
    row({ t: iso(40000), ttft_ms: 1000, ms: 2000, route_id: 702 }),
    row({ t: iso(30000), ttft_ms: 1000, ms: 2000, route_id: 703 }),
    row({ t: iso(20000), ttft_ms: 1000, ms: 2000, route_id: 704 }),
    row({ t: iso(10000), ttft_ms: 65000, ms: 70000, route_id: 705 }),
  ];
  const sNoWeak = stats(rows).get('a/m');
  assert.equal(score(sNoWeak).slowTtft, false); // only one trailing slow TTFT
  const usage = [...rows, row({ t: iso(5000), route_id: 706, status: 499, ms: 65000, ttft_ms: undefined, first_text_ms: undefined })];
  const traces = [{ id: 706, time: iso(5000), group: { ref: 'auto/m' }, tries: [{ id: 'a', model: 'm', status: 499, ms: 65000, sent: true, done: true }] }];
  const withWeak = stats(attachRouteSignals(usage, traces, index)).get('a/m');
  assert.equal(withWeak.slowCanceled, 1);
  assert.equal(score(withWeak).slowTtft, true);
});
