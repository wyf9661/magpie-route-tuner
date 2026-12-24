import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile, mkdir, readFile } from 'node:fs/promises';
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
test('loadExpiring: 耗尽态哨兵撑过同轮 scoreGroup 的 now 检查', async () => {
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
  const cfg = withDefaults(null);
  const expiring = await loadExpiring(pathsOf(dir), cfg);
  expiring[0].stopUsd = 0.066;
  // 模拟 runOnce 里 loadExpiring 之后还有若干异步工作，scoreGroup 的 now 更晚
  await new Promise((r) => setTimeout(r, 20));
  const good = { n: 100, ok: 100, calls: 100, okCount: 100, samples: [] };
  const rows = scoreGroup(
    { members: ['igrok/deepseek-v4.1-flash', 'caic-metapi/deepseek-v4.1-flash'], unavailable: new Set() },
    { usage: new Map([['igrok/deepseek-v4.1-flash', good], ['caic-metapi/deepseek-v4.1-flash', good]]),
      balances: new Map([['igrok', 5.51], ['caic-metapi', 100]]), credits: new Map(), rates: new Map(),
      expiring, cfg, shares: { eligible: true, total: 0, counts: new Map() } },
  );
  const ig = rows.find((r) => r.pid === 'igrok');
  const other = rows.find((r) => r.pid === 'caic-metapi');
  assert.ok(ig.weight <= cfg.minWeight, `igrok 应压到 minWeight，got ${ig.weight}`);
  assert.ok(other.weight > cfg.minWeight, `其他站不应被压，got ${other.weight}`);
});

test('reconcileTempQuotaOff: 耗尽 true off 并记账；恢复 true on 并清账', async () => {
  const { reconcileTempQuotaOff } = await import('./tuner-core.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'rt-'));
  await mkdir(join(dir, 'route-tuner'), { recursive: true });
  await mkdir(join(dir, 'newapi-checkin'), { recursive: true });
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  const quota = (display) => ({ 'igrok/x · 95': { at: iso(Date.now()), quota: { provider: 'igrok', windows: [
    { name: '临时额度', display, resetsAt: null },
  ] } } });
  const paths = pathsOf(dir);
  const cfg = withDefaults(null);
  const st = {};
  const logs = [];
  const log = (...a) => logs.push(a.join(' '));
  // runMagpie 调 MAGPIE_BIN，测试里用假 CLI 记录 provider off/on 调用
  const fake = join(dir, 'fake-magpie.sh');
  await writeFile(fake, '#!/bin/sh\necho "$@" >> "' + join(dir, 'calls.log') + '"\n', { mode: 0o700 });
  const prevBin = process.env.MAGPIE_BIN;
  process.env.MAGPIE_BIN = fake;
  try {
  await writeFile(paths.accounts, JSON.stringify({ accounts: [] }));
  await writeFile(paths.providers, JSON.stringify({ providers: [{ id: 'igrok', off: false }] }));
  await writeFile(paths.quotas, JSON.stringify(quota('$0.00')));
  const expiring = [{ providerId: 'igrok', usd: 0, available: 0, expiresAt: now + 24 * 3600_000, tempQuota: true, stopUsd: 0.066 }];
  const stopped = await reconcileTempQuotaOff(paths, cfg, st, expiring, log);
  assert.deepEqual(stopped.stopped, ['igrok']);
  assert.ok(st.tempQuotaOff.igrok);
  assert.ok(logs.some((l) => l.includes('magpie provider off igrok')));
  // 恢复：$12 临时额度
  await writeFile(paths.providers, JSON.stringify({ providers: [{ id: 'igrok', off: true }] }));
  await writeFile(paths.quotas, JSON.stringify(quota('$12.0835')));
  const resumed = await reconcileTempQuotaOff(paths, cfg, st, [], log);
  assert.deepEqual(resumed.resumed, ['igrok']);
  assert.equal(st.tempQuotaOff.igrok, undefined);
  assert.ok(logs.some((l) => l.includes('magpie provider on igrok')));
  } finally {
    if (prevBin === undefined) delete process.env.MAGPIE_BIN;
    else process.env.MAGPIE_BIN = prevBin;
  }
});

test('loadExpiring: 无 resetsAt 的正额度窗口也给 runOnce 判（$0.4 低于单次成本 0.5 应能停）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rt-'));
  await mkdir(join(dir, 'route-tuner'), { recursive: true });
  await mkdir(join(dir, 'newapi-checkin'), { recursive: true });
  const now = Date.now();
  const quotas = { 'igrok/x': { at: new Date(now).toISOString(), quota: { provider: 'igrok', windows: [
    { name: '临时额度', display: '$0.40', resetsAt: null },
  ] } } };
  await writeFile(join(dir, 'quotas.json'), JSON.stringify(quotas));
  await writeFile(join(dir, 'newapi-checkin', 'state.json'), JSON.stringify({ accounts: {} }));
  const out = await loadExpiring(pathsOf(dir), withDefaults(null));
  const ig = out.find((e) => e.providerId === 'igrok');
  assert.ok(ig, '无到期时间的窗口应进列表');
  assert.equal(ig.tempQuota, true);
  assert.equal(ig.usd, 0);
  assert.equal(ig.available, 0.4);
});

test('reconcileTempQuotaOff: stopOff:false 释放本插件关掉的站；edited 变了视为人工接管不自动 on', async () => {
  const { reconcileTempQuotaOff } = await import('./tuner-core.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'rt-'));
  await mkdir(join(dir, 'route-tuner'), { recursive: true });
  await mkdir(join(dir, 'newapi-checkin'), { recursive: true });
  const iso = (ms) => new Date(ms).toISOString();
  const quota = (display) => ({ 'igrok/x': { at: iso(Date.now()), quota: { provider: 'igrok', windows: [
    { name: '临时额度', display, resetsAt: null },
  ] } } });
  const paths = pathsOf(dir);
  const fake = join(dir, 'fake-magpie.sh');
  const calls = join(dir, 'calls.log');
  await writeFile(fake, '#!/bin/sh\necho "$@" >> "' + calls + '"\n', { mode: 0o700 });
  await writeFile(paths.accounts, JSON.stringify({ accounts: [] }));
  await writeFile(paths.quotas, JSON.stringify(quota('$0.00')));
  const prevBin = process.env.MAGPIE_BIN;
  process.env.MAGPIE_BIN = fake;
  try {
    // 情况 1：停调后人工改过 provider（edited 变了）→ 放弃接管，不 on 不 off
    await writeFile(paths.providers, JSON.stringify({ providers: [{ id: 'igrok', off: true, edited: '2026-12-24T09:00:00Z' }] }));
    const st = { tempQuotaOff: { igrok: { at: iso(Date.now()), stopUsd: 0.066, for: '1h', edited: '2026-12-24T08:00:00Z' } } };
    const r1 = await reconcileTempQuotaOff(paths, withDefaults(null), st, [], () => {});
    assert.deepEqual(r1.resumed, []);
    assert.equal(st.tempQuotaOff.igrok, undefined);
    // 情况 2：stopOff:false → 把本插件关着的 provider on 回来
    await writeFile(paths.providers, JSON.stringify({ providers: [{ id: 'igrok', off: true, edited: '2026-12-24T09:00:00Z' }] }));
    const st2 = { tempQuotaOff: { igrok: { at: iso(Date.now()), stopUsd: 0.066, for: '1h' } } };
    const cfgOff = withDefaults({ expiring: { stopOff: false } });
    const r2 = await reconcileTempQuotaOff(paths, cfgOff, st2, [], () => {});
    assert.deepEqual(r2.resumed, ['igrok']);
    assert.equal(st2.tempQuotaOff.igrok, undefined);
  } finally {
    if (prevBin === undefined) delete process.env.MAGPIE_BIN;
    else process.env.MAGPIE_BIN = prevBin;
  }
});

test('reconcileTempQuotaOff: 用 --for 定时停调并在 guard 内持久化 state', async () => {
  const { reconcileTempQuotaOff } = await import('./tuner-core.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'rt-'));
  await mkdir(join(dir, 'route-tuner'), { recursive: true });
  await mkdir(join(dir, 'newapi-checkin'), { recursive: true });
  const paths = pathsOf(dir);
  const fake = join(dir, 'fake-magpie.sh');
  const calls = join(dir, 'calls.log');
  await writeFile(fake, '#!/bin/sh\necho "$@" >> "' + calls + '"\n', { mode: 0o700 });
  await writeFile(paths.accounts, JSON.stringify({ accounts: [] }));
  await writeFile(paths.quotas, JSON.stringify({}));
  await writeFile(paths.providers, JSON.stringify({ providers: [{ id: 'igrok', off: false }] }));
  const prevBin = process.env.MAGPIE_BIN;
  process.env.MAGPIE_BIN = fake;
  try {
    const st = {};
    const expiring = [{ providerId: 'igrok', usd: 0, available: 0.4, tempQuota: true, stopUsd: 0.5, expiresAt: Date.now() + 24 * 3600_000 }];
    const r = await reconcileTempQuotaOff(paths, withDefaults(null), st, expiring, () => {});
    assert.deepEqual(r.stopped, ['igrok']);
    const logged = (await readFile(calls, 'utf8')).trim();
    assert.ok(logged.includes('provider off igrok --for 1h'), logged);
    const onDisk = JSON.parse(await readFile(paths.state, 'utf8'));
    assert.ok(onDisk.tempQuotaOff.igrok, '停调后应立即落盘 state.json，避免中途异常丢 ownership');
  } finally {
    if (prevBin === undefined) delete process.env.MAGPIE_BIN;
    else process.env.MAGPIE_BIN = prevBin;
  }
});
