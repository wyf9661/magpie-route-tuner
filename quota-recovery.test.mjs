import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRunBudget, pathsOf, reconcileTempQuotaPause, runOnce, withDefaults } from './tuner-core.mjs';

const pause = (saved = {}) => ({
  at: new Date().toISOString(), available: 0, stopUsd: 0.09508815268817201,
  saved, edited: 'paused',
});
const quota = (provider = 'igrok', display = '$14.2203', at = Date.now(), reset = Date.now() + 3600_000) => ({
  at: new Date(at).toISOString(), quota: { provider, balance: '$100', windows: [
    { name: '临时额度', display, resetsAt: new Date(reset).toISOString() },
  ] },
});

// Replace only the external CLI; exercise the real quota reader, tick and saves.
async function fixture(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'rt-quota-recovery-'));
  const paths = { ...pathsOf(dir), stateCache: join(dir, 'catalog.json') };
  const bin = join(dir, 'magpie');
  const callPath = join(dir, 'calls.jsonl');
  const previous = process.env.MAGPIE_BIN;
  t.after(async () => {
    if (previous === undefined) delete process.env.MAGPIE_BIN;
    else process.env.MAGPIE_BIN = previous;
    await rm(dir, { recursive: true, force: true });
  });
  await mkdir(paths.base);
  await mkdir(join(dir, 'newapi-checkin'));
  const state = options.state ?? { tempQuotaPaused: { igrok: pause(options.saved) } };
  await writeFile(paths.state, JSON.stringify(state));
  await writeFile(paths.config, JSON.stringify({
    enabled: true, addMissing: false, pruneStale: false, ...options.config,
  }));
  await writeFile(paths.accounts, JSON.stringify({ accounts: [] }));
  await writeFile(paths.providers, JSON.stringify({ providers: options.providers ?? [
    { id: 'igrok', noModels: true, edited: 'paused' }, { id: 'b' },
  ] }));
  if (options.quotas === undefined) await writeFile(paths.quotas, JSON.stringify({ 'igrok/user': quota() }));
  else if (options.quotas !== null) await writeFile(paths.quotas, JSON.stringify(options.quotas));
  const groups = options.groups ?? 'Quota  auto/quota  weight · stays turn igrok/m · b/m';
  await writeFile(bin, `#!${process.execPath}
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(callPath)}, JSON.stringify(args) + '\\n');
const groupsMode = ${JSON.stringify(groups)};
if (args[0] === 'groups') {
  if (groupsMode === 'failure') process.exit(1);
  if (groupsMode === 'timeout') setTimeout(() => {}, 10000);
  else console.log(groupsMode);
} else if (args[0] === 'provider' && args[1] === 'models') {
  const mode = ${JSON.stringify(options.restoreMode ?? '')};
  if (mode === 'fail') process.exit(1);
  const file = ${JSON.stringify(paths.providers)};
  const doc = JSON.parse(readFileSync(file, 'utf8'));
  const p = doc.providers.find(p => p.id === args[2]);
  if (!p) process.exit(1);
  if (mode === 'drop') doc.providers = doc.providers.filter(candidate => candidate !== p);
  else if (args[3] === 'none') p.noModels = true;
  else {
    delete p.noModels;
    if (args[3] === 'all') delete p.models;
    else p.models = args.slice(3);
  }
  writeFileSync(file, JSON.stringify(doc));
} else if (args[0] === 'provider' && args.length === 2) {
  console.log('Provider · 1x');
} else if (args[0] === 'group' && args.length === 2) {
  console.log('routing weight\\nstays turn\\nmodels 1 igrok/m  I · weight 2\\n       2 b/m  B · weight 2');
} else process.exit(1);
`, { mode: 0o700 });
  process.env.MAGPIE_BIN = bin;
  const calls = () => {
    try { return readFileSync(callPath, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse); }
    catch (err) { if (err.code === 'ENOENT') return []; throw err; }
  };
  return { paths, state, calls, callPath };
}
const restores = calls => calls.filter(a => a[0] === 'provider' && a[1] === 'models' && a[3] !== 'none');
const providerDoc = async paths => JSON.parse(await readFile(paths.providers, 'utf8'));
const closedGroupBudget = canSpendMs => ({
  enabled: true, canSpendMs, canSpend: () => false,
  remainingMs: () => 50_000, estimateMs: () => 20_000,
});

test('quota recovery uses available command budget without reserving three group operations', async t => {
  const fx = await fixture(t, { saved: { models: ['m1', 'm2'] } });
  const cfg = withDefaults({ scheduler: {
    budgetMs: 2000, budgetMarginMs: 0, rateReadEstimateMs: 100,
    groupReadEstimateMs: 2000, groupWriteReserveCount: 3,
  } });
  const result = await reconcileTempQuotaPause(fx.paths, cfg, fx.state, [], () => {}, undefined, createRunBudget(cfg));
  assert.deepEqual(result.resumed, ['igrok']);
  assert.equal(result.deferred, 0);
  assert.deepEqual(restores(fx.calls()), [['provider', 'models', 'igrok', 'm1', 'm2']]);
  assert.equal((await providerDoc(fx.paths)).providers[0].noModels, undefined);
  assert.deepEqual((await providerDoc(fx.paths)).providers[0].models, ['m1', 'm2']);
  assert.deepEqual(JSON.parse(await readFile(fx.paths.state, 'utf8')).tempQuotaPaused, {});
});

test('known quota recovery precedes census and rate queries that would consume the remaining tick budget', async t => {
  const fx = await fixture(t);
  const budget = closedGroupBudget(() => !fx.calls().some(a => a[0] === 'provider' && a.length === 2));
  await runOnce(fx.paths, fx.state, { budget });
  const commands = fx.calls();
  const resumeAt = commands.findIndex(a => a[0] === 'provider' && a[1] === 'models');
  const groupsAt = commands.findIndex(a => a[0] === 'groups');
  const rateAt = commands.findIndex(a => a[0] === 'provider' && a.length === 2);
  assert.equal(resumeAt, 0);
  assert.ok(groupsAt > resumeAt && rateAt > groupsAt, 'recover before the census and before rate reads');
  assert.deepEqual(restores(commands), [['provider', 'models', 'igrok', 'all']]);
  assert.equal((await providerDoc(fx.paths)).providers[0].noModels, undefined);
  assert.equal(fx.state.tempQuotaPaused.igrok, undefined);
});

test('a genuinely exhausted tick budget still defers recovery and preserves ownership', async t => {
  const fx = await fixture(t);
  const original = structuredClone(fx.state.tempQuotaPaused);
  const cfg = withDefaults({ scheduler: { budgetMs: 1000 } });
  const budget = createRunBudget(cfg, performance.now() - 10_000);
  const result = await reconcileTempQuotaPause(fx.paths, cfg, fx.state, [], () => {}, undefined, budget);
  assert.equal(result.deferred, 1);
  assert.deepEqual(result.resumed, []);
  assert.deepEqual(fx.state.tempQuotaPaused, original);
  assert.deepEqual(fx.calls(), []);
});

test('stale, expired, missing or insufficient temporary credit never restores models using permanent balance', async t => {
  const now = Date.now();
  for (const [name, quotas] of [
    ['stale', { 'igrok/user': quota('igrok', '$14.2203', now - 2 * 3600_000) }],
    ['expired', { 'igrok/user': quota('igrok', '$14.2203', now, now - 1000) }],
    ['missing', {}],
    ['missing-file', null],
    ['insufficient', { 'igrok/user': quota('igrok', '$0.01') }],
  ]) await t.test(name, async t => {
    const fx = await fixture(t, { quotas });
    await runOnce(fx.paths, fx.state);
    assert.deepEqual(restores(fx.calls()), []);
    assert.equal((await providerDoc(fx.paths)).providers[0].noModels, true);
    assert.ok(fx.state.tempQuotaPaused.igrok);
  });
});

test('manual off and unowned usage-only providers are never restored', async t => {
  const fx = await fixture(t, {
    providers: [{ id: 'igrok', off: true, noModels: true }, { id: 'manual', noModels: true }, { id: 'b' }],
    quotas: { 'igrok/user': quota(), 'manual/user': quota('manual') },
  });
  await runOnce(fx.paths, fx.state);
  assert.deepEqual(restores(fx.calls()), []);
  const providers = (await providerDoc(fx.paths)).providers;
  assert.equal(providers[0].off, true);
  assert.equal(providers[0].noModels, true);
  assert.equal(providers[1].noModels, true);
});

test('unknown one-call cost is not released by the priority pass before invalid logs are read', async t => {
  const fx = await fixture(t, { state: { tempQuotaPaused: { igrok: { ...pause(), costUnknown: true } } } });
  await writeFile(fx.paths.usage, '{invalid}\n');
  await runOnce(fx.paths, fx.state);
  assert.deepEqual(restores(fx.calls()), []);
  assert.equal(fx.state.tempQuotaPaused.igrok.costUnknown, true);
  assert.equal((await providerDoc(fx.paths)).providers[0].noModels, true);
});

test('a failed recovery is attempted once per tick and retains the saved selection', async t => {
  const fx = await fixture(t, { restoreMode: 'fail', saved: { models: ['m1'] } });
  await runOnce(fx.paths, fx.state);
  assert.equal(restores(fx.calls()).length, 1);
  assert.deepEqual(fx.state.tempQuotaPaused.igrok.saved, { models: ['m1'] });
  assert.equal((await providerDoc(fx.paths)).providers[0].noModels, true);
});

test('fresh recovered owned pause is restored before groups errors or times out', async t => {
  for (const [groups, config, expected] of [
    ['failure', {}, /magpie groups: exit 1/],
    ['timeout', { scheduler: { groupsTimeoutMs: 1000 } }, /magpie groups: timeout/],
  ]) await t.test(groups, async t => {
    const fx = await fixture(t, { groups, config });
    await assert.rejects(runOnce(fx.paths, fx.state), expected);
    const commands = fx.calls();
    assert.deepEqual(commands[0], ['provider', 'models', 'igrok', 'all']);
    assert.equal(commands[1]?.[0], 'groups');
    assert.deepEqual(restores(commands), [['provider', 'models', 'igrok', 'all']]);
    assert.equal((await providerDoc(fx.paths)).providers[0].noModels, undefined);
    assert.equal(fx.state.tempQuotaPaused.igrok, undefined);
    assert.deepEqual(JSON.parse(await readFile(fx.paths.state, 'utf8')).tempQuotaPaused, {});
  });
});

test('an empty census still restores a fresh owned pause', async t => {
  const fx = await fixture(t, { groups: '' });
  assert.equal(await runOnce(fx.paths, fx.state), 'no-groups');
  assert.deepEqual(restores(fx.calls()), [['provider', 'models', 'igrok', 'all']]);
  assert.equal((await providerDoc(fx.paths)).providers[0].noModels, undefined);
  assert.equal(fx.state.tempQuotaPaused.igrok, undefined);
  assert.deepEqual(JSON.parse(await readFile(fx.paths.state, 'utf8')).tempQuotaPaused, {});
});

test('new pauses still require a successful census', async t => {
  for (const groups of ['failure', '']) await t.test(groups || 'empty', async t => {
    const fx = await fixture(t, {
      groups, state: {},
      providers: [{ id: 'low', models: ['m1'], edited: 'e0' }, { id: 'b' }],
      quotas: { 'low/user': quota('low', '$0.00') },
    });
    if (groups === 'failure') await assert.rejects(runOnce(fx.paths, fx.state), /magpie groups: exit 1/);
    else assert.equal(await runOnce(fx.paths, fx.state), 'no-groups');
    assert.deepEqual(fx.calls(), [['groups']]);
    assert.equal(fx.state.tempQuotaPaused, undefined);
    const provider = (await providerDoc(fx.paths)).providers[0];
    assert.equal(provider.noModels, undefined);
    assert.deepEqual(provider.models, ['m1']);
  });
});

test('stale or missing quota is not restored even when groups fails or times out', async t => {
  const now = Date.now();
  const cases = [
    ['stale', 'failure', { 'igrok/user': quota('igrok', '$14.2203', now - 2 * 3600_000) }],
    ['missing', 'timeout', null],
  ];
  for (const [name, groups, quotas] of cases) await t.test(`${name}/${groups}`, async t => {
    const fx = await fixture(t, {
      groups, quotas,
      config: groups === 'timeout' ? { scheduler: { groupsTimeoutMs: 1000 } } : {},
    });
    const saved = await readFile(fx.paths.state, 'utf8');
    const original = structuredClone(fx.state.tempQuotaPaused);
    if (groups === 'failure') await assert.rejects(runOnce(fx.paths, fx.state), /magpie groups: exit 1/);
    else await assert.rejects(runOnce(fx.paths, fx.state), /magpie groups: timeout/);
    assert.deepEqual(fx.calls(), [['groups']]);
    assert.deepEqual(fx.state.tempQuotaPaused, original);
    assert.equal(await readFile(fx.paths.state, 'utf8'), saved);
    assert.equal((await providerDoc(fx.paths)).providers[0].noModels, true);
  });
});

test('resume-only recovery never overwrites manual model selection or off state', async t => {
  for (const [name, providers] of [
    ['noModels removed', [{ id: 'igrok', models: ['manual'], edited: 'manual' }, { id: 'b' }]],
    ['off', [{ id: 'igrok', off: true, noModels: true, edited: 'manual' }, { id: 'b' }]],
  ]) await t.test(name, async t => {
    const fx = await fixture(t, { groups: 'failure', providers });
    const original = structuredClone(fx.state.tempQuotaPaused);
    await assert.rejects(runOnce(fx.paths, fx.state), /magpie groups: exit 1/);
    assert.deepEqual(restores(fx.calls()), []);
    const provider = (await providerDoc(fx.paths)).providers[0];
    if (name === 'off') {
      assert.deepEqual(fx.state.tempQuotaPaused, original);
      assert.equal(provider.off, true);
      assert.equal(provider.noModels, true);
    } else {
      assert.deepEqual(fx.state.tempQuotaPaused, {});
      assert.equal(provider.noModels, undefined);
      assert.deepEqual(provider.models, ['manual']);
    }
  });
});

test('resume-only clears a costUnknown pause when provider was already restored before census', async t => {
  const fx = await fixture(t, {
    groups: 'failure',
    providers: [{ id: 'igrok', models: ['manual'], edited: 'manual' }, { id: 'b' }],
    state: { tempQuotaPaused: { igrok: { ...pause(), costUnknown: true } } },
    quotas: null,
  });
  await assert.rejects(runOnce(fx.paths, fx.state), /magpie groups: exit 1/);
  assert.deepEqual(fx.state.tempQuotaPaused, {});
  assert.deepEqual(restores(fx.calls()), []);
  const provider = (await providerDoc(fx.paths)).providers[0];
  assert.equal(provider.noModels, undefined);
  assert.deepEqual(provider.models, ['manual']);
});

test('resume-only preserves an unrecovered missing-provider pause before census', async t => {
  const fx = await fixture(t, {
    groups: 'failure',
    providers: [{ id: 'igrok', models: ['manual'], edited: 'manual' }, { id: 'b' }],
    state: { tempQuotaPaused: { igrok: { ...pause(), missingRounds: 1 } } },
    quotas: { 'igrok/user': quota('igrok', '$0.00') },
  });
  const original = structuredClone(fx.state.tempQuotaPaused);
  await assert.rejects(runOnce(fx.paths, fx.state), /magpie groups: exit 1/);
  assert.deepEqual(fx.state.tempQuotaPaused, original);
  assert.deepEqual(restores(fx.calls()), []);
  const provider = (await providerDoc(fx.paths)).providers[0];
  assert.equal(provider.noModels, undefined);
  assert.deepEqual(provider.models, ['manual']);
});

test('resume-only clearing a restored pause prevents same-tick repause', async t => {
  const fx = await fixture(t, {
    providers: [{ id: 'igrok', models: ['manual'], edited: 'manual' }, { id: 'b' }],
    state: { tempQuotaPaused: { igrok: pause() } },
    quotas: { 'igrok/user': quota('igrok', '$0.00') },
  });
  const handledResumes = new Set();
  const cfg = withDefaults(null);
  await reconcileTempQuotaPause(fx.paths, cfg, fx.state, [], () => {}, [], undefined,
    { resumeOnly: true, handledResumes });
  assert.deepEqual(fx.state.tempQuotaPaused, {});
  const expiring = [{ providerId: 'igrok', tempQuota: true, available: 0, costKnown: true, stopUsd: 0.1 }];
  await reconcileTempQuotaPause(fx.paths, cfg, fx.state, expiring, () => {}, ['igrok'], undefined,
    { handledResumes });
  const noneCalls = fx.calls().filter(a => a[0] === 'provider' && a[1] === 'models' && a[3] === 'none');
  assert.deepEqual(noneCalls, []);
  const provider = (await providerDoc(fx.paths)).providers[0];
  assert.equal(provider.noModels, undefined);
  assert.deepEqual(provider.models, ['manual']);
});

test('resume-only pass with empty knownProviders only restores visible owned pauses with fresh quota', async t => {
  const fx = await fixture(t, {
    providers: [
      { id: 'igrok', noModels: true, edited: 'paused' },
      { id: 'manual', noModels: true, edited: 'manual' },
      { id: 'disabled', off: true, noModels: true, edited: 'off' },
      { id: 'b' },
    ],
    state: { tempQuotaPaused: {
      igrok: pause({ models: ['m1'] }),
      missing: pause(),
      disabled: pause(),
    } },
    quotas: { 'igrok/user': quota(), 'manual/user': quota('manual'), 'missing/user': quota('missing'), 'disabled/user': quota('disabled') },
  });
  const result = await reconcileTempQuotaPause(fx.paths, withDefaults(null), fx.state, [], () => {}, [], undefined,
    { resumeOnly: true });
  assert.deepEqual(result, { paused: [], resumed: ['igrok'], deferred: 0 });
  assert.deepEqual(restores(fx.calls()), [['provider', 'models', 'igrok', 'm1']]);
  const providers = Object.fromEntries((await providerDoc(fx.paths)).providers.map(p => [p.id, p]));
  assert.equal(providers.igrok.noModels, undefined);
  assert.deepEqual(providers.igrok.models, ['m1']);
  assert.equal(providers.manual.noModels, true);
  assert.equal(providers.missing, undefined);
  assert.equal(providers.disabled.off, true);
  assert.equal(providers.disabled.noModels, true);
  assert.equal(fx.state.tempQuotaPaused.igrok, undefined);
  assert.equal(fx.state.tempQuotaPaused.missing.missingRounds, undefined);
  assert.ok(fx.state.tempQuotaPaused.disabled);
});

test('a missing provider is counted once per tick, not once per quota pass', async t => {
  const fx = await fixture(t, { providers: [{ id: 'b' }] });
  await runOnce(fx.paths, fx.state);
  assert.equal(fx.state.tempQuotaPaused.igrok.missingRounds, 1);
  assert.deepEqual(restores(fx.calls()), []);
});

test('dry run predicts recovery without editing provider, disk state or input state', async t => {
  const fx = await fixture(t, { config: { dryRun: true } });
  const before = structuredClone(fx.state);
  const saved = await readFile(fx.paths.state, 'utf8');
  await runOnce(fx.paths, fx.state);
  assert.deepEqual(fx.state, before);
  assert.equal(await readFile(fx.paths.state, 'utf8'), saved);
  assert.equal((await providerDoc(fx.paths)).providers[0].noModels, true);
  assert.deepEqual(restores(fx.calls()), []);
});

test('multiple recovered providers remain bounded and resume on subsequent ticks', async t => {
  const fx = await fixture(t, {
    providers: [{ id: 'igrok', noModels: true }, { id: 'other', noModels: true }, { id: 'b' }],
    state: { tempQuotaPaused: { igrok: pause(), other: pause() } },
    quotas: { 'igrok/user': quota(), 'other/user': quota('other') },
  });
  const budget = closedGroupBudget(() => restores(fx.calls()).length < 1);
  await runOnce(fx.paths, fx.state, { budget });
  assert.deepEqual(restores(fx.calls()), [['provider', 'models', 'igrok', 'all']]);
  assert.equal(fx.state.tempQuotaPaused.igrok, undefined);
  assert.ok(fx.state.tempQuotaPaused.other);
  await writeFile(fx.callPath, '');
  await runOnce(fx.paths, fx.state, { budget });
  assert.deepEqual(restores(fx.calls()), [['provider', 'models', 'other', 'all']]);
  assert.deepEqual(fx.state.tempQuotaPaused, {});
});
