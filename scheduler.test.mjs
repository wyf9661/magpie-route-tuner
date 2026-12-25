import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathsOf, runOnce } from './tuner-core.mjs';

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
    esac ;;
  'group auto/bad'|'group auto/reject'|'group auto/pin')
    if test "$2" = auto/pin && test -f pinned; then
      printf 'routing order\\nstays turn\\nmodels 1 a/m  A\\n       2 b/m  B\\n'
    else
      printf 'routing weight\\nstays turn\\nmodels 1 b/m  B\\n       2 a/m  A\\n'
    fi ;;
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
  return { paths, calls: () => readFile(join(dir, 'calls'), 'utf8') };
}

const priority = () => ({ hardPriority: true, manual: [
  { providerId: 'a', usd: 3, expiresAt: new Date(Date.now() + 3600000).toISOString() },
] });

test('order errors are local; later order and weight groups still commit and report', async t => {
  const groups = ['bad', 'reject', 'unreadable', 'pin'].map(id => `Demo  auto/${id}  weight · stays turn b/m · a/m`);
  groups.push('Healthy  auto/good  smart c/m · d/m');
  const { paths, calls } = await fixture(t, groups, { expiring: priority() });
  const report = await runOnce(paths, {});
  const saved = JSON.parse(await readFile(paths.state, 'utf8'));
  assert.deepEqual(saved.lastReport, report);
  assert.equal(report.tuned, 1);
  assert.equal(report.overridden, 1);
  assert.deepEqual(report.failures, [
    { group: 'auto/bad', phase: 'order-readback' },
    { group: 'auto/reject', phase: 'order-write' },
    { group: 'auto/unreadable', phase: 'order-read' },
  ]);
  assert.equal(saved.applied['auto/good'].weights['c/m'], 8);
  assert.ok(saved.overrides['auto/bad']);
  assert.ok(saved.overrides['auto/pin']);
  const log = await calls();
  assert.doesNotMatch(log, /group set auto\/unreadable/);
  assert.match(log, /group set auto\/pin routing=order stays=turn models=a\/m,b\/m/);
});

test('a failed weight restoration keeps its override until a verified retry', async t => {
  const { paths } = await fixture(t, ['Recover  auto/bad  order · stays turn b/m → a/m']);
  const overrides = { 'auto/bad': { prevRouting: 'weight' } };
  const report = await runOnce(paths, { overrides: structuredClone(overrides) });
  const saved = JSON.parse(await readFile(paths.state, 'utf8'));
  assert.deepEqual(saved.overrides, overrides);
  assert.deepEqual(report.failures, [{ group: 'auto/bad', phase: 'weight-readback' }]);
  assert.equal(report.tuned, 0);
});

test('skip counters partition skipped groups and exclude failed applications', async t => {
  const { paths } = await fixture(t, [
    'Empty  auto/empty  weight no member ready',
    'Manual  group/hand  manual a/m · b/m',
    'Outside  auto/outside  weight a/m · b/m',
    'Single  auto/solo  weight a/m',
    'All  auto/all  weight x/m · x/n',
    'Mixed  auto/mixed  weight a/m · x/m',
    'Missing  auto/shrunk  weight a/m · b/m',
    'Bad  auto/reject  weight a/m · b/m',
  ], { onlyGroups: ['group/hand', 'auto/empty', 'auto/solo', 'auto/all', 'auto/mixed', 'auto/shrunk', 'auto/reject'],
    skipProviders: ['x'] });
  const report = await runOnce(paths, { applied: { 'auto/shrunk': { weights: { 'z/m': 8 } } } });
  assert.deepEqual(report.skipReasons, { empty: 1, manual: 1, outsideScope: 1, single: 1, excludedProvider: 2, incomplete: 1 });
  assert.equal(report.skipped, Object.values(report.skipReasons).reduce((sum, n) => sum + n, 0));
  assert.deepEqual(report.failures, [{ group: 'auto/reject', phase: 'weight-write' }]);
  assert.deepEqual(JSON.parse(await readFile(paths.state, 'utf8')).lastReport, report);
});

test('addMissing alone never authorizes pruning, and skipped providers are not pruned', async t => {
  const { paths, calls } = await fixture(t, ['Stale  auto/check  weight a/m · b/m'], { addMissing: true });
  const catalog = { providers: { providers: [
    { id: 'a', ready: true, fetched: new Date().toISOString(), models: [{ id: 'other', on: true }] },
  ] } };
  await writeFile(paths.stateCache, JSON.stringify(catalog));
  const previous = () => ({ staleWatch: { 'auto/check': { at: Date.now(), members: ['a/m'] } } });
  const first = await runOnce(paths, previous());
  assert.equal(first.pruned, 0);
  assert.doesNotMatch(await calls(), /models-=/);
  await writeFile(paths.config, JSON.stringify({ enabled: true, pruneStale: true, skipProviders: ['a'] }));
  assert.equal((await runOnce(paths, previous())).pruned, 0);
  assert.doesNotMatch(await calls(), /models-=/);
  await writeFile(paths.config, JSON.stringify({ enabled: true, pruneStale: true }));
  assert.equal((await runOnce(paths, previous())).pruned, 1);
  assert.match(await calls(), /models-=a\/m/);
});
