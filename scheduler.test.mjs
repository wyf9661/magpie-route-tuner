import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathsOf, reconcileManaged, runOnce } from './tuner-core.mjs';

// Only replace the external CLI. Exercise the real scheduler and persisted state.
async function fixture(t, groups, cfg = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'rt-scheduler-'));
  const paths = { ...pathsOf(dir), stateCache: join(dir, 'catalog.json') };
  const bin = join(dir, 'cli.sh');
  const previous = process.env.MAGPIE_BIN;
  t.after(async () => {
    if (previous === undefined) delete process.env.MAGPIE_BIN; else process.env.MAGPIE_BIN = previous;
    await rm(dir, { recursive: true, force: true });
  });
  await mkdir(paths.base);
  await writeFile(paths.config, JSON.stringify({ enabled: true, addMissing: false, pruneStale: false, ...cfg }));
  await writeFile(paths.providers, JSON.stringify({ providers: [] }));
  await writeFile(join(dir, 'groups'), groups.join('\n'));
  await writeFile(bin, `#!/bin/sh
cd "$(dirname "$0")" || exit 1
printf '%s\\n' "$*" >> calls
case "$1 $2" in
  'groups ') cat groups ;;
  'provider '*) exit 0 ;;
  'group set')
    case "$3" in
      auto/reject) exit 1 ;;
      auto/pin) : > pinned ;;
      auto/good) : > weighted ;;
      auto/conflict) : > conflicted ;;
      auto/mixed) : > mixed ;;
      auto/order-extra) : > ordered ;;
      auto/pending)
        if test -f stage1; then : > stage2; else : > stage1; fi ;;
    esac ;;
  'group auto/bad'|'group auto/reject'|'group auto/pin')
    if test "$2" = auto/pin && test -f pinned; then
      printf 'routing order\\nstays turn\\nmodels 1 a/m  A\\n       2 b/m  B\\n'
    else
      printf 'routing weight\\nstays turn\\nmodels 1 b/m  B\\n       2 a/m  A\\n'
    fi ;;
  'group auto/conflict')
    if test -f reverted || test -f conflicted; then
      printf 'routing weight\\nstays turn\\nmodels 1 a/m  A · weight 8\\n       2 b/m  B · weight 8\\n'
    else
      printf 'routing weight\\nstays turn\\nmodels 1 a/m  A · weight 1\\n       2 b/m  B · weight 1\\n'
    fi ;;
  'group auto/mixed')
    if test -f mixed; then
      printf 'routing weight\\nstays turn\\nmodels 1 a/m  A\\n       2 b/m  B · weight 8\\n'
    else
      printf 'routing smart\\nstays auto\\nmodels 1 a/m  A\\n       2 b/m  B\\n'
    fi ;;
  'group auto/order-extra')
    if test -f ordered; then
      printf 'routing order\\nstays turn\\nmodels 1 a/m  A\\n       2 b/m  B\\n       3 c/m  C\\n'
    else
      printf 'routing weight\\nstays turn\\nmodels 1 b/m  B\\n       2 c/m  C\\n       3 a/m  A\\n'
    fi ;;
  'group auto/patorder')
    printf 'routing weight\\nstays turn\\nmodels 1 a/m  A\\n       2 b/m  B\\n  patterns  a/*  1 model\\n' ;;
  'group auto/pending')
    if test -f pending-manual; then
      printf 'routing weight\\nstays turn\\nmodels 1 a/m  A · weight 10\\n       2 b/m  B · weight 10\\n'
    elif test -f stage2; then
      printf 'routing weight\\nstays turn\\nmodels 1 a/m  A · weight 32\\n       2 b/m  B · weight 32\\n'
    elif test -f stage1; then
      if test -f readback-failed; then
        printf 'routing weight\\nstays turn\\nmodels 1 a/m  A · weight 24\\n       2 b/m  B · weight 24\\n'
      else
        : > readback-failed
        exit 1
      fi
    else
      printf 'routing weight\\nstays turn\\nmodels 1 a/m  A · weight 8\\n       2 b/m  B · weight 8\\n'
    fi ;;
  'group auto/default') printf 'routing weight\\nstays turn\\nmodels 1 a/m  A · weight 7\\n       2 b/m  B · weight 8\\n' ;;
  'group auto/extra') printf 'routing weight\\nstays auto\\nmodels 1 a/m  A\\n       2 b/m  B\\n       3 c/m  C\\n' ;;
  'group auto/manual') printf 'routing manual\\nstays auto\\nmodels 1 a/m  A\\n       2 b/m  B\\n' ;;
  'group auto/stable-'*)
    printf 'routing weight\\nstays turn\\nmodels 1 a/m  A · weight 8\\n       2 b/m  B · weight 8\\n' ;;
  'group auto/good')
    if test -f weighted; then
      printf 'routing weight\\nstays turn\\nmodels 1 c/m  C · weight 8\\n       2 d/m  D · weight 8\\n'
    else
      printf 'routing smart\\nstays auto\\nmodels 1 c/m  C\\n       2 d/m  D\\n'
    fi ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  process.env.MAGPIE_BIN = bin;
  return { dir, paths, calls: () => readFile(join(dir, 'calls'), 'utf8') };
}

test('a failed group read or a manual change must never fall through to a write', async t => {
  const { paths, calls } = await fixture(t, [
    'Manual now  auto/manual  weight a/m · b/m',
    'Unreadable  auto/unreadable  weight a/m · b/m',
    'Healthy  auto/good  smart c/m · d/m',
  ]);
  const report = await runOnce(paths, {});
  const log = await calls();
  assert.doesNotMatch(log, /group set auto\/(manual|unreadable)/);
  assert.match(log, /group set auto\/good/);
  assert.equal(report.tuned, 1);
});

test('an extra live member or a live weight edit blocks a stale intent', async t => {
  const { paths, calls } = await fixture(t, [
    'Extra  auto/extra  weight a/m · b/m',
    'Edited  auto/default  weight · stays turn a/m · b/m',
  ]);
  const applied = { 'auto/default': { routing: 'weight', stays: 'turn', weights: { 'a/m': 8, 'b/m': 8 } } };
  const report = await runOnce(paths, { applied: structuredClone(applied) });
  assert.doesNotMatch(await calls(), /group set/);
  assert.deepEqual(report.failures.map(x => x.group), ['auto/extra', 'auto/default']);
  const saved = JSON.parse(await readFile(paths.state, 'utf8'));
  assert.deepEqual(saved.applied['auto/default'].weights, { 'a/m': 7, 'b/m': 8 });
  assert.equal(saved.applied['auto/extra'], undefined);
});

test('an applied/live conflict blocks one round, adopts live baseline, and re-evaluates next round', async t => {
  const { dir, paths, calls } = await fixture(t, ['Conflict  auto/conflict  weight · stays turn a/m · b/m']);
  const state = { applied: { 'auto/conflict': { routing: 'weight', stays: 'turn', weights: { 'a/m': 8, 'b/m': 8 } } } };
  const first = await runOnce(paths, state);
  assert.deepEqual(first.failures, [{ group: 'auto/conflict', phase: 'weight-conflict' }]);
  assert.doesNotMatch(await calls(), /group set auto\/conflict/);
  assert.deepEqual(state.applied['auto/conflict'].weights, { 'a/m': 1, 'b/m': 1 });
  const second = await runOnce(paths, state);
  assert.deepEqual(second.failures, []);
  assert.equal(second.tuned, 1);
  assert.match(await calls(), /group set auto\/conflict routing=weight stays=turn weight=a\/m=8,b\/m=8/);
  assert.deepEqual(state.applied['auto/conflict'].weights, { 'a/m': 8, 'b/m': 8 });
  await writeFile(join(dir, 'reverted'), '');
  const third = await runOnce(paths, state);
  assert.deepEqual(third.failures, []);
  assert.equal(third.unchanged, 1);
  assert.equal((await calls()).match(/group set auto\/conflict/g)?.length, 1);
});

test('a stale applied after an unrecorded write is adopted without rewriting', async t => {
  const { dir, paths, calls } = await fixture(t, ['Conflict  auto/conflict  weight · stays turn a/m · b/m']);
  await writeFile(join(dir, 'reverted'), '');
  const state = { applied: { 'auto/conflict': { routing: 'weight', stays: 'turn', weights: { 'a/m': 1, 'b/m': 1 } } } };
  const report = await runOnce(paths, state);
  assert.deepEqual(report.failures, []);
  assert.equal(report.unchanged, 1);
  assert.doesNotMatch(await calls(), /group set auto\/conflict/);
  assert.deepEqual(state.applied['auto/conflict'].weights, { 'a/m': 8, 'b/m': 8 });
});

test('hard priority orders the live full member list and reads back', async t => {
  const { paths, calls } = await fixture(t, ['Pin  auto/order-extra  weight · stays turn a/m · b/m'], { expiring: {
    hardPriority: true, manual: [{ providerId: 'a', usd: 3, expiresAt: new Date(Date.now() + 3600000).toISOString() }],
  } });
  const report = await runOnce(paths, {});
  assert.equal(report.overridden, 1);
  assert.deepEqual(report.failures, []);
  assert.match(await calls(), /group set auto\/order-extra routing=order stays=turn models=a\/m,b\/m,c\/m/);
});

test('hard priority skips pattern live groups without blocking other tuning', async t => {
  const { paths, calls } = await fixture(t, [
    'Pat  auto/patorder  weight · stays turn a/m · b/m',
    'Healthy  auto/good  smart c/m · d/m',
  ], { expiring: {
    hardPriority: true, manual: [{ providerId: 'a', usd: 3, expiresAt: new Date(Date.now() + 3600000).toISOString() }],
  } });
  const report = await runOnce(paths, {});
  assert.equal(report.overridden, 0);
  assert.equal(report.failures[0].group, 'auto/patorder');
  assert.equal(report.failures[0].phase, 'order-read');
  assert.doesNotMatch(await calls(), /group set auto\/patorder/);
  assert.match(await calls(), /group set auto\/good/);
});

test('skipProviders excludes only skipped members, not mixed groups', async t => {
  const { paths, calls } = await fixture(t, ['Mixed  auto/mixed  smart a/m · b/m'], { skipProviders: ['a'] });
  const report = await runOnce(paths, {});
  assert.equal(report.tuned, 1);
  assert.equal(report.skipReasons.excludedProvider, 0);
  assert.match(await calls(), /group set auto\/mixed routing=weight stays=turn weight=b\/m=8/);
  assert.doesNotMatch(await calls(), /weight=a\/m/);
});

test('skipProviders skips a group only when every member is skipped', async t => {
  const { paths, calls } = await fixture(t, ['Mixed  auto/mixed  smart a/m · b/m'], { skipProviders: ['a', 'b'] });
  const report = await runOnce(paths, {});
  assert.equal(report.skipReasons.excludedProvider, 1);
  assert.doesNotMatch(await calls(), /group set/);
});

test('managed groups and patterns do not write after an inconclusive read', async t => {
  const { paths, calls } = await fixture(t, []);
  const report = await reconcileManaged(paths, { manage: { groups: {
    'auto/unreadable': { models: ['a/m', 'b/m'] },
  }, patterns: { 'auto/unreadable': ['b/*'] } } }, () => {});
  assert.equal(report.groups, 0);
  assert.equal(report.patterns, 0);
  assert.doesNotMatch(await calls(), /group (add|set)/);
});

test('steady census preserves 43 unchanged groups without any group write', async t => {
  const stable = Array.from({ length: 43 }, (_, i) => `auto/stable-${i}`);
  const summaries = stable.map(id => `Stable  ${id}  weight · stays turn a/m · b/m`);
  const other = Array.from({ length: 46 }, (_, i) => `Manual  group/hand-${i}  manual a/m · b/m${i >= 13 ? ' · c/m' : ''}`);
  const { paths, calls } = await fixture(t, [...summaries, ...other]);
  const state = { rates: Object.fromEntries(['a','b','c','d'].map(p => [p, { rate: 1, at: new Date().toISOString() }])),
    applied: Object.fromEntries(stable.map(id => [id, { routing: 'weight', stays: 'turn', weights: { 'a/m': 8, 'b/m': 8 } }])) };
  assert.equal([...summaries, ...other].reduce((sum, line) => sum + (line.match(/ [a-d]\/m/g)?.length ?? 0), 0), 211);
  const report = await runOnce(paths, state);
  assert.equal(report.groups, 89);
  assert.equal(report.unchanged, 43);
  assert.equal(report.skipReasons.manual, 46);
  assert.equal(report.failures.length, 0);
  const commands = (await calls()).trim().split('\n');
  assert.equal(commands.length, 44);
  assert.doesNotMatch(commands.join('\n'), /group set/);
});

test('a readback mismatch does not commit applied or clear the recovery record', async t => {
  const { paths, calls } = await fixture(t, ['Restore  auto/bad  weight · stays turn b/m · a/m']);
  const overrides = { 'auto/bad': { prevRouting: 'weight' } };
  const report = await runOnce(paths, { overrides: structuredClone(overrides) });
  assert.match(await calls(), /group set auto\/bad/);
  assert.deepEqual(report.failures, [{ group: 'auto/bad', phase: 'weight-readback' }]);
  const saved = JSON.parse(await readFile(paths.state, 'utf8'));
  assert.deepEqual(saved.overrides, overrides);
  assert.deepEqual(saved.applied, {});
});

async function healthyUsage(paths) {
  const now = Date.now();
  const rows = [];
  for (const provider of ['a', 'b']) {
    for (let i = 0; i < 3; i++) {
      rows.push({
        t: new Date(now - i * 1000).toISOString(), route_id: `${provider}${i}`,
        provider, model: 'm', status: 200, in: 100, out: 100,
        ttft_ms: 100, first_text_ms: 100, ms: 200,
      });
    }
  }
  await writeFile(paths.usage, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
}

const writeConfig = (paths, cfg = {}) => writeFile(paths.config, JSON.stringify({
  enabled: true, addMissing: false, pruneStale: false, ...cfg,
}));

test('a transient readback failure records intended weights and adopts matching live state', async t => {
  const { paths, calls } = await fixture(t, ['Pending  auto/pending  weight · stays turn a/m · b/m'], { maxRatio: 3 });
  await healthyUsage(paths);
  const state = { applied: { 'auto/pending': { routing: 'weight', stays: 'turn', weights: { 'a/m': 8, 'b/m': 8 } } } };
  const first = await runOnce(paths, state);
  assert.deepEqual(first.failures, [{ group: 'auto/pending', phase: 'weight-readback' }]);
  assert.deepEqual(state.applied['auto/pending'].weights, { 'a/m': 8, 'b/m': 8 });
  assert.deepEqual(state.pendingWeights?.['auto/pending']?.weights, { 'a/m': 24, 'b/m': 24 });
  assert.match(await calls(), /weight=a\/m=24,b\/m=24/);

  await writeConfig(paths, { maxRatio: 4 });
  const second = await runOnce(paths, state);
  assert.deepEqual(second.failures, []);
  assert.equal(second.tuned, 1);
  assert.deepEqual(state.applied['auto/pending'].weights, { 'a/m': 32, 'b/m': 32 });
  assert.equal(state.pendingWeights?.['auto/pending'], undefined);
  const log = await calls();
  assert.match(log, /weight=a\/m=24,b\/m=24/);
  assert.match(log, /weight=a\/m=32,b\/m=32/);
});

test('when live differs from a pending write, block only that round and re-evaluate later', async t => {
  const { dir, paths, calls } = await fixture(t, ['Pending  auto/pending  weight · stays turn a/m · b/m'], { maxRatio: 3 });
  await healthyUsage(paths);
  const state = { applied: { 'auto/pending': { routing: 'weight', stays: 'turn', weights: { 'a/m': 8, 'b/m': 8 } } } };
  const first = await runOnce(paths, state);
  assert.deepEqual(first.failures, [{ group: 'auto/pending', phase: 'weight-readback' }]);
  assert.deepEqual(state.pendingWeights?.['auto/pending']?.weights, { 'a/m': 24, 'b/m': 24 });

  await writeFile(join(dir, 'pending-manual'), '');
  const second = await runOnce(paths, state);
  assert.deepEqual(second.failures, [{ group: 'auto/pending', phase: 'weight-conflict' }]);
  assert.deepEqual(state.applied['auto/pending'].weights, { 'a/m': 10, 'b/m': 10 });
  assert.equal(state.pendingWeights?.['auto/pending'], undefined);
  assert.equal((await calls()).match(/group set auto\/pending/g)?.length, 1);

  await rm(join(dir, 'pending-manual'));
  const third = await runOnce(paths, state);
  assert.deepEqual(third.failures, []);
  assert.equal(third.unchanged, 1);
  assert.deepEqual(state.applied['auto/pending'].weights, { 'a/m': 24, 'b/m': 24 });
  assert.equal((await calls()).match(/group set auto\/pending/g)?.length, 1);
});

test('dry run leaves the input state and group configuration untouched', async t => {
  const { paths, calls } = await fixture(t, ['Healthy  auto/good  smart c/m · d/m'], { dryRun: true });
  const state = {};
  assert.equal((await runOnce(paths, state)).tuned, 1);
  assert.deepEqual(state, {});
  await assert.rejects(readFile(paths.state), { code: 'ENOENT' });
  assert.doesNotMatch(await calls(), /group set/);
});
