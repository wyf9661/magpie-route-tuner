import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseTempQuotaDisplay, loadExpiring, pathsOf, withDefaults, estimateCallCost } from './tuner-core.mjs';
import { scoreGroup } from './scoring.mjs';

test('parseTempQuotaDisplay: 两种 display 格式', () => {
  assert.deepEqual(parseTempQuotaDisplay('$4.0118'), { available: 4.0118, expiring: 4.0118 });
  assert.deepEqual(parseTempQuotaDisplay('$10.79 · 近期到期 $4.01'), { available: 10.79, expiring: 4.01 });
  assert.equal(parseTempQuotaDisplay('未确认'), null);
  assert.equal(parseTempQuotaDisplay(''), null);
});

test('loadExpiring: quotas.json 临时额度窗口（nativeProvider 站）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rt-'));
  await mkdir(join(dir, 'route-tuner'), { recursive: true });
  await mkdir(join(dir, 'newapi-checkin'), { recursive: true });
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  const quotas = {
    'igrok/igrok.lvyrix.com · 95': { at: iso(now), quota: { provider: 'igrok', windows: [
      { name: '临时额度', display: '$4.0118', resetsAt: iso(now + 12 * 3600_000) },
      { name: '模型', display: '9 个' },
    ] } },
    'expired/x': { at: iso(now), quota: { provider: 'expired', windows: [
      { name: '临时额度', display: '$5', resetsAt: iso(now - 3600_000) },
    ] } },
    'stale/y': { at: iso(now - 3 * 3600_000), quota: { provider: 'stale', windows: [
      { name: '临时额度', display: '$5', resetsAt: iso(now + 12 * 3600_000) },
    ] } },
  };
  await writeFile(join(dir, 'quotas.json'), JSON.stringify(quotas));
  await writeFile(join(dir, 'newapi-checkin', 'state.json'), JSON.stringify({ accounts: {} }));
  const out = await loadExpiring(pathsOf(dir), withDefaults(null));
  const igrok = out.find((e) => e.providerId === 'igrok');
  assert.ok(igrok, 'igrok 应在 expiring 里');
  assert.equal(igrok.available, 4.0118);
  assert.ok(igrok.expiresAt > now);
  assert.ok(!out.find((e) => e.providerId === 'expired'), '已过期的应跳过');
  assert.ok(!out.find((e) => e.providerId === 'stale'), 'quotas 行超 60 分钟应跳过');
});

const baseCfg = {
  minWeight: 8, maxRatio: 3, restingWeight: 4, gamma: 0.6, priorSamples: 4,
  balanceScale: 0.35, balanceMinFactor: 0.6, balanceMaxFactor: 1.4, lowBalanceUsd: 1,
  warmupSuccesses: 3, warmupMaxRatio: 2,
  exponents: { quality: 1, balance: 1, price: 1 },
  metrics: { minSamples: 5, weights: { ttft: 0, firstText: 0, duration: 0, endToEnd: 0, speed: 0 } },
  health: { minSamples: 5, minSuccessRate: 0.75, failureStreak: 3 },
  feedback: { enabled: false, minSamples: 40, strength: 0.3 },
  expiring: { minUsd: 0.3, stopUsd: 0.3, boostHours: 24, boost: 2 },
  secondaryMax: 1.25,
};

test('scoreGroup: 临时额度见底 → 成员压到 minWeight，富的不压', () => {
  const good = { n: 100, ok: 100, calls: 100, okCount: 100, samples: [], failures: 0 };
  const now = Date.now();
  const expiring = [
    { providerId: 'depleted', available: 0.1, usd: 0.1, expiresAt: now + 12 * 3600_000 },
    { providerId: 'rich', available: 5, usd: 5, expiresAt: now + 12 * 3600_000 },
  ];
  const group = { members: ['depleted/model', 'rich/model'], unavailable: new Set() };
  const rows = scoreGroup(group, {
    usage: new Map([['depleted/model', good], ['rich/model', good]]),
    balances: new Map([['depleted', 10], ['rich', 10]]),
    credits: new Map(), rates: new Map(), expiring, cfg: baseCfg,
    shares: { eligible: true, total: 0, counts: new Map() },
  });
  const dep = rows.find((r) => r.pid === 'depleted');
  const rich = rows.find((r) => r.pid === 'rich');
  assert.ok(dep.weight <= baseCfg.minWeight, `depleted 应压到 minWeight，got ${dep.weight}`);
  assert.ok(rich.weight > baseCfg.minWeight, `rich 不应被压，got ${rich.weight}`);
});

test('scoreGroup: stopUsd=0 关闭停调（见底也不压）', () => {
  const good = { n: 100, ok: 100, calls: 100, okCount: 100, samples: [], failures: 0 };
  const now = Date.now();
  const cfg = { ...baseCfg, expiring: { ...baseCfg.expiring, stopUsd: 0 } };
  const expiring = [{ providerId: 'depleted', available: 0.05, usd: 0.05, expiresAt: now + 12 * 3600_000 }];
  const group = { members: ['depleted/model'], unavailable: new Set() };
  const rows = scoreGroup(group, {
    usage: new Map([['depleted/model', good]]), balances: new Map([['depleted', 10]]),
    credits: new Map(), rates: new Map(), expiring, cfg,
    shares: { eligible: true, total: 0, counts: new Map() },
  });
  // 单成员组没有对比基线，但 stopUsd=0 时 depletedTemp 为空 → 不因临时额度被压
  const dep = rows.find((r) => r.pid === 'depleted');
  assert.ok(dep.weight >= baseCfg.minWeight);
});

test('estimateCallCost: token 均量 × 倍率 / quotaPerUsd，非 200 不计', () => {
  const rows = [
    { provider: 'igrok', status: 200, in: 717, out: 3798, cache_read: 343040, cache_write: 0 },
    { provider: 'igrok', status: 200, in: 100, out: 200, cache_read: 0, cache_write: 0 },
    { provider: 'igrok', status: 400, in: 99999, out: 99999 },
  ];
  // 第一条 717+3798+343040×0.1=38819；第二条 300；均 (38819+300)/2=19559.5
  // × rate 1 / 500000 ≈ 0.0391
  const cost = estimateCallCost(rows, 'igrok', 1);
  assert.ok(cost > 0.038 && cost < 0.040, `got ${cost}`);
  assert.equal(estimateCallCost([], 'igrok', 1), 0);
});

test('loadExpiring: 耗尽态（$0 / resetsAt None）收进列表喂停调', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rt-'));
  await mkdir(join(dir, 'route-tuner'), { recursive: true });
  await mkdir(join(dir, 'newapi-checkin'), { recursive: true });
  const now = Date.now();
  const quotas = {
    'igrok/x · 95': { at: new Date(now).toISOString(), quota: { provider: 'igrok', windows: [
      { name: '临时额度', display: '$0.00', resetsAt: null },
    ] } },
  };
  await writeFile(join(dir, 'quotas.json'), JSON.stringify(quotas));
  await writeFile(join(dir, 'newapi-checkin', 'state.json'), JSON.stringify({ accounts: {} }));
  const out = await loadExpiring(pathsOf(dir), withDefaults(null));
  const ig = out.find((e) => e.providerId === 'igrok');
  assert.ok(ig, '耗尽态 igrok 应进列表');
  assert.equal(ig.available, 0);
  assert.equal(ig.usd, 0, '耗尽态 usd=0（不进优先级）');
  assert.ok(ig.expiresAt > now, '哨兵 expiresAt 应过 >now 检查');
});