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
  assert.ok(dep.weight > baseCfg.minWeight, `stopUsd=0 时不应被压到 minWeight，got ${dep.weight}`);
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

async function fakeMagpie(dir, paths) {
  const calls = join(dir, 'calls.jsonl');
  const fake = join(dir, 'fake-magpie.mjs');
  const src = `#!/usr/bin/env node
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
const calls = ${JSON.stringify(calls)};
const providers = ${JSON.stringify(paths.providers)};
const args = process.argv.slice(2);
appendFileSync(calls, JSON.stringify(args) + '\\n');
const match = process.env.FAKE_FAIL_MATCH || '';
const mode = process.env.FAKE_FAIL_MODE || '';
const failNow = match && args.join(' ') === match;
if (failNow && mode === 'before') process.exit(1);
const readDoc = () => JSON.parse(readFileSync(providers, 'utf8'));
const writeDoc = (doc) => writeFileSync(providers, JSON.stringify(doc));
const edit = () => new Date(Date.now()).toISOString() + Math.random().toString(36).slice(2, 6);
const fail = (msg) => { process.stderr.write(msg + '\\n'); process.exit(1); };
if (args[0] === 'provider' && args[1] === 'on') {
  const doc = readDoc();
  const p = (doc.providers ?? []).find((x) => x.id === args[2]);
  if (p) { delete p.off; delete p.offUntil; p.edited = edit(); writeDoc(doc); }
} else if (args[0] === 'provider' && args[1] === 'set') {
  const doc = readDoc();
  const p = (doc.providers ?? []).find((x) => x.id === args[2]);
  if (p) {
    for (const kv of args.slice(3)) {
      const i = kv.indexOf('=');
      if (i < 0) continue;
      const k = kv.slice(0, i), v = kv.slice(i + 1);
      if (k === 'models') {
        const ids = v.split(',').map((s) => s.trim()).filter(Boolean);
        if (ids.length) { p.models = ids; delete p.noModels; delete p.bestInFamily; delete p.freeOnly; }
      }
    }
    p.edited = edit(); writeDoc(doc);
  }
} else if (args[0] === 'provider' && args[1] === 'models') {
  const doc = readDoc();
  let p = (doc.providers ?? []).find((x) => x.id === args[2]);
  // Select none on a provider with no record writes one, as magpie's picks do
  if (!p && args.slice(3).join(' ') === 'none') {
    p = { id: args[2] };
    (doc.providers ??= []).push(p);
  }
  if (p) {
    const rest = args.slice(3);
    if (rest.length === 1 && rest[0] === 'none') {
      p.noModels = true; delete p.models; delete p.bestInFamily; delete p.freeOnly;
    } else if (rest.length === 1 && (rest[0] === 'all' || rest[0] === '-')) {
      delete p.noModels; delete p.models; delete p.bestInFamily; delete p.freeOnly;
    } else if (rest.length === 1 && rest[0] === 'best') {
      delete p.noModels; delete p.models; delete p.freeOnly; p.bestInFamily = true;
    } else if (rest.length === 1 && rest[0] === 'free') {
      delete p.noModels; delete p.models; delete p.bestInFamily; p.freeOnly = true;
    } else {
      const edits = rest.filter((a) => a.length > 1 && (a[0] === '+' || a[0] === '-'));
      if (edits.length > 0 && edits.length !== rest.length) fail('give either the whole list or only changes');
      if (edits.length) {
        const picks = Array.isArray(p.models) ? [...p.models] : [];
        for (const a of rest) {
          if (a[0] === '+') { if (!picks.includes(a.slice(1))) picks.push(a.slice(1)); }
          else { const i = picks.indexOf(a.slice(1)); if (i < 0) fail('not exposed'); picks.splice(i, 1); }
        }
        p.models = picks;
      } else {
        p.models = rest.slice();
      }
      delete p.noModels; delete p.bestInFamily; delete p.freeOnly;
    }
    // normalize: a provider-level match pattern keeps picking() true and clears NoModels
    if (Array.isArray(p.match) && p.match.length) p.noModels = false;
    if (Array.isArray(p.models) && p.models.length === 0) delete p.models;
    p.edited = edit();
    writeDoc(doc);
  }
}
if (failNow && mode === 'after') process.exit(1);
`;
  await writeFile(fake, src, { mode: 0o700 });
  return calls;
}

const readCalls = async (calls) => {
  try {
    return (await readFile(calls, 'utf8')).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch { return []; }
};

test('reconcileTempQuotaPause: 耗尽 → provider models none（保持启用）并落盘；恢复 → 按原选择还原并清账', async () => {
  const { reconcileTempQuotaPause } = await import('./tuner-core.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'rt-'));
  await mkdir(join(dir, 'route-tuner'), { recursive: true });
  await mkdir(join(dir, 'newapi-checkin'), { recursive: true });
  const paths = pathsOf(dir);
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  const quota = (display) => ({ 'igrok/x · 95': { at: iso(Date.now()), quota: { provider: 'igrok', windows: [
    { name: '临时额度', display, resetsAt: null },
  ] } } });
  const calls = await fakeMagpie(dir, paths);
  await writeFile(paths.accounts, JSON.stringify({ accounts: [] }));
  await writeFile(paths.providers, JSON.stringify({ providers: [
    { id: 'igrok', off: false, models: ['deepseek-v4.1-flash', 'grok-4.6'], edited: 't0' },
  ] }));
  await writeFile(paths.quotas, JSON.stringify(quota('$0.00')));
  const prevBin = process.env.MAGPIE_BIN;
  process.env.MAGPIE_BIN = join(dir, 'fake-magpie.mjs');
  try {
    const st = {};
    const logs = [];
    const log = (...a) => logs.push(a.join(' '));
    const expiring = [{ providerId: 'igrok', usd: 0, available: 0, expiresAt: now + 24 * 3600_000, tempQuota: true, stopUsd: 0.066 }];
    const r = await reconcileTempQuotaPause(paths, withDefaults(null), st, expiring, log);
    assert.deepEqual(r.paused, ['igrok']);
    assert.deepEqual(st.tempQuotaPaused.igrok.saved, { models: ['deepseek-v4.1-flash', 'grok-4.6'], bestInFamily: false, freeOnly: false });
    const mid = JSON.parse(await readFile(paths.providers, 'utf8')).providers[0];
    assert.equal(mid.noModels, true, 'providers.json 应切成仅看用量');
    assert.ok(!mid.off, 'provider 必须保持启用，不是 off');
    assert.ok(JSON.parse(await readFile(paths.state, 'utf8')).tempQuotaPaused.igrok, '暂停后应立即落盘 state.json');
    let cs = await readCalls(calls);
    assert.deepEqual(cs[0], ['provider', 'models', 'igrok', 'none']);
    // Recovery must not be deferred just to preserve headroom for group writes.
    await writeFile(paths.quotas, JSON.stringify(quota('$12.0835')));
    const reserves = [];
    const recoveryBudget = {
      canSpendMs: (_ms, _count, reserveMs) => {
        reserves.push(reserveMs);
        return reserveMs === 0;
      },
    };
    const r2 = await reconcileTempQuotaPause(paths, withDefaults(null), st, [], log, undefined, recoveryBudget);
    assert.deepEqual(reserves, [0], '恢复只需要自己的命令预算，不应让组写预留饿死它');
    assert.deepEqual(r2.resumed, ['igrok']);
    assert.equal(st.tempQuotaPaused.igrok, undefined);
    const end = JSON.parse(await readFile(paths.providers, 'utf8')).providers[0];
    assert.equal(end.noModels, undefined);
    assert.deepEqual(end.models, ['deepseek-v4.1-flash', 'grok-4.6']);
    cs = await readCalls(calls);
    assert.deepEqual(cs[1], ['provider', 'models', 'igrok', 'deepseek-v4.1-flash', 'grok-4.6']);
  } finally {
    if (prevBin === undefined) delete process.env.MAGPIE_BIN;
    else process.env.MAGPIE_BIN = prevBin;
  }
});

test('reconcileTempQuotaPause: 原选择是默认/best/free → 恢复分别用 all/best/free', async () => {
  const { reconcileTempQuotaPause } = await import('./tuner-core.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'rt-'));
  await mkdir(join(dir, 'route-tuner'), { recursive: true });
  await mkdir(join(dir, 'newapi-checkin'), { recursive: true });
  const paths = pathsOf(dir);
  const quota = (display) => ({
    'a/x': { at: new Date().toISOString(), quota: { provider: 'plain', windows: [{ name: '临时额度', display, resetsAt: null }] } },
  });
  const calls = await fakeMagpie(dir, paths);
  await writeFile(paths.accounts, JSON.stringify({ accounts: [] }));
  await writeFile(paths.providers, JSON.stringify({ providers: [
    { id: 'plain', off: false, edited: 't0' },
    { id: 'best', off: false, bestInFamily: true, edited: 't0' },
    { id: 'free', off: false, freeOnly: true, edited: 't0' },
  ] }));
  await writeFile(paths.quotas, JSON.stringify(quota('$0.00')));
  const prevBin = process.env.MAGPIE_BIN;
  process.env.MAGPIE_BIN = join(dir, 'fake-magpie.mjs');
  try {
    const st = {};
    const expiring = ['plain', 'best', 'free'].map((pid) => ({ providerId: pid, usd: 0, available: 0, expiresAt: Date.now() + 3600_000, tempQuota: true, stopUsd: 0.066 }));
    const r = await reconcileTempQuotaPause(paths, withDefaults(null), st, expiring, () => {});
    assert.deepEqual(r.paused.sort(), ['best', 'free', 'plain']);
    const doc = JSON.parse(await readFile(paths.providers, 'utf8')).providers;
    assert.ok(doc.every((p) => p.noModels === true && !p.off), '三个都应切成仅看用量且保持启用');
    // 给每个站恢复额度
    const quotas = {};
    for (const pid of ['plain', 'best', 'free']) quotas[pid + '/x'] = { at: new Date().toISOString(), quota: { provider: pid, windows: [{ name: '临时额度', display: '$9', resetsAt: null }] } };
    await writeFile(paths.quotas, JSON.stringify(quotas));
    const r2 = await reconcileTempQuotaPause(paths, withDefaults(null), st, [], () => {});
    assert.deepEqual(r2.resumed.sort(), ['best', 'free', 'plain']);
    assert.deepEqual(st.tempQuotaPaused, {});
    const cs = await readCalls(calls);
    const restores = cs.filter((a) => a[0] === 'provider' && a[1] === 'models' && a[3] !== 'none');
    assert.deepEqual(restores.find((a) => a[2] === 'plain'), ['provider', 'models', 'plain', 'all']);
    assert.deepEqual(restores.find((a) => a[2] === 'best'), ['provider', 'models', 'best', 'best']);
    assert.deepEqual(restores.find((a) => a[2] === 'free'), ['provider', 'models', 'free', 'free']);
  } finally {
    if (prevBin === undefined) delete process.env.MAGPIE_BIN;
    else process.env.MAGPIE_BIN = prevBin;
  }
});

test('reconcileTempQuotaPause: 人工把模型/开关改回去 → 放弃接管不覆盖；edited 变化但仍是仅看用量 → 继续接管；stopRouting:false → 释放并还原；人工 off 或已仅看用量不接管', async () => {
  const { reconcileTempQuotaPause } = await import('./tuner-core.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'rt-'));
  await mkdir(join(dir, 'route-tuner'), { recursive: true });
  await mkdir(join(dir, 'newapi-checkin'), { recursive: true });
  const paths = pathsOf(dir);
  const calls = await fakeMagpie(dir, paths);
  await writeFile(paths.accounts, JSON.stringify({ accounts: [] }));
  await writeFile(paths.quotas, JSON.stringify({}));
  const prevBin = process.env.MAGPIE_BIN;
  process.env.MAGPIE_BIN = join(dir, 'fake-magpie.mjs');
  try {
    // 情况 1：人工把模型选回来（noModels 不再是 true）→ 清账，不碰 provider
    await writeFile(paths.providers, JSON.stringify({ providers: [{ id: 'igrok', models: ['m'], edited: 't2' }] }));
    const st = { tempQuotaPaused: { igrok: { at: new Date().toISOString(), stopUsd: 0.066, saved: { models: ['m'] }, edited: 't1' } } };
    const r1 = await reconcileTempQuotaPause(paths, withDefaults(null), st, [], () => {});
    assert.deepEqual(r1.resumed, []);
    assert.deepEqual(st.tempQuotaPaused, {});
    assert.equal((await readCalls(calls)).length, 0);
    // 情况 2：人工把 provider 关了 → 放弃接管，不还原模型选择
    await writeFile(paths.providers, JSON.stringify({ providers: [{ id: 'igrok', noModels: true, off: true, edited: 't1' }] }));
    const st2 = { tempQuotaPaused: { igrok: { at: new Date().toISOString(), stopUsd: 0.066, saved: { models: ['m'] }, edited: 't1' } } };
    await reconcileTempQuotaPause(paths, withDefaults(null), st2, [], () => {});
    assert.deepEqual(st2.tempQuotaPaused, {});
    assert.equal((await readCalls(calls)).length, 0);
    // 情况 3：edited 变了（例如别的操作保存了 provider）但仍是仅看用量 → 继续接管，额度恢复时还原
    const quota = (display, pid) => ({ [pid + '/x']: { at: new Date().toISOString(), quota: { provider: pid, windows: [{ name: '临时额度', display, resetsAt: null }] } } });
    await writeFile(paths.providers, JSON.stringify({ providers: [{ id: 'igrok', noModels: true, edited: 't9' }] }));
    await writeFile(paths.quotas, JSON.stringify(quota('$9', 'igrok')));
    const st3 = { tempQuotaPaused: { igrok: { at: new Date().toISOString(), stopUsd: 0.066, saved: { models: ['m1', 'm2'] }, edited: 't1' } } };
    const r3 = await reconcileTempQuotaPause(paths, withDefaults(null), st3, [], () => {});
    assert.deepEqual(r3.resumed, ['igrok']);
    assert.deepEqual(st3.tempQuotaPaused, {});
    assert.deepEqual((await readCalls(calls)).at(-1), ['provider', 'models', 'igrok', 'm1', 'm2']);
    // 情况 4：stopRouting:false → 还原暂停前的选择（默认 all）
    await writeFile(paths.providers, JSON.stringify({ providers: [{ id: 'igrok', noModels: true, edited: 't1' }] }));
    await writeFile(paths.quotas, JSON.stringify({}));
    const st4 = { tempQuotaPaused: { igrok: { at: new Date().toISOString(), stopUsd: 0.066, saved: { models: null }, edited: 't1' } } };
    const r4 = await reconcileTempQuotaPause(paths, withDefaults({ expiring: { stopRouting: false } }), st4, [], () => {});
    assert.deepEqual(r4.resumed, ['igrok']);
    assert.deepEqual(st4.tempQuotaPaused, {});
    assert.deepEqual((await readCalls(calls)).at(-1), ['provider', 'models', 'igrok', 'all']);
    // 情况 5：人工已 off / 已 Select none 的站，低额度也不接管
    await writeFile(paths.providers, JSON.stringify({ providers: [
      { id: 'manualoff', off: true, edited: 't1' },
      { id: 'manualnone', noModels: true, edited: 't1' },
    ] }));
    const st5 = {};
    const expiring = ['manualoff', 'manualnone'].map((pid) => ({ providerId: pid, usd: 0, available: 0, expiresAt: Date.now() + 3600_000, tempQuota: true, stopUsd: 0.066 }));
    const oldCalls = (await readCalls(calls)).length;
    const r5 = await reconcileTempQuotaPause(paths, withDefaults(null), st5, expiring, () => {});
    assert.deepEqual(r5.paused, []);
    assert.equal((await readCalls(calls)).length, oldCalls);
  } finally {
    if (prevBin === undefined) delete process.env.MAGPIE_BIN;
    else process.env.MAGPIE_BIN = prevBin;
  }
});

test('resolveExpiringProviders: quotas 里的旧 provider 名按 index 对到现名', async () => {
  const { resolveExpiringProviders } = await import('./tuner-core.mjs');
  const index = { ids: new Set(['chatflowsai', 'igrok']), alias: new Map([['chatflows', 'chatflowsai']]) };
  const out = resolveExpiringProviders([
    { providerId: 'chatflows', usd: 1 },
    { providerId: 'chatflowsai', usd: 1 },
    { providerId: 'unknown', usd: 1 },
  ], index);
  assert.deepEqual(out.map((e) => e.providerId), ['chatflowsai', 'chatflowsai', 'unknown']);
});

test('reconcileTempQuotaPause: CLI 在 Save 之后失败仍保留记录；未生效则回滚记录', async () => {
  const { reconcileTempQuotaPause } = await import('./tuner-core.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'rt-'));
  await mkdir(join(dir, 'route-tuner'), { recursive: true });
  await mkdir(join(dir, 'newapi-checkin'), { recursive: true });
  const paths = pathsOf(dir);
  const quota = (display) => ({ 'igrok/x': { at: new Date().toISOString(), quota: { provider: 'igrok', windows: [{ name: '临时额度', display, resetsAt: null }] } } });
  const calls = await fakeMagpie(dir, paths);
  await writeFile(paths.accounts, JSON.stringify({ accounts: [] }));
  await writeFile(paths.quotas, JSON.stringify(quota('$0.00')));
  const expiring = [{ providerId: 'igrok', usd: 0, available: 0, expiresAt: Date.now() + 3600_000, tempQuota: true, stopUsd: 0.066 }];
  const prevBin = process.env.MAGPIE_BIN, prevMatch = process.env.FAKE_FAIL_MATCH, prevMode = process.env.FAKE_FAIL_MODE;
  process.env.MAGPIE_BIN = join(dir, 'fake-magpie.mjs');
  try {
    // 情况 1：Save 已落盘但 CLI 以非零退出（如 joinPicks 失败）→ 必须保留暂停记录
    await writeFile(paths.providers, JSON.stringify({ providers: [{ id: 'igrok', off: false, models: ['a'], edited: 't0' }] }));
    process.env.FAKE_FAIL_MATCH = 'provider models igrok none';
    process.env.FAKE_FAIL_MODE = 'after';
    const st = {};
    const r = await reconcileTempQuotaPause(paths, withDefaults(null), st, expiring, () => {});
    assert.deepEqual(r.paused, ['igrok']);
    assert.ok(st.tempQuotaPaused.igrok, 'Save 后失败也要保留记录，否则永远没人还原');
    assert.equal(JSON.parse(await readFile(paths.providers, 'utf8')).providers[0].noModels, true);
    assert.ok(JSON.parse(await readFile(paths.state, 'utf8')).tempQuotaPaused.igrok);
    // 情况 2：命令在落盘前失败（noModels 没置上）→ 回滚记录
    await writeFile(paths.providers, JSON.stringify({ providers: [{ id: 'igrok', off: false, models: ['a'], edited: 't0' }] }));
    process.env.FAKE_FAIL_MODE = 'before';
    const st2 = {};
    const r2 = await reconcileTempQuotaPause(paths, withDefaults(null), st2, expiring, () => {});
    assert.deepEqual(r2.paused, []);
    assert.equal(st2.tempQuotaPaused.igrok, undefined);
    assert.equal(JSON.parse(await readFile(paths.providers, 'utf8')).providers[0].noModels, undefined);
    assert.equal((await readCalls(calls)).filter((a) => a[1] === 'models').length, 2);
  } finally {
    if (prevBin === undefined) delete process.env.MAGPIE_BIN; else process.env.MAGPIE_BIN = prevBin;
    if (prevMatch === undefined) delete process.env.FAKE_FAIL_MATCH; else process.env.FAKE_FAIL_MATCH = prevMatch;
    if (prevMode === undefined) delete process.env.FAKE_FAIL_MODE; else process.env.FAKE_FAIL_MODE = prevMode;
  }
});

test('reconcileTempQuotaPause: 带 provider 级 match 图案的站不接管（Select none 对它不生效）', async () => {
  const { reconcileTempQuotaPause } = await import('./tuner-core.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'rt-'));
  await mkdir(join(dir, 'route-tuner'), { recursive: true });
  await mkdir(join(dir, 'newapi-checkin'), { recursive: true });
  const paths = pathsOf(dir);
  const calls = await fakeMagpie(dir, paths);
  await writeFile(paths.accounts, JSON.stringify({ accounts: [] }));
  await writeFile(paths.quotas, JSON.stringify({}));
  await writeFile(paths.providers, JSON.stringify({ providers: [{ id: 'mp', off: false, match: ['gpt-*'], edited: 't0' }] }));
  const expiring = [{ providerId: 'mp', usd: 0, available: 0, expiresAt: Date.now() + 3600_000, tempQuota: true, stopUsd: 0.066 }];
  const prevBin = process.env.MAGPIE_BIN;
  process.env.MAGPIE_BIN = join(dir, 'fake-magpie.mjs');
  try {
    const st = {};
    const logs = [];
    const log = (...a) => logs.push(a.join(' '));
    const r = await reconcileTempQuotaPause(paths, withDefaults(null), st, expiring, log);
    assert.deepEqual(r.paused, []);
    assert.equal(st.tempQuotaPaused.mp, undefined);
    assert.ok(st.tempQuotaSkipped.mp, '应记下跳过原因');
    assert.equal((await readCalls(calls)).length, 0, '不应发 provider models none');
    const n = logs.length;
    await reconcileTempQuotaPause(paths, withDefaults(null), st, expiring, log);
    assert.equal(logs.length, n, '同一原因只提示一次');
  } finally {
    if (prevBin === undefined) delete process.env.MAGPIE_BIN; else process.env.MAGPIE_BIN = prevBin;
  }
});

test('reconcileTempQuotaPause: providers.json 读不到时不清暂停记录、不发命令', async () => {
  const { reconcileTempQuotaPause } = await import('./tuner-core.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'rt-'));
  await mkdir(join(dir, 'route-tuner'), { recursive: true });
  await mkdir(join(dir, 'newapi-checkin'), { recursive: true });
  const paths = pathsOf(dir);
  const calls = await fakeMagpie(dir, paths);
  await writeFile(paths.accounts, JSON.stringify({ accounts: [] }));
  await writeFile(paths.providers, '{broken json');
  await writeFile(paths.quotas, JSON.stringify({ 'igrok/x': { at: new Date().toISOString(), quota: { provider: 'igrok', windows: [{ name: '临时额度', display: '$9', resetsAt: null }] } } }));
  const st = { tempQuotaPaused: { igrok: { at: new Date().toISOString(), stopUsd: 0.066, saved: { models: null }, edited: 't1' } } };
  const prevBin = process.env.MAGPIE_BIN;
  process.env.MAGPIE_BIN = join(dir, 'fake-magpie.mjs');
  try {
    const r = await reconcileTempQuotaPause(paths, withDefaults(null), st, [], () => {});
    assert.deepEqual(r.resumed, []);
    assert.ok(st.tempQuotaPaused.igrok, '读不到 providers.json 不能当成 provider 已删');
    assert.equal((await readCalls(calls)).length, 0);
  } finally {
    if (prevBin === undefined) delete process.env.MAGPIE_BIN; else process.env.MAGPIE_BIN = prevBin;
  }
});

test('reconcileTempQuotaPause: 还原含 +/- 或关键字（none/best/free/all）的模型名走 provider set models=', async () => {
  const { reconcileTempQuotaPause, restoreModelSelectionArgs } = await import('./tuner-core.mjs');
  assert.deepEqual(restoreModelSelectionArgs('p', { models: ['all', '+x'] }).args, ['provider', 'set', 'p', 'models=all,+x']);
  assert.deepEqual(restoreModelSelectionArgs('p', { models: ['-m'] }).args, ['provider', 'set', 'p', 'models=-m']);
  assert.deepEqual(restoreModelSelectionArgs('p', { models: ['a', 'b'] }).args, ['provider', 'models', 'p', 'a', 'b']);
  assert.deepEqual(restoreModelSelectionArgs('p', { bestInFamily: true }).args, ['provider', 'models', 'p', 'best']);
  assert.ok(restoreModelSelectionArgs('p', { models: ['a,b', '-x'] }).error);
  const dir = await mkdtemp(join(tmpdir(), 'rt-'));
  await mkdir(join(dir, 'route-tuner'), { recursive: true });
  await mkdir(join(dir, 'newapi-checkin'), { recursive: true });
  const paths = pathsOf(dir);
  const calls = await fakeMagpie(dir, paths);
  await writeFile(paths.accounts, JSON.stringify({ accounts: [] }));
  await writeFile(paths.providers, JSON.stringify({ providers: [{ id: 'igrok', noModels: true, edited: 't1' }] }));
  await writeFile(paths.quotas, JSON.stringify({ 'igrok/x': { at: new Date().toISOString(), quota: { provider: 'igrok', windows: [{ name: '临时额度', display: '$9', resetsAt: null }] } } }));
  const st = { tempQuotaPaused: { igrok: { at: new Date().toISOString(), stopUsd: 0.066, saved: { models: ['all', '+x'] }, edited: 't1' } } };
  const prevBin = process.env.MAGPIE_BIN;
  process.env.MAGPIE_BIN = join(dir, 'fake-magpie.mjs');
  try {
    const r = await reconcileTempQuotaPause(paths, withDefaults(null), st, [], () => {});
    assert.deepEqual(r.resumed, ['igrok']);
    assert.deepEqual((await readCalls(calls)).at(-1), ['provider', 'set', 'igrok', 'models=all,+x']);
    const p = JSON.parse(await readFile(paths.providers, 'utf8')).providers[0];
    assert.deepEqual(p.models, ['all', '+x']);
    assert.equal(p.noModels, undefined);
  } finally {
    if (prevBin === undefined) delete process.env.MAGPIE_BIN; else process.env.MAGPIE_BIN = prevBin;
  }
});

test('loadExpiring/恢复统一取同 provider 最新一条临时额度读数；同轮不 pause→resume', async () => {
  const { reconcileTempQuotaPause } = await import('./tuner-core.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'rt-'));
  await mkdir(join(dir, 'route-tuner'), { recursive: true });
  await mkdir(join(dir, 'newapi-checkin'), { recursive: true });
  const paths = pathsOf(dir);
  const calls = await fakeMagpie(dir, paths);
  const now = Date.now();
  const quotas = {
    'igrok/old': { at: new Date(now - 10 * 60_000).toISOString(), quota: { provider: 'igrok', windows: [{ name: '临时额度', display: '$0.00', resetsAt: null }] } },
    'igrok/new': { at: new Date(now).toISOString(), quota: { provider: 'igrok', windows: [{ name: '临时额度', display: '$9.00', resetsAt: null }] } },
  };
  await writeFile(paths.quotas, JSON.stringify(quotas));
  await writeFile(join(dir, 'newapi-checkin', 'state.json'), JSON.stringify({ accounts: {} }));
  const out = await loadExpiring(paths, withDefaults(null));
  assert.equal(out.find((e) => e.providerId === 'igrok')?.available, 9, 'loadExpiring 应取 at 最新的条目');
  // 即使 expiring 传低读数触发暂停，恢复侧读同一份 quotas（最新 $9）也不能同轮还原
  await writeFile(paths.accounts, JSON.stringify({ accounts: [] }));
  await writeFile(paths.providers, JSON.stringify({ providers: [{ id: 'igrok', off: false, models: ['a'], edited: 't0' }] }));
  const expiring = [{ providerId: 'igrok', usd: 0, available: 0, expiresAt: now + 3600_000, tempQuota: true, stopUsd: 0.066 }];
  const prevBin = process.env.MAGPIE_BIN;
  process.env.MAGPIE_BIN = join(dir, 'fake-magpie.mjs');
  try {
    const st = {};
    const r = await reconcileTempQuotaPause(paths, withDefaults(null), st, expiring, () => {});
    assert.deepEqual(r.paused, ['igrok']);
    assert.deepEqual(r.resumed, [], '本轮刚暂停的不能在恢复循环同轮又被还原');
    assert.ok(st.tempQuotaPaused.igrok);
    assert.equal((await readCalls(calls)).length, 1);
  } finally {
    if (prevBin === undefined) delete process.env.MAGPIE_BIN; else process.env.MAGPIE_BIN = prevBin;
  }
});

test('reconcileTempQuotaPause: 迁移旧 tempQuotaOff——edited 一致才 provider on；缺 edited/不一致放弃接管', async () => {
  const { reconcileTempQuotaPause } = await import('./tuner-core.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'rt-'));
  await mkdir(join(dir, 'route-tuner'), { recursive: true });
  await mkdir(join(dir, 'newapi-checkin'), { recursive: true });
  const paths = pathsOf(dir);
  const calls = await fakeMagpie(dir, paths);
  await writeFile(paths.accounts, JSON.stringify({ accounts: [] }));
  await writeFile(paths.quotas, JSON.stringify({}));
  await writeFile(paths.providers, JSON.stringify({ providers: [
    { id: 'ok', off: true, edited: 'e1' },
    { id: 'noedit', off: true, edited: 'e2' },
    { id: 'mismatch', off: true, edited: 'e3' },
  ] }));
  const st = { tempQuotaOff: { ok: { edited: 'e1' }, noedit: { edited: null }, mismatch: { edited: 'old' } } };
  const logs = [];
  const prevBin = process.env.MAGPIE_BIN;
  process.env.MAGPIE_BIN = join(dir, 'fake-magpie.mjs');
  try {
    await reconcileTempQuotaPause(paths, withDefaults(null), st, [], (...a) => logs.push(a.join(' ')));
    assert.equal(st.tempQuotaOff, undefined, '旧记录应被清掉');
    const cs = await readCalls(calls);
    assert.deepEqual(cs.filter((a) => a[1] === 'on'), [['provider', 'on', 'ok']], '只有 edited 一致的才放回启用');
    const prov = Object.fromEntries(JSON.parse(await readFile(paths.providers, 'utf8')).providers.map((p) => [p.id, p]));
    assert.equal(prov.ok.off, undefined);
    assert.equal(prov.noedit.off, true, '缺 edited 的记录不能覆盖人工 off');
    assert.equal(prov.mismatch.off, true);
    assert.ok(logs.some((l) => l.includes('noedit') && l.includes('放弃接管')));
  } finally {
    if (prevBin === undefined) delete process.env.MAGPIE_BIN; else process.env.MAGPIE_BIN = prevBin;
  }
});

// 2026-12-24 igrok：插件改名重装那一轮，providers.json 里它的记录被 setAside 收进
// pluginLeft，旧代码一轮看不到就静默删除 state.tempQuotaPaused[igrok]；记录随后以全模型
// 重建，$0.00 的站被按满权重调了 308 次。以下四条守住「暂停记录不能因为记录变动而丢」。

const tempQuotaRow = (display) => ({
  'igrok/x': { at: new Date().toISOString(), quota: { provider: 'igrok', windows: [{ name: '临时额度', display, resetsAt: null }] } },
});

async function tempQuotaFixture(withCallLog = true) {
  const dir = await mkdtemp(join(tmpdir(), 'rt-'));
  await mkdir(join(dir, 'route-tuner'), { recursive: true });
  await mkdir(join(dir, 'newapi-checkin'), { recursive: true });
  const paths = pathsOf(dir);
  const calls = withCallLog ? await fakeMagpie(dir, paths) : null;
  await writeFile(paths.accounts, JSON.stringify({ accounts: [] }));
  await writeFile(paths.quotas, JSON.stringify(tempQuotaRow('$0.00')));
  return { dir, paths, calls };
}

const pausedRecord = () => ({ igrok: { at: new Date().toISOString(), stopUsd: 0.066, saved: { models: null }, edited: 't1' } });

test('reconcileTempQuotaPause: 记录被插件收进 pluginLeft 时暂停记录保留，装回来仍接管', async () => {
  const { reconcileTempQuotaPause } = await import('./tuner-core.mjs');
  const { paths, calls } = await tempQuotaFixture();
  await writeFile(paths.providers, JSON.stringify({
    providers: [],
    pluginLeft: [{ package: 'magpie-newapi', provider: { id: 'igrok', noModels: true, edited: 't1' } }],
    deleted: [],
  }));
  const st = { tempQuotaPaused: pausedRecord() };
  const logs = [];
  const prevBin = process.env.MAGPIE_BIN;
  process.env.MAGPIE_BIN = join(paths.base, '..', 'fake-magpie.mjs');
  try {
    const r = await reconcileTempQuotaPause(paths, withDefaults(null), st, [], (...a) => logs.push(a.join(' ')));
    assert.deepEqual(r.resumed, []);
    assert.ok(st.tempQuotaPaused.igrok, 'pluginLeft 里有它就不能当成 provider 已删');
    assert.equal((await readCalls(calls)).length, 0, '既不该还原也不该重发命令');
    assert.ok(logs.some((l) => l.includes('pluginLeft')), '保留要留一次日志');
    // takeBackLeft 把它放回来（带 noModels）：继续接管，等额度
    await writeFile(paths.providers, JSON.stringify({ providers: [{ id: 'igrok', noModels: true, edited: 't1' }], pluginLeft: [] }));
    const r2 = await reconcileTempQuotaPause(paths, withDefaults(null), st, [], () => {});
    assert.deepEqual(r2.resumed, []);
    assert.ok(st.tempQuotaPaused.igrok);
    assert.equal(st.tempQuotaPaused.igrok.missingRounds, undefined, '回来了就清缺失计数');
    assert.equal((await readCalls(calls)).length, 0);
    // 新鲜读数恢复 → 按暂停前的选择还原
    await writeFile(paths.quotas, JSON.stringify(tempQuotaRow('$9.00')));
    const r3 = await reconcileTempQuotaPause(paths, withDefaults(null), st, [], () => {});
    assert.deepEqual(r3.resumed, ['igrok']);
    assert.deepEqual((await readCalls(calls)).at(-1), ['provider', 'models', 'igrok', 'all']);
    assert.deepEqual(st.tempQuotaPaused, {});
  } finally {
    if (prevBin === undefined) delete process.env.MAGPIE_BIN; else process.env.MAGPIE_BIN = prevBin;
  }
});

test('reconcileTempQuotaPause: 记录纯缺失时数满 12 轮才清账，且一定留日志', async () => {
  const { reconcileTempQuotaPause } = await import('./tuner-core.mjs');
  const { paths, calls } = await tempQuotaFixture();
  await writeFile(paths.providers, JSON.stringify({ providers: [], deleted: [] }));
  const st = { tempQuotaPaused: pausedRecord() };
  const logs = [];
  const log = (...a) => logs.push(a.join(' '));
  const prevBin = process.env.MAGPIE_BIN;
  process.env.MAGPIE_BIN = join(paths.base, '..', 'fake-magpie.mjs');
  try {
    for (let i = 0; i < 11; i++) {
      await reconcileTempQuotaPause(paths, withDefaults(null), st, [], log);
      assert.ok(st.tempQuotaPaused.igrok, `第 ${i + 1} 轮还不能清`);
    }
    assert.equal(st.tempQuotaPaused.igrok.missingRounds, 11);
    await reconcileTempQuotaPause(paths, withDefaults(null), st, [], log);
    assert.equal(st.tempQuotaPaused.igrok, undefined, '满 12 轮才当真没了');
    assert.equal(logs.filter((l) => l.includes('provider 已不存在')).length, 1, '清理必须留一条日志');
    assert.equal((await readCalls(calls)).length, 0);
  } finally {
    if (prevBin === undefined) delete process.env.MAGPIE_BIN; else process.env.MAGPIE_BIN = prevBin;
  }
});

test('reconcileTempQuotaPause: 记录消失后以全模型重建（插件重装）→ 额度仍不足就重新暂停', async () => {
  const { reconcileTempQuotaPause } = await import('./tuner-core.mjs');
  const { paths, calls } = await tempQuotaFixture();
  await writeFile(paths.providers, JSON.stringify({ providers: [], deleted: [] }));
  const st = { tempQuotaPaused: pausedRecord() };
  const logs = [];
  const log = (...a) => logs.push(a.join(' '));
  const prevBin = process.env.MAGPIE_BIN;
  process.env.MAGPIE_BIN = join(paths.base, '..', 'fake-magpie.mjs');
  try {
    await reconcileTempQuotaPause(paths, withDefaults(null), st, [], log); // 这一轮它不见了
    assert.ok(st.tempQuotaPaused.igrok);
    // 重装：记录重建，模型全暴露（这就是事故现场）
    await writeFile(paths.providers, JSON.stringify({ providers: [{ id: 'igrok', models: ['a', 'b'], edited: 't2' }], deleted: [] }));
    const r = await reconcileTempQuotaPause(paths, withDefaults(null), st, [], log);
    assert.deepEqual(r.paused, ['igrok'], '重建后模型又全暴露要重新按上');
    const p = JSON.parse(await readFile(paths.providers, 'utf8')).providers[0];
    assert.equal(p.noModels, true);
    assert.ok(st.tempQuotaPaused.igrok.edited, '记下重按后的 edited');
    // 额度新鲜恢复 → 还原并清账（不再反复重按）
    await writeFile(paths.quotas, JSON.stringify(tempQuotaRow('$9.00')));
    const r2 = await reconcileTempQuotaPause(paths, withDefaults(null), st, [], log);
    assert.deepEqual(r2.resumed, ['igrok']);
    assert.deepEqual(st.tempQuotaPaused, {});
    assert.deepEqual((await readCalls(calls)).at(-1), ['provider', 'models', 'igrok', 'all']);
  } finally {
    if (prevBin === undefined) delete process.env.MAGPIE_BIN; else process.env.MAGPIE_BIN = prevBin;
  }
});

test('reconcileTempQuotaPause: providers.json 无记录但在组里仍被路由 → 也能按上', async () => {
  const { reconcileTempQuotaPause } = await import('./tuner-core.mjs');
  const { paths, calls } = await tempQuotaFixture();
  await writeFile(paths.providers, JSON.stringify({ providers: [], deleted: [] }));
  const expiring = [{ providerId: 'igrok', usd: 0, available: 0, expiresAt: Date.now() + 3600_000, tempQuota: true, stopUsd: 0.066 }];
  const prevBin = process.env.MAGPIE_BIN;
  process.env.MAGPIE_BIN = join(paths.base, '..', 'fake-magpie.mjs');
  try {
    const st = {};
    const r0 = await reconcileTempQuotaPause(paths, withDefaults(null), st, expiring, () => {});
    assert.deepEqual(r0.paused, [], '组里也没有它时才不接管');
    assert.equal((await readCalls(calls)).length, 0);
    const r = await reconcileTempQuotaPause(paths, withDefaults(null), st, expiring, () => {}, ['igrok']);
    assert.deepEqual(r.paused, ['igrok']);
    const p = JSON.parse(await readFile(paths.providers, 'utf8')).providers[0];
    assert.equal(p.id, 'igrok');
    assert.equal(p.noModels, true);
    assert.ok(st.tempQuotaPaused.igrok);
  } finally {
    if (prevBin === undefined) delete process.env.MAGPIE_BIN; else process.env.MAGPIE_BIN = prevBin;
  }
});

test('reconcileTempQuotaPause: 重按失败/未生效时保留「曾离开」记号，下一轮仍会重按而不是清账', async () => {
  const { reconcileTempQuotaPause } = await import('./tuner-core.mjs');
  const { paths, calls } = await tempQuotaFixture();
  await writeFile(paths.providers, JSON.stringify({ providers: [], deleted: [] }));
  const st = { tempQuotaPaused: pausedRecord() };
  const logs = [];
  const log = (...a) => logs.push(a.join(' '));
  const prevBin = process.env.MAGPIE_BIN, prevMatch = process.env.FAKE_FAIL_MATCH, prevMode = process.env.FAKE_FAIL_MODE;
  process.env.MAGPIE_BIN = join(paths.base, '..', 'fake-magpie.mjs');
  try {
    await reconcileTempQuotaPause(paths, withDefaults(null), st, [], log); // 它不见了
    assert.equal(st.tempQuotaPaused.igrok.missingRounds, 1);
    // 重建（全模型），重按命令在写盘前失败
    await writeFile(paths.providers, JSON.stringify({ providers: [{ id: 'igrok', models: ['a'], edited: 't2' }], deleted: [] }));
    process.env.FAKE_FAIL_MATCH = 'provider models igrok none';
    process.env.FAKE_FAIL_MODE = 'before';
    await reconcileTempQuotaPause(paths, withDefaults(null), st, [], log);
    assert.ok(st.tempQuotaPaused.igrok, '重按失败不能把记录清掉');
    assert.equal(st.tempQuotaPaused.igrok.missingRounds, 1, '失败后必须保留「曾离开」记号');
    // 失败放行：下一轮仍按 wasMissing 重按成功，然后才清记号
    delete process.env.FAKE_FAIL_MATCH;
    const r = await reconcileTempQuotaPause(paths, withDefaults(null), st, [], log);
    assert.deepEqual(r.paused, ['igrok'], '下一轮仍要重按，不能被当成人工恢复');
    assert.ok(st.tempQuotaPaused.igrok);
    assert.equal(st.tempQuotaPaused.igrok.missingRounds, undefined);
    assert.equal(JSON.parse(await readFile(paths.providers, 'utf8')).providers[0].noModels, true);
    assert.ok(!logs.some((l) => l.includes('模型已恢复') && l.includes('清掉暂停记录')), '失败路径不能走到人工恢复清账');
    assert.ok((await readCalls(calls)).filter((a) => a[1] === 'models').length >= 2);
  } finally {
    if (prevBin === undefined) delete process.env.MAGPIE_BIN; else process.env.MAGPIE_BIN = prevBin;
    if (prevMatch === undefined) delete process.env.FAKE_FAIL_MATCH; else process.env.FAKE_FAIL_MATCH = prevMatch;
    if (prevMode === undefined) delete process.env.FAKE_FAIL_MODE; else process.env.FAKE_FAIL_MODE = prevMode;
  }
});

test('reconcileTempQuotaPause: 曾离开且模型又暴露，但新鲜读数已恢复 → 清账不重按', async () => {
  const { reconcileTempQuotaPause } = await import('./tuner-core.mjs');
  const { paths, calls } = await tempQuotaFixture();
  await writeFile(paths.providers, JSON.stringify({ providers: [], deleted: [] }));
  const st = { tempQuotaPaused: pausedRecord() };
  const prevBin = process.env.MAGPIE_BIN;
  process.env.MAGPIE_BIN = join(paths.base, '..', 'fake-magpie.mjs');
  try {
    await reconcileTempQuotaPause(paths, withDefaults(null), st, [], () => {});
    await writeFile(paths.providers, JSON.stringify({ providers: [{ id: 'igrok', models: ['a'], edited: 't2' }], deleted: [] }));
    await writeFile(paths.quotas, JSON.stringify(tempQuotaRow('$9.00')));
    const r = await reconcileTempQuotaPause(paths, withDefaults(null), st, [], () => {});
    assert.deepEqual(r.paused, []);
    assert.deepEqual(r.resumed, []);
    assert.deepEqual(st.tempQuotaPaused, {}, '额度已恢复时不再重按，直接清账');
    assert.equal((await readCalls(calls)).length, 0, '恢复后不发任何命令');
  } finally {
    if (prevBin === undefined) delete process.env.MAGPIE_BIN; else process.env.MAGPIE_BIN = prevBin;
  }
});

test('reconcileTempQuotaPause: 曾离开后回来、无新鲜读数 → 也重按；重按后刷新 at 并能在删除时及时清账', async () => {
  const { reconcileTempQuotaPause } = await import('./tuner-core.mjs');
  const { paths, calls } = await tempQuotaFixture();
  await writeFile(paths.quotas, JSON.stringify({})); // 没有任何读数
  await writeFile(paths.providers, JSON.stringify({ providers: [], deleted: [] }));
  const st = { tempQuotaPaused: pausedRecord() };
  const prevBin = process.env.MAGPIE_BIN;
  process.env.MAGPIE_BIN = join(paths.base, '..', 'fake-magpie.mjs');
  try {
    await reconcileTempQuotaPause(paths, withDefaults(null), st, [], () => {});
    await writeFile(paths.providers, JSON.stringify({ providers: [{ id: 'igrok', models: ['a'], edited: 't2' }], deleted: [] }));
    const r = await reconcileTempQuotaPause(paths, withDefaults(null), st, [], () => {});
    assert.deepEqual(r.paused, ['igrok'], '没有新鲜读数证明恢复，就要重按');
    assert.ok(Date.parse(st.tempQuotaPaused.igrok.at) >= Date.now() - 5000, '重按后 at 应刷新');
    assert.equal(JSON.parse(await readFile(paths.providers, 'utf8')).providers[0].noModels, true);
    // 用户随后删除 provider：deleted 记录晚于重按时间 → 立刻清账（即使它还在组里）
    await writeFile(paths.providers, JSON.stringify({
      providers: [],
      deleted: [{ id: 'igrok', at: new Date(Date.now() + 1000).toISOString() }],
    }));
    const logs = [];
    await reconcileTempQuotaPause(paths, withDefaults(null), st, [], (...a) => logs.push(a.join(' ')), ['igrok']);
    assert.equal(st.tempQuotaPaused.igrok, undefined, '删除记录晚于暂停时间就清账，不能被 known 挡住');
    assert.ok(logs.some((l) => l.includes('provider 已被删除')));
  } finally {
    if (prevBin === undefined) delete process.env.MAGPIE_BIN; else process.env.MAGPIE_BIN = prevBin;
  }
});

test('reconcileTempQuotaPause: 在组里但找不到记录超过 12 轮仍保留（组里还在路由）', async () => {
  const { reconcileTempQuotaPause } = await import('./tuner-core.mjs');
  const { paths } = await tempQuotaFixture();
  await writeFile(paths.providers, JSON.stringify({ providers: [], deleted: [] }));
  const st = { tempQuotaPaused: pausedRecord() };
  const prevBin = process.env.MAGPIE_BIN;
  process.env.MAGPIE_BIN = join(paths.base, '..', 'fake-magpie.mjs');
  try {
    for (let i = 0; i < 20; i++) await reconcileTempQuotaPause(paths, withDefaults(null), st, [], () => {}, ['igrok']);
    assert.ok(st.tempQuotaPaused.igrok, 'known 里还有它（组里在路由）就不能清');
  } finally {
    if (prevBin === undefined) delete process.env.MAGPIE_BIN; else process.env.MAGPIE_BIN = prevBin;
  }
});


test('feedback cannot promote a depleted provider or count its picks against peers', () => {
  const cfg = withDefaults({});
  const members = ['a/m', 'b/m', 'c/m'];
  const good = { n: 100, ok: 100, calls: 100, okCount: 100, samples: [], failures: 0 };
  const run = (picks, enabled = true) => scoreGroup({ members }, {
    cfg: { ...cfg, expiring: { ...cfg.expiring, stopRouting: enabled } },
    usage: new Map(members.map(m => [m, good])), balances: new Map(), rates: new Map(),
    expiring: [{ providerId: 'a', available: 0.01, stopUsd: 0.02, usd: 0, expiresAt: Date.now() + 60000 }],
    shares: { eligible: true, counts: new Map([['a/m', picks], ['b/m', 60], ['c/m', 10]]) },
  });
  const [dry, b, c] = run(1);
  assert.equal(dry.weight, cfg.minWeight);
  assert.equal(dry.feedback, undefined);
  assert.ok(b.feedback < 1 && c.feedback > 1);
  assert.deepEqual(run(70).slice(1).map(x => x.weight), [b.weight, c.weight]);
  assert.ok(run(1, false)[0].weight > cfg.minWeight);
});
