import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathsOf } from './tuner-core.mjs';
import * as core from './tuner-core.mjs';
import { attachRouteSignals, actualShares } from './scoring.mjs';

const index = { ids: new Set(['a', 'b']), alias: new Map() };

test('log window reads rotated .jsonl.gz routing logs with the same window rules', async t => {
  const root = await mkdtemp(join(tmpdir(), 'rt-gz-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const paths = core.pathsOf(root);
  await mkdir(paths.routing, { recursive: true });
  const now = Date.parse('2026-12-25T00:00:00Z');
  const rows = [
    { time: new Date(now - 3600_000).toISOString(), id: 1, group: { ref: 'auto/m' }, tries: [] },
    { time: new Date(now - 1800_000).toISOString(), id: 2, group: { ref: 'auto/m' }, tries: [] },
    { time: new Date(now - 90000_000).toISOString(), id: 3, group: { ref: 'auto/m' }, tries: [] },
  ];
  await writeFile(join(paths.routing, '2026-12-24.jsonl.gz'), gzipSync(rows.map(r => JSON.stringify(r)).join('\n') + '\n'));
  await writeFile(paths.usage, JSON.stringify({ t: new Date(now - 1000).toISOString(), provider: 'a', model: 'm', status: 200 }) + '\n');
  const snapshot = await core.collectLogWindow(paths, 24, now);
  assert.deepEqual(snapshot.routeRows.map(r => r.id), [1, 2]);
});

test('gz half lines span chunks and an unfinished final record is ignored', async t => {
  const root = await mkdtemp(join(tmpdir(), 'rt-gz-half-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const paths = core.pathsOf(root);
  await mkdir(paths.routing, { recursive: true });
  const now = Date.parse('2026-12-25T00:00:00Z');
  const long = 'x'.repeat(300_000);
  const row = { time: new Date(now - 60_000).toISOString(), id: 9, group: { ref: 'auto/m' }, model: long, tries: [] };
  await writeFile(paths.usage, JSON.stringify({ t: new Date(now - 1000).toISOString(), provider: 'a', model: 'm', status: 200 }) + '\n');
  await writeFile(join(paths.routing, '2026-12-24.jsonl.gz'), gzipSync(JSON.stringify(row) + '\n{"time":'));
  const snapshot = await core.collectLogWindow(paths, 24, now);
  assert.equal(snapshot.routeRows.length, 1);
  assert.equal(snapshot.routeRows[0].id, 9);
  assert.equal(snapshot.routeRows[0].model.length, 300_000);
});

test('corrupt gzip input aborts instead of yielding an empty evidence window', async t => {
  const root = await mkdtemp(join(tmpdir(), 'rt-gz-bad-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const paths = core.pathsOf(root);
  await mkdir(paths.routing, { recursive: true });
  await writeFile(join(paths.routing, '2026-12-24.jsonl.gz'), Buffer.from('not a gzip stream'));
  await writeFile(paths.usage, '');
  await assert.rejects(() => core.collectLogWindow(paths, 24, Date.parse('2026-12-25T00:00:00Z')), /invalid gzip log|invalid log|gzip/);
});

test('new-turn affinity is an independent initial choice, while kept turn/session affinity is sticky', () => {
  const rows = [1, 2, 3, 4, 5].map(id => ({
    t: new Date().toISOString(), provider: 'a', model: 'm', status: 200, route_id: id,
  }));
  const traces = [
    { id: 1, time: new Date().toISOString(), group: { ref: 'auto/m', affinity: 'turn' },
      affinity: { mode: 'turn', turn: 2, why: 'new-turn', kept: false, within: false },
      tries: [{ id: 'a', model: 'm', status: 200, done: true }] },
    { id: 2, time: new Date().toISOString(), group: { ref: 'auto/m', affinity: 'turn' },
      affinity: { mode: 'turn', turn: 2, why: 'turn', kept: true, within: true },
      tries: [{ id: 'a', model: 'm', status: 200, done: true }] },
    { id: 3, time: new Date().toISOString(), group: { ref: 'auto/m', affinity: 'session' },
      affinity: { mode: 'session', why: 'session', kept: true },
      tries: [{ id: 'a', model: 'm', status: 200, done: true }] },
    { id: 4, time: new Date().toISOString(), group: { ref: 'auto/m', affinity: 'turn' },
      affinity: { mode: 'turn', why: 'first' },
      tries: [{ id: 'a', model: 'm', status: 200, done: true }] },
    { id: 5, time: new Date().toISOString(), group: { ref: 'auto/m', affinity: 'turn' },
      affinity: { mode: 'turn', why: 'new-turn', kept: false },
      tries: [{ id: 'a', model: 'm', status: 200, done: true }] },
  ];
  const signals = attachRouteSignals(rows, traces, index, new Set(['auto/m']));
  assert.deepEqual(signals.map(s => s.initialChoice), [true, false, false, true, true]);
  const shares = actualShares(signals, { cliId: 'auto/m', members: ['a/m'] }, index, 150);
  assert.equal(shares.total, 3);
  assert.equal(shares.counts.get('a/m'), 3);
});

test('member-turn affinity is sticky evidence, not an independent initial choice', () => {
  const rows = [1, 2].map(id => ({
    t: new Date().toISOString(), provider: 'a', model: 'm', status: 200, route_id: id,
  }));
  const traces = [1, 2].map(id => ({
    id, time: new Date().toISOString(), group: { ref: 'auto/m', affinity: 'turn' },
    affinity: { mode: 'turn', turn: id, why: 'member-turn', kept: false, within: false },
    tries: [{ id: 'a', model: 'm', status: 200, done: true }],
  }));
  const signals = attachRouteSignals(rows, traces, index, new Set(['auto/m']));
  assert.deepEqual(signals.map(s => s.initialChoice), [false, false]);
  assert.equal(actualShares(signals, { cliId: 'auto/m', members: ['a/m'] }, index, 150).total, 0);
});

test('feedback defaults are not lowered to force samples', () => {
  const cfg = core.withDefaults({});
  assert.equal(cfg.feedback.minSamples, 40);
  assert.equal(cfg.feedback.samples, 150);
});

test('gz routing evidence feeds independent new-turn choices into feedback shares', async t => {
  const root = await mkdtemp(join(tmpdir(), 'rt-gz-feedback-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const paths = core.pathsOf(root);
  await mkdir(paths.base, { recursive: true });
  await mkdir(paths.routing, { recursive: true });
  const now = Date.parse('2026-12-25T00:00:00Z');
  const usageRows = [1, 2, 3, 4].map(id => ({ t: new Date(now - id * 1000).toISOString(), id, provider: 'a', model: 'm', status: 200, route_id: id }));
  const traces = [1, 2, 3, 4].map(id => ({
    time: new Date(now - id * 1000).toISOString(), id, group: { ref: 'auto/m' },
    affinity: { mode: 'turn', why: id === 3 ? 'new-turn' : id === 4 ? 'turn' : 'first', kept: id === 4 },
    tries: [{ id: 'a', model: 'm', status: 200, done: true }],
  }));
  await writeFile(paths.usage, usageRows.map(r => JSON.stringify(r)).join('\n') + '\n');
  await writeFile(join(paths.routing, '2026-12-24.jsonl.gz'), gzipSync(traces.map(r => JSON.stringify(r)).join('\n') + '\n'));
  const snapshot = await core.collectLogWindow(paths, 24, now);
  const signals = attachRouteSignals(snapshot.usageRows, snapshot.routeRows, { ids: new Set(['a']), alias: new Map() }, new Set(['auto/m']));
  const shares = actualShares(signals, { cliId: 'auto/m', members: ['a/m'] }, { ids: new Set(['a']), alias: new Map() }, 150);
  assert.equal(snapshot.routeRows.length, 4);
  assert.equal(shares.total, 3);
  assert.equal(shares.counts.get('a/m'), 3);
});
