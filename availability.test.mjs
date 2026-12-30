import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathsOf, runOnce, withDefaults, __test } from './tuner-core.mjs';

const nowIso = () => new Date().toISOString();
const oldIso = () => new Date(Date.now() - 6 * 3600_000).toISOString();
const usageRow = (provider, routeId, status = 200, ageMs = 1000) => ({
  t: new Date(Date.now() - ageMs).toISOString(), route_id: routeId, provider, model: 'm', status,
  in: 100, out: 100, ms: 200, ttft_ms: 100, first_text_ms: 100,
});
const catalogProvider = (id, extra = {}) => ({
  id, models: [{ id: 'm', on: true }], ready: true, off: false, fetched: nowIso(),
  chat: `plugin://${id}/v1`, responses: `plugin://${id}/v1`, ...extra,
});

async function fixture(t, { config = {}, catalog = [], state = null, usageRows = [], providers = { providers: [] } } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'rt-availability-'));
  const paths = { ...pathsOf(dir), stateCache: join(dir, 'catalog.json') };
  const bin = join(dir, 'magpie');
  const previous = process.env.MAGPIE_BIN;
  t.after(async () => {
    if (previous === undefined) delete process.env.MAGPIE_BIN; else process.env.MAGPIE_BIN = previous;
    await rm(dir, { recursive: true, force: true });
  });
  await mkdir(paths.base, { recursive: true });
  await mkdir(paths.routing, { recursive: true });
  await writeFile(paths.config, JSON.stringify({
    enabled: true, pruneStale: true, addMissing: false, contexts: { writeBack: false }, ...config,
  }));
  await writeFile(paths.providers, JSON.stringify(providers));
  await writeFile(paths.stateCache, JSON.stringify({ providers: { providers: catalog } }));
  await writeFile(join(dir, 'groups'), 'G  auto/g  weight · stays turn  a/m · b/m\n');
  await writeFile(paths.usage, usageRows.map(r => JSON.stringify(r)).join('\n') + (usageRows.length ? '\n' : ''));
  await writeFile(bin, `#!/bin/sh
cd "$(dirname "$0")" || exit 1
printf '%s\\n' "$*" >> calls
case "$1 $2" in
  'groups ') cat groups ;;
  'group set'*) exit 0 ;;
  'group '*) printf 'routing weight\\nstays turn\\nmodels 1 a/m  A · weight 8\\n       2 b/m  B · weight 8\\n' ;;
  'provider '*) exit 0 ;;
  'model '*) exit 0 ;;
  *) exit 0 ;;
esac
`, { mode: 0o700 });
  process.env.MAGPIE_BIN = bin;
  const calls = async () => (await readFile(join(dir, 'calls'), 'utf8').catch(() => '')).split('\n').filter(Boolean);
  return { dir, paths, calls, state };
}

const decision = (state, member) => state.decisions['auto/g'].members.find(m => m.member === member);

test('endpointless or listError provider catalogs never schedule member pruning', () => {
  const now = Date.now();
  const served = new Map([
    ['endpointless', {
      models: new Set(['gpt-test']), modelsLower: new Set(['gpt-test']), on: new Set(['gpt-test']),
      ready: true, off: false, fetched: now, extra: new Set(['gpt-test']), extraLower: new Set(['gpt-test']),
      endpointUnavailable: true, listError: true,
    }],
    ['listerr', {
      models: new Set(['other']), modelsLower: new Set(['other']), on: new Set(['other']),
      ready: true, off: false, fetched: now, extra: new Set(), extraLower: new Set(),
      endpointUnavailable: false, listError: true,
    }],
    ['verified', {
      models: new Set(['other']), modelsLower: new Set(['other']), on: new Set(['other']),
      ready: true, off: false, fetched: now, extra: new Set(), extraLower: new Set(),
      endpointUnavailable: false, listError: false,
    }],
  ]);
  const group = { members: ['endpointless/gpt-test', 'listerr/gpt-test', 'verified/gpt-test'], unavailable: new Set() };
  const out = __test.staleMembers(group, served, now, 24 * 3600_000);
  assert.deepEqual(out.map(x => x.member), ['verified/gpt-test']);
});

test('availability changes are schedulable priority work', () => {
  const groups = ['auto/cold', 'auto/changed'].map(id => ({ cliId: id, members: ['a/m', 'b/m'] }));
  const cfg = withDefaults({ scheduler: { maxGroupsPerTick: 1 } });
  const now = Date.now();
  const ordered = __test.orderGroupCandidates(groups, {
    activity: new Map(), expiringProviders: new Set(), state: { groupSchedule: { checkedAt: {} } }, now, cfg,
    availabilityChanged: new Set(['auto/changed']),
  });
  assert.equal(ordered[0].cliId, 'auto/changed');
});

test('endpointless provider is marked unavailable without pruning or auto-on, then recovers into probe weight', async t => {
  const usageRows = [
    usageRow('a', 1), usageRow('a', 2), usageRow('a', 3),
    usageRow('b', 4, 200, 2 * 3600_000), usageRow('b', 5, 200, 2 * 3600_000), usageRow('b', 6, 200, 2 * 3600_000),
  ];
  const state = {
    decisions: {
      'auto/g': { at: oldIso(), members: [
        { member: 'a/m', available: true }, { member: 'b/m', available: true },
      ] },
    },
  };
  const fx = await fixture(t, {
    state,
    usageRows,
    providers: { providers: [{ id: 'b', models: ['m'] }] },
    catalog: [
      catalogProvider('a'),
      catalogProvider('b', { chat: '', responses: '', anthropic: '', gemini: '', decide: '', listError: 'model list failed' }),
    ],
  });
  await runOnce(fx.paths, state);
  const a = decision(state, 'a/m'), b = decision(state, 'b/m');
  assert.equal(a.state, 'healthy');
  assert.equal(b.state, 'unavailable');
  assert.equal(b.available, false);
  assert.match(b.reason, /unavailable:endpoint-unavailable/);
  assert.equal(b.weight, 1);
  assert.ok(b.evidence && b.evidence.availableReason === 'endpoint-unavailable');
  assert.equal(state.availability['auto/g']['b/m'].available, false);
  const calls = await fx.calls();
  assert.equal(calls.some(c => /models-=/.test(c)), false, 'must not prune temporary endpointless member');
  assert.equal(calls.some(c => /^provider (on|models b (all|none))/.test(c)), false, 'must not auto-on or toggle provider');
  assert.deepEqual(JSON.parse(await readFile(fx.paths.providers, 'utf8')), { providers: [{ id: 'b', models: ['m'] }] });

  // Catalog returns with old healthy history still in the 24h window: it must
  // start probing, not inherit high weight from pre-off successes.
  await writeFile(fx.paths.stateCache, JSON.stringify({ providers: { providers: [catalogProvider('a'), catalogProvider('b')] } }));
  const state2 = JSON.parse(await readFile(fx.paths.state, 'utf8'));
  await runOnce(fx.paths, state2);
  const b2 = decision(state2, 'b/m');
  assert.equal(b2.state, 'recovering');
  assert.equal(b2.weight, 2);
  assert.equal(b2.reason, 'recovering:availability');
  assert.equal(b2.evidence.recoverySuccessStreak, 0);
  assert.equal(state2.availability['auto/g']['b/m'].recovery, true);
  assert.equal((await fx.calls()).some(c => /models-=/.test(c)), false);
});

test('first deployment migrates old decisions available=false into recovery probe state', async t => {
  const old = oldIso();
  const state = {
    decisions: {
      'auto/g': { at: old, members: [
        { member: 'a/m', available: true }, { member: 'b/m', available: false },
      ] },
    },
  };
  const usageRows = [
    usageRow('a', 1), usageRow('a', 2), usageRow('a', 3),
    usageRow('b', 4, 200, 2 * 3600_000), usageRow('b', 5, 200, 2 * 3600_000), usageRow('b', 6, 200, 2 * 3600_000),
  ];
  const fx = await fixture(t, { state, usageRows, catalog: [catalogProvider('a'), catalogProvider('b')] });
  await runOnce(fx.paths, state);
  const b = decision(state, 'b/m');
  assert.equal(b.state, 'recovering');
  assert.equal(b.weight, 2);
  assert.equal(b.reason, 'recovering:availability');
  assert.equal(b.evidence.recoverySuccessStreak, 0);
});

test('new member with old usage history probes instead of inheriting three successes', async t => {
  const state = {
    decisions: {
      'auto/g': { at: oldIso(), members: [{ member: 'a/m', available: true }] },
    },
  };
  const usageRows = [
    usageRow('a', 1), usageRow('a', 2), usageRow('a', 3),
    usageRow('b', 4, 200, 2 * 3600_000), usageRow('b', 5, 200, 2 * 3600_000), usageRow('b', 6, 200, 2 * 3600_000),
  ];
  const fx = await fixture(t, { state, usageRows, catalog: [catalogProvider('a'), catalogProvider('b')] });
  await runOnce(fx.paths, state);
  const b = decision(state, 'b/m');
  assert.equal(b.state, 'probing');
  assert.equal(b.weight, 2);
  assert.equal(b.reason, 'probing:new-member');
});

test('manual provider off is unavailable, preserved, and never auto-enabled', async t => {
  const state = {
    decisions: { 'auto/g': { at: oldIso(), members: [{ member: 'a/m', available: true }, { member: 'b/m', available: true }] } },
  };
  const fx = await fixture(t, {
    state, usageRows: [usageRow('a', 1), usageRow('a', 2), usageRow('a', 3)],
    catalog: [catalogProvider('a'), catalogProvider('b', { off: true })],
  });
  await runOnce(fx.paths, state);
  const b = decision(state, 'b/m');
  assert.equal(b.state, 'unavailable');
  assert.equal(b.weight, 1);
  assert.match(b.reason, /provider-off/);
  assert.equal((await fx.calls()).some(c => c.startsWith('provider on')), false);
  assert.equal((await fx.calls()).some(c => c.includes('models-=')), false);
  assert.equal(state.availability['auto/g']['b/m'].available, false);

  const state2 = JSON.parse(await readFile(fx.paths.state, 'utf8'));
  await writeFile(fx.paths.stateCache, JSON.stringify({ providers: { providers: [catalogProvider('a'), catalogProvider('b')] } }));
  await runOnce(fx.paths, state2);
  const b2 = decision(state2, 'b/m');
  assert.equal(b2.state, 'recovering');
  assert.equal(b2.weight, 2);
  assert.equal((await fx.calls()).some(c => c.startsWith('provider on')), false);
});

test('catalog model exposure loss marks unavailable, keeps member, and recovers into probe', async t => {
  const state = {
    decisions: { 'auto/g': { at: oldIso(), members: [
      { member: 'a/m', available: true }, { member: 'b/m', available: true },
    ] } },
  };
  const fx = await fixture(t, {
    state, usageRows: [usageRow('a', 1), usageRow('a', 2), usageRow('a', 3)],
    catalog: [catalogProvider('a'), catalogProvider('b', { models: [{ id: 'other', on: true }] })],
  });
  await runOnce(fx.paths, state);
  const b = decision(state, 'b/m');
  assert.equal(b.state, 'unavailable');
  assert.equal(b.reason, 'unavailable:model-not-exposed');
  assert.equal(b.weight, 1);
  assert.equal(state.availability['auto/g']['b/m'].available, false);
  assert.equal((await fx.calls()).some(c => /models-=/.test(c)), false, 'first missing round only watches, never prunes');
  const state2 = JSON.parse(await readFile(fx.paths.state, 'utf8'));
  await writeFile(fx.paths.stateCache, JSON.stringify({ providers: { providers: [catalogProvider('a'), catalogProvider('b')] } }));
  await runOnce(fx.paths, state2);
  const b2 = decision(state2, 'b/m');
  assert.equal(b2.state, 'recovering');
  assert.equal(b2.weight, 2);
  assert.equal(b2.reason, 'recovering:availability');
});

test('missing-member discovery skips endpointless and listError catalogs', () => {
  const now = Date.now();
  const make = (extra) => ({
    models: new Set(['gpt-test']), modelsLower: new Set(['gpt-test']), on: new Set(['gpt-test']),
    ready: true, off: false, fetched: now, extra: new Set(), extraLower: new Set(),
    endpointUnavailable: false, listError: false, ...extra,
  });
  const served = new Map([
    ['broken', make({ endpointUnavailable: true, listError: true })],
    ['listerr', make({ listError: true })],
    ['good', make({})],
  ]);
  const out = __test.missingServedMembers({ members: ['base/gpt-test'] }, served, now);
  assert.deepEqual(out.map(x => x.member), ['good/gpt-test']);
});

test('availability pending keeps a group prioritized until its decisions are refreshed', () => {
  const groups = ['auto/cold', 'auto/stale'].map(id => ({ cliId: id, members: ['a/m', 'b/m'] }));
  const cfg = withDefaults({ scheduler: { maxGroupsPerTick: 1 } });
  const ordered = __test.orderGroupCandidates(groups, {
    activity: new Map(), expiringProviders: new Set(), state: { groupSchedule: { checkedAt: {} } }, now: Date.now(), cfg,
    availabilityChanged: new Set(), availabilityPending: new Set(['auto/stale']),
  });
  assert.equal(ordered[0].cliId, 'auto/stale');
});
