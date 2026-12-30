import assert from 'node:assert/strict';
import test from 'node:test';
import { attachRouteSignals, __test } from './tuner-core.mjs';

const index = { ids: new Set(['a', 'b', 'c']), alias: new Map() };
const at = (minutesAgo = 1) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
const row = (extra = {}) => ({
  t: at(), provider: 'a', model: 'm', status: 200, in: 100, out: 100, ms: 200, ttft_ms: 100, first_text_ms: 100, ...extra,
});
const stats = rows => __test.usageStats(rows, index, 24, Date.now());

test('same route and candidate multiple 5xx collapse to one reliability failure observation', () => {
  const rows = [
    row({ route_id: 1, provider: 'a', status: 502, handed_on: true }),
    row({ route_id: 1, provider: 'a', status: 502, handed_on: true }),
    row({ route_id: 1, provider: 'a', status: 503, handed_on: true }),
  ];
  const s = stats(rows).get('a/m');
  assert.equal(s.calls, 1);
  assert.equal(s.okCount, 0);
  assert.equal(s.failures, 1);
  assert.equal(s.successStreak, 0);
  assert.equal(s.attempts, 3);
});

test('a handed_on 5xx stays a failure for its site while the final handler gets its own success', () => {
  const rows = [
    row({ route_id: 7, provider: 'a', status: 502, handed_on: true }),
    row({ route_id: 7, provider: 'b', status: 200, handed_on: false }),
  ];
  const all = stats(rows);
  const a = all.get('a/m'), b = all.get('b/m');
  assert.equal(a.failures, 1);
  assert.equal(a.calls, 1);
  assert.equal(b.failures, 0);
  assert.equal(b.calls, 1);
  assert.equal(b.okCount, 1);
  assert.equal(b.successStreak, 1);
});

test('same candidate 5xx retries followed by 200 are one success with retry cost retained', () => {
  const rows = [
    row({ route_id: 9, provider: 'a', status: 502, handed_on: true, ms: 50, ttft_ms: null, first_text_ms: null }),
    row({ route_id: 9, provider: 'a', status: 502, handed_on: true, ms: 60, ttft_ms: null, first_text_ms: null }),
    row({ route_id: 9, provider: 'a', status: 200, ms: 300, ttft_ms: 180, first_text_ms: 200 }),
  ];
  const s = stats(rows).get('a/m');
  assert.equal(s.calls, 1);
  assert.equal(s.okCount, 1);
  assert.equal(s.failures, 0);
  assert.equal(s.successStreak, 1);
  assert.equal(s.attempts, 3);
  assert.equal(s.failedAttempts, 2);
  assert.equal(s.retryMs, 110);
  assert.equal(s.samples.length, 1);
  assert.equal(s.samples[0].ttft, 180);
});

test('rows without route_id keep legacy per-row reliability observations', () => {
  const rows = [
    row({ provider: 'a', status: 502 }),
    row({ provider: 'a', status: 502 }),
  ];
  const s = stats(rows).get('a/m');
  assert.equal(s.calls, 2);
  assert.equal(s.failures, 2);
  assert.equal(s.attempts, 2);
});

test('unknown 400 remains a failure in aggregated and legacy rows', () => {
  const rows = [
    row({ route_id: 12, provider: 'a', status: 400, err: 'some genuinely strange upstream refusal' }),
    row({ provider: 'b', status: 400, err: 'some genuinely strange upstream refusal' }),
  ];
  const all = stats(rows);
  assert.equal(all.get('a/m').failures, 1);
  assert.equal(all.get('b/m').failures, 1);
});

test('sticky follow-ups remain reliability evidence but do not count as independent probe choices', () => {
  const usage = [1, 2, 3, 4].map(id => row({ route_id: id, provider: 'a', model: 'm', status: 200 }));
  const traces = [1, 2, 3, 4].map(id => ({
    id, time: at(), group: { ref: 'auto/m', affinity: 'turn' },
    affinity: id % 2 ? { mode: 'turn', why: id === 1 ? 'first' : 'new-turn', kept: false }
      : { mode: 'turn', why: 'turn', kept: true },
    tries: [{ id: 'a', model: 'm', status: 200, done: true }],
  }));
  const s = stats(attachRouteSignals(usage, traces, index, new Set(['auto/m']))).get('a/m');
  assert.equal(s.calls, 4);
  assert.equal(s.okCount, 4);
  assert.equal(s.independentCalls, 2);
  assert.equal(s.independentOkCount, 2);
  assert.equal(s.independentSuccessStreak, 2);
});

test('a sticky failure resets recovery streak without becoming an independent probe choice', () => {
  const usage = [1, 2, 3].map(id => row({ route_id: 40 + id, provider: 'a', model: 'm', status: id === 3 ? 502 : 200 }));
  const traces = [1, 2, 3].map(id => ({
    id: 40 + id, time: at(), group: { ref: 'auto/m', affinity: 'turn' },
    affinity: id === 3 ? { mode: 'turn', why: 'turn', kept: true }
      : { mode: 'turn', why: id === 1 ? 'first' : 'new-turn', kept: false },
    tries: [{ id: 'a', model: 'm', status: id === 3 ? 502 : 200, done: true }],
  }));
  const s = stats(attachRouteSignals(usage, traces, index, new Set(['auto/m']))).get('a/m');
  assert.equal(s.calls, 3);
  assert.equal(s.failures, 1);
  assert.equal(s.independentCalls, 2);
  assert.equal(s.independentOkCount, 2);
  assert.equal(s.independentSuccessStreak, 0);
});

test('a failover success is not counted as an independent initial choice for the fallback', () => {
  const usage = [row({ route_id: 25, provider: 'b', model: 'm', status: 200, handed_on: false })];
  const traces = [{
    id: 25, time: at(), group: { ref: 'auto/m' }, affinity: { mode: 'turn', why: 'first', kept: false },
    tries: [
      { id: 'a', model: 'm', status: 502, ms: 40, done: true },
      { id: 'b', model: 'm', status: 200, ms: 200, done: true },
    ],
  }];
  const all = stats(attachRouteSignals(usage, traces, index, new Set(['auto/m'])));
  assert.equal(all.get('a/m').independentCalls, 1);
  assert.equal(all.get('a/m').independentFailures, 1);
  assert.equal(all.get('b/m').calls, 1);
  assert.equal(all.get('b/m').okCount, 1);
  assert.equal(all.get('b/m').independentCalls, 0);
  assert.equal(all.get('b/m').independentOkCount, 0);
});

test('trace tries attribute failover failures to each actual candidate once', () => {
  const usage = [row({ route_id: 21, provider: 'b', model: 'm', status: 200, handed_on: false })];
  const traces = [{
    id: 21, time: at(), group: { ref: 'auto/m' },
    tries: [
      { id: 'a', model: 'm', status: 502, ms: 40, done: true },
      { id: 'a', model: 'm', status: 502, ms: 45, done: true },
      { id: 'a', model: 'm', status: 503, ms: 50, done: true },
      { id: 'b', model: 'm', status: 200, ms: 200, ttft: 90, firstText: 100, done: true },
    ],
  }];
  const signals = attachRouteSignals(usage, traces, index);
  const all = stats(signals);
  const a = all.get('a/m'), b = all.get('b/m');
  assert.equal(a.calls, 1);
  assert.equal(a.failures, 1);
  assert.equal(a.attempts, 3);
  assert.equal(b.calls, 1);
  assert.equal(b.okCount, 1);
  assert.equal(b.failures, 0);
});

test('handed_on usage rows and matching trace tries do not double count one attempt', () => {
  const usage = [
    row({ route_id: 31, provider: 'a', model: 'm', status: 502, handed_on: true }),
    row({ route_id: 31, provider: 'b', model: 'm', status: 200, handed_on: false }),
  ];
  const traces = [{
    id: 31, time: at(), group: { ref: 'auto/m' },
    tries: [
      { id: 'a', model: 'm', status: 502, ms: 40, done: true },
      { id: 'b', model: 'm', status: 200, ms: 200, ttft: 90, firstText: 100, done: true },
    ],
  }];
  const all = stats(attachRouteSignals(usage, traces, index));
  assert.equal(all.get('a/m').calls, 1);
  assert.equal(all.get('a/m').failures, 1);
  assert.equal(all.get('a/m').attempts, 1);
  assert.equal(all.get('b/m').calls, 1);
  assert.equal(all.get('b/m').okCount, 1);
});
