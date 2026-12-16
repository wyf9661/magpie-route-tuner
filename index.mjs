// route-tuner: Magpie 插件 —— 给自动组算权重，交给 magpie 的 routing=weight 去分发。
//
// 为什么这么做：magpie 的分组本来就支持 routing=weight + weight=<model>=<n>（1..1000），
// 按权重抽样；stays=auto 会让一个会话留在答过它的账号上，直到缓存不值得留。
// 插件只负责「算权重」，不参与转发、不改源码，切换天然发生在两次请求之间。
//
// 打分（都是相对量，不跨站比绝对余额）：
//   质量 = 带组内先验收缩的近期成功率 × 延迟系数
//   余额 = 有效 USD 余额的对数相对因子；插件 provider 没有 USD 时用 quotas 里的
//          credits 余额 / usage 里的 credits 消耗算 runway，同样参与因子与低余额封顶
//   价格 = 该站这个模型的倍率（magpie provider 输出里的 · 0.05x），越便宜越高；
//          插件 provider 没有倍率标签时保持中性，可用 config.rates 手工指定
//   weight = minWeight × (score / 组内最高分)^gamma，上限 minWeight×maxRatio
// 未测试成员拿最低探针，已失败成员拿较小探针；健康成员的最高权重受 maxRatio 限制。
//
// 到期保障：读 newapi-checkin 的临时额度（也可在 config.expiring.manual 里手写），
//   临期（默认 24h 内）加权；进入硬窗口（默认 2h 内）就把该组切成 routing=order、
//   到期站置顶，用完/过期再恢复成 weight。newapi-checkin 已经在管的组会跳过，
//   两个插件不会互相覆盖。
//
// 配置 <magpie config>/route-tuner/config.json：
//   { enabled, intervalMinutes, windowHours, minWeight, maxRatio, gamma,
//     exponents:{quality,balance,price}, balanceRefUsd,
//     expiring:{hardHours,boostHours,boost,minUsd,hardPriority,manual:[]},
//     skipProviders:[], onlyGroups:[], dryRun:false,
//     lowBalanceRunwayDays:2, creditFloor:0,
//     rates:{ "<provider>": 0.05 }, balances:{ "<provider>": 12.5 },
//     creditBalances:{ "<provider>": 391 }, creditBurnRates:{ "<provider>": 430 } }
// 状态 <magpie config>/route-tuner/state.json（已应用的权重、临期覆盖、倍率缓存）。

import { mkdir, readFile, writeFile, rename, open, unlink, readdir, rmdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { scoreGroup, actualShares, attachRouteSignals } from "./scoring.mjs";

const PROVIDER = "route-tuner";
const MAGPIE_BIN = process.env.MAGPIE_BIN || "/opt/magpie/bin/magpie";
const GROUP_ROUTINGS = new Set(["smart", "order", "rotate", "usage", "pace", "weight", "free", "fast", "drain", "pace-drain", "cheap", "expiring", "free-cheap", "fit", "manual"]);
const MEMBER_RE = /^[A-Za-z0-9_.@-]+\/[A-Za-z0-9_.:@/-]+$/;
const RATE_CACHE_MS = 60 * 60 * 1000;

const log = (...a) => console.log("[route-tuner]", ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

const finite = (value, fallback) => Number.isFinite(Number(value)) ? Number(value) : fallback;
const DEFAULTS = {
  enabled: false,
  intervalMinutes: 5,
  windowHours: 72,
  halfLifeHours: 24,
  balanceMode: "rank",
  minWeight: 8,
  maxRatio: 3,
  restingWeight: 4,
  priorSamples: 4,
  balanceScale: 0.35,
  balanceMinFactor: 0.6,
  balanceMaxFactor: 1.4,
  lowBalanceUsd: 1,
  lowBalanceRunwayDays: 2,
  creditFloor: 0,
  warmupSuccesses: 3,
  warmupMaxRatio: 2,
  feedback: { enabled: true, samples: 150, strength: 0.3, minSamples: 40 },
  stays: "turn",
  staysGroups: {},
  gamma: 0.6,
  hysteresis: 2,
  exponents: { quality: 1.0, balance: 1.0, price: 1.0 },
  metrics: { minSamples: 5, weights: { ttft: 0.35, firstText: 0.15, duration: 0.2, endToEnd: 0.15, speed: 0.15 } },
  health: { minSamples: 5, minSuccessRate: 0.75, failureStreak: 3, streakWindowMinutes: 60, recoverySuccesses: 3 },
  secondaryMax: 1.25,
  balanceRefUsd: 20,
  expiring: { hardHours: 2, boostHours: 24, boost: 2.0, minUsd: 0.3, hardPriority: false, manual: [] },
  skipProviders: [],
  onlyGroups: [],
  dryRun: false,
  rates: {},
  balances: {},
  creditBalances: {},
  creditBurnRates: {},
};

// ---------------------------------------------------------------------------
// 文件
// ---------------------------------------------------------------------------
function pathsOf(directory) {
  const base = join(directory, "route-tuner");
  return {
    base,
    config: join(base, "config.json"),
    state: join(base, "state.json"),
    usage: join(directory, "usage.jsonl"),
    quotas: join(directory, "quotas.json"),
    providers: join(directory, "providers.json"),
    checkin: join(directory, "newapi-checkin", "state.json"),
    routing: join(directory, "routing"),
  };
}

async function readJson(path, fallback) {
  try { return JSON.parse(await readFile(path, "utf8")); } catch { return fallback; }
}

async function writeJsonAtomic(path, value, mode = 0o600) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${randomUUID()}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, 2), { mode });
  await rename(tmp, path);
}

function withDefaults(cfg) {
  const merged = { ...DEFAULTS, ...(cfg ?? {}) };
  merged.exponents = {
    quality: clamp(finite(cfg?.exponents?.quality, DEFAULTS.exponents.quality), 0, 4),
    balance: clamp(finite(cfg?.exponents?.balance, DEFAULTS.exponents.balance), 0, 2),
    price: clamp(finite(cfg?.exponents?.price, DEFAULTS.exponents.price), 0, 2),
  };
  merged.metrics = { ...DEFAULTS.metrics, ...(cfg?.metrics ?? {}) };
  merged.metrics.weights = Object.fromEntries(Object.entries({ ...DEFAULTS.metrics.weights, ...(cfg?.metrics?.weights ?? {}) })
    .map(([key, value]) => [key, clamp(finite(value, DEFAULTS.metrics.weights[key] ?? 0), 0, 1)]));
  merged.health = { ...DEFAULTS.health, ...(cfg?.health ?? {}) };
  merged.expiring = { ...DEFAULTS.expiring, ...(cfg?.expiring ?? {}) };
  merged.feedback = { ...DEFAULTS.feedback, ...(cfg?.feedback ?? {}) };
  merged.lowBalanceRunwayDays = clamp(finite(merged.lowBalanceRunwayDays, DEFAULTS.lowBalanceRunwayDays), 0, 3650);
  merged.creditFloor = Math.max(0, finite(merged.creditFloor, DEFAULTS.creditFloor));
  merged.minWeight = clamp(Number.isFinite(Number(merged.minWeight)) ? Number(merged.minWeight) : DEFAULTS.minWeight, 1, 1000);
  merged.maxRatio = clamp(Number.isFinite(Number(merged.maxRatio)) ? Number(merged.maxRatio) : DEFAULTS.maxRatio, 1, 20);
  merged.gamma = clamp(finite(merged.gamma, DEFAULTS.gamma), 0.1, 1);
  merged.secondaryMax = clamp(Number.isFinite(Number(merged.secondaryMax)) ? Number(merged.secondaryMax) : 1.25, 1, 1.25);
  return merged;
}

// ---------------------------------------------------------------------------
// magpie CLI
// ---------------------------------------------------------------------------
function runMagpie(args, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    execFile(MAGPIE_BIN, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const detail = String(stderr || err.message || "").trim().split("\n")[0].slice(0, 200);
        reject(new Error(`magpie ${args.slice(0, 2).join(" ")} 失败: ${detail}`));
        return;
      }
      resolve(String(stdout ?? ""));
    });
  });
}

// 成员后面可能挂 "(not served)" / "(not served: 某站 is off)" / "(no member ready)"
function splitMember(raw) {
  const text = String(raw).trim();
  const m = text.match(/^(.*?)\s*\(([^)]*)\)\s*$/);
  if (!m) return { id: text, available: true };
  return { id: m[1].trim(), available: !/not served|no member ready/i.test(m[2]) };
}

function parseGroupsCli(text) {
  const groups = [];
  for (const line of String(text).split("\n")) {
    if (!line.trim()) continue;
    const m = line.match(/^\s*(.+?)\s{2,}((?:auto|group)\/\S+)\s+(.*)$/);
    if (!m) continue;
    const name = m[1].trim();
    const cliId = m[2];
    let rest = m[3].trim();
    let routing = "smart";
    let stays = "auto";
    const first = rest.split(/\s+/)[0];
    if (GROUP_ROUTINGS.has(first)) { routing = first; rest = rest.slice(first.length).trim(); }
    const st = rest.match(/^·\s*stays\s+(\S+)\s*/i);
    if (st) { stays = st[1]; rest = rest.slice(st[0].length).trim(); }
    rest = rest.replace(/^no member ready\s*/i, "");
    const parsed = rest.split(/\s*(?:·|→)\s*/).map(splitMember).filter((s) => MEMBER_RE.test(s.id));
    groups.push({
      name,
      cliId,
      routing,
      stays,
      members: parsed.map((s) => s.id),
      unavailable: new Set(parsed.filter((s) => !s.available).map((s) => s.id)),
    });
  }
  return groups;
}

function parseGroupLive(text) {
  let routing = null;
  let stays = null;
  const weights = {};
  const members = [];
  for (const line of String(text ?? "").split("\n")) {
    const route = line.match(/^\s*routing\s+(\S+)/i);
    if (route) routing = route[1];
    const affinity = line.match(/^\s*stays\s+(\S+)/i);
    if (affinity) stays = affinity[1];
    const member = line.match(/^\s*(?:models\s+)?\d+\s+(\S+\/\S+)(.*)$/i);
    if (member) {
      members.push(member[1]);
      const weight = member[2].match(/\bweight\s+(\d+)\s*$/i);
      if (weight) weights[member[1]] = Number(weight[1]);
    }
  }
  return { routing, stays, weights, members };
}

const sameWeights = (a, b, tol = 0, floor = 0) => {
  const ka = Object.keys(a ?? {}).sort(), kb = Object.keys(b ?? {}).sort();
  if (ka.length !== kb.length) return false;
  return ka.every((k, i) => {
    if (k !== kb[i]) return false;
    const x = Number(a[k]), y = Number(b[k]);
    // 低于正常下限的（幽灵/探针权重）必须精确相等，抖动阈值不能把它们吞掉
    if (Math.min(x, y) < floor) return x === y;
    return Math.abs(x - y) <= tol;
  });
};
const explicitWeights = (weights) => Object.fromEntries(
  Object.entries(weights ?? {}).filter(([, value]) => Number(value) !== 1),
);

// A plugin host restart can briefly hide the providers a plugin signs in to.
// `magpie group set` then persists the shorter member list it read (members
// of missing providers are left out), so a group that suddenly lost a member
// it had weights for is held back one round: a transient gap is gone by the
// next round, a real removal is still there and goes through then.
function shrinkGuard(prevWeights, members, watch) {
  const list = Array.isArray(members) ? members : [];
  const missing = Object.keys(prevWeights ?? {}).filter((m) => !list.includes(m));
  if (!missing.length) return { skip: false, missing, watch: null };
  const key = [...missing].sort().join(",");
  if (watch === key) return { skip: false, missing, watch: null };
  return { skip: true, missing, watch: key };
}

// ---------------------------------------------------------------------------
// provider 改名后，usage.jsonl / quotas.json 里的旧名字要靠 host 对回来
// ---------------------------------------------------------------------------
function buildProviderIndex(providersDoc, usageRows, extraIds = []) {
  const hostToId = new Map();
  for (const p of providersDoc?.providers ?? []) {
    for (const f of ["chat", "responses", "api", "baseAPI", "url"]) {
      const u = p?.[f];
      if (typeof u !== "string" || !u.startsWith("http")) continue;
      try { hostToId.set(new URL(u).host, p.id); } catch { /* 忽略 */ }
    }
  }
  const alias = new Map();
  for (const r of usageRows) {
    if (!r?.provider || !r?.host) continue;
    const id = hostToId.get(r.host);
    if (id && id !== r.provider) alias.set(r.provider, id);
  }
  // 组里的 provider 可能来自插件，不在 providers.json 里，一并算作已知 id
  return { ids: new Set([...(providersDoc?.providers ?? []).map((p) => p.id), ...extraIds]), alias };
}

function resolvePid(name, index) {
  if (!name) return name;
  if (index.ids.has(name)) return name;
  const byHost = index.alias.get(name);
  if (byHost) return byHost;
  // 旧名是现名的前缀且唯一（chatflows → chatflowsai）：认，但不猜多义
  const hits = [...index.ids].filter((id) => id.startsWith(name) && id !== name);
  return hits.length === 1 ? hits[0] : name;
}

// ---------------------------------------------------------------------------
// 信号：用量 / 余额 / 倍率 / 临期
// ---------------------------------------------------------------------------
function readUsageRows(text, windowHours) {
  const since = Date.now() - windowHours * 3600 * 1000;
  const rows = [];
  for (const line of String(text ?? "").split("\n")) {
    if (!line.trim()) continue;
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    const at = Date.parse(r.t);
    if (!Number.isFinite(at) || at < since) continue;
    rows.push(r);
  }
  return rows;
}

// 时间衰减：越近的调用越算数（半衰期默认 24h）。
// n/ok 是衰减后的权重和，calls/okCount 是整数计数（判"零成功"用）。
function usageStats(rows, index, halfLifeHours = 6) {
  const stats = new Map();
  const now = Date.now();
  const positive = (x) => typeof x === "number" && Number.isFinite(x) && x > 0 ? x : null;
  for (const r of [...rows].sort((a, b) => Date.parse(a.t) - Date.parse(b.t))) {
    // Caller cancellation and gateway side jobs are not site reliability observations.
    if (!r.provider || r.kind || Number(r.status) === 499 || !Number.isFinite(Number(r.status))) continue;
    const pid = resolvePid(r.observedProvider ?? r.provider, index);
    const model = r.served ?? r.model;
    if (!model || String(model).startsWith("group/")) continue;
    const key = String(model).startsWith(`${pid}/`) ? String(model) : `${pid}/${model}`;
    let s = stats.get(key);
    if (!s) { s = { n: 0, ok: 0, calls: 0, okCount: 0, latencies: [], samples: [], failures: 0, successStreak: 0, lastFailureAt: 0 }; stats.set(key, s); }
    const at = Date.parse(r.t);
    const ageH = Number.isFinite(at) ? Math.max(0, (now - at) / 3600000) : 0;
    const w = Math.pow(0.5, ageH / Math.max(1, halfLifeHours));
    s.n += w;
    s.calls++;
    if (Number(r.status) !== 200) {
      s.failures++;
      s.successStreak = 0;
      if (Number.isFinite(at)) s.lastFailureAt = at;
      continue;
    }
    s.failures = 0;
    s.successStreak++;
    s.ok += w;
    s.okCount++;
    const duration = positive(r.attempt_ms ?? r.ms);
    // Never substitute total duration for TTFT. Trace timings exclude earlier failovers.
    const ttft = positive(r.attempt_ttft_ms ?? (r.traceAttempts > 1 ? null : r.ttft_ms));
    const firstText = positive(r.first_text_ms);
    const singleAttempt = r.traceAttempts === undefined || r.traceAttempts === 1;
    const flow = duration && ttft && duration - ttft >= 50
      ? duration - ttft
      : (singleAttempt ? positive(r.flow_ms) : null);
    const speed = flow && Number(r.out) >= 32 ? Number(r.out) * 1000 / flow : null;
    const input = (Number(r.in) || 0) + (Number(r.cache_read) || 0) + (Number(r.cache_write) || 0);
    const size = input < 16000 ? "small" : input < 128000 ? "medium" : "large";
    const cache = input >= 16000 ? ((Number(r.cache_read) || 0) / input >= 0.5 ? "warm" : "cold") : "small";
    const profile = `${r.effort || "unknown"}|${size}|${cache}`;
    const output = Number(r.out) < 128 ? "short" : Number(r.out) < 1000 ? "medium" : "long";
    s.samples.push({ w, ttft, firstText, duration, speed, profile, completionProfile: `${profile}|${output}`, endToEnd: positive(r.routeEndToEndMs ?? r.ms), endToEndTtft: positive(r.routeEndToEndTtft ?? r.ttft_ms) });
    if (ttft) s.latencies.push(ttft);
  }
  return stats;
}

// Utility helpers live in scoring.mjs and are re-exported for isolated tests.


const median = (arr) => {
  if (!arr.length) return null;
  const a = [...arr].sort((x, y) => x - y);
  return a[Math.floor(a.length / 2)];
};

function parseUsdBalance(value, unit = "") {
  const explicitUsd = /^\s*(?:USD|US\$|\$)\s*$/i.test(String(unit));
  if (typeof value === "number") return explicitUsd ? Math.max(0, value) : null;
  if (typeof value !== "string") return null;
  const text = value.replace(/(?<=\d),(?=\d)/g, "");
  if (!explicitUsd && !/\bUSD\b|\$|\bdollars?\b/i.test(text)) return null;
  const match = text.match(/-?\d+(?:\.\d+)?/);
  const amount = match ? Number(match[0]) : NaN;
  return Number.isFinite(amount) ? Math.max(0, amount) : null;
}

function isFreshQuota(entry, now = Date.now(), maxAgeMs = 60 * 60_000) {
  const at = [entry?.at, entry?.readAt, entry?.checkedAt]
    .map((value) => Date.parse(value ?? ""))
    .find((value) => Number.isFinite(value));
  return Number.isFinite(at) && now >= at && now - at <= maxAgeMs;
}

async function loadBalances(paths, cfg, index) {
  const out = new Map(); // provider -> USD (>=0)
  for (const [pid, usd] of Object.entries(cfg.balances ?? {})) {
    if (Number.isFinite(Number(usd))) out.set(resolvePid(pid, index), Math.max(0, Number(usd)));
  }
  const q = await readJson(paths.quotas, null);
  for (const entry of Object.values(q ?? {})) {
    const quota = entry?.quota;
    if (!quota?.provider) continue;
    const pid = resolvePid(quota.provider, index);
    if (!isFreshQuota({ ...entry, readAt: entry?.readAt ?? quota?.readAt }, Date.now())) continue;
    const usd = parseUsdBalance(quota.balance, quota.unit);
    if (usd === null) continue;
    // Explicit config is a user override. Never replace it with an automatic
    // reading from quotas.json, even when the latter is numerically larger.
    if (!Object.prototype.hasOwnProperty.call(cfg.balances ?? {}, pid)) {
      out.set(pid, Math.max(out.get(pid) ?? 0, usd));
    }
  }
  return out;
}

// magpie provider <id> 的输出里带 · 0.05x 倍率。只读倍率，不读模型名单：
// 名单会截断（"… 4 more"）、会过期、站点随时加模型，按它判"幽灵成员"会误伤。
// 谁真的答不上来，用量里的零成功会说话。
async function loadRates(paths, state, cfg, providerIds) {
  const cache = state.rates ?? {};
  const now = Date.now();
  const rates = new Map();
  providerIds = [...new Set(providerIds ?? [])].filter((id) => /^[a-z0-9][a-z0-9._-]*$/i.test(id));
  for (const pid of providerIds) {
    if (cfg.dryRun) {
      rates.set(pid, Number.isFinite(Number(cfg.rates?.[pid])) ? Number(cfg.rates[pid]) : (cache[pid]?.rate ?? 1));
      continue;
    }
    const hit = cache[pid];
    if (hit && now - Date.parse(hit.at) < RATE_CACHE_MS) { rates.set(pid, hit.rate); continue; }
    try {
      const text = await runMagpie(["provider", pid], 20000);
      const m = text.match(/·\s*([0-9]+(?:\.[0-9]+)?)x/);
      const rate = m ? Number(m[1]) : 1;
      rates.set(pid, rate);
      cache[pid] = { rate, at: new Date().toISOString() };
    } catch {
      rates.set(pid, cfg.rates?.[pid] ?? 1);
    }
  }
  // 手写倍率优先级最高：key 站没有 · Nx 标签，自动抓又抓不到（/models 403 或没有 pricing），
  // 只剩这条路能表达"这家贵/便宜"。
  for (const [pid, rate] of Object.entries(cfg.rates ?? {})) {
    if (Number.isFinite(Number(rate))) rates.set(resolvePid(pid, { ...state, ids: new Set(providerIds), alias: new Map() }), Number(rate));
  }
  state.rates = cache;
  return rates;
}

// Plugin providers (WorkBuddy 等) 的额度以 credits 记账，没有 USD 的 balance 字段。
// quotas.json 的 windows[] 里 Total credits 是总量口径（Credits + Extra credits 已包含在内），
// 不能把几个窗口相加。amount 是已用、limit 是总额，剩余 = limit - amount。
// 同一 provider 多账号时取最小剩余：路由只认 provider/model，最穷的账号同样会被抽到。
function parseCreditBalance(entry, now = Date.now(), maxAgeMs = 60 * 60_000) {
  const q = entry?.quota;
  if (!q?.provider || !isFreshQuota({ ...entry, readAt: entry?.readAt ?? q?.readAt }, now, maxAgeMs)) return null;
  const windows = Array.isArray(q.windows) ? q.windows : [];
  const isCredit = (w) => {
    const unit = String(w?.unit ?? "").trim();
    return unit ? /^credits?$/i.test(unit) : /credits?/i.test(String(w?.name ?? ""));
  };
  const remainingOf = (w) => {
    const limit = Number(w?.limit), amount = Number(w?.amount);
    return Number.isFinite(limit) && Number.isFinite(amount) ? Math.max(0, limit - amount) : null;
  };
  const total = windows.find((w) => isCredit(w) && /total/i.test(String(w.name)));
  if (total) return remainingOf(total);
  const rest = windows.filter(isCredit).map(remainingOf).filter((x) => x !== null);
  // 没有 balance/unit 标识时仍接受明确写了 credits 的 quota.balance。
  const raw = q.balance;
  const text = typeof raw === "string" ? raw : String(raw ?? "");
  if (raw !== undefined && /credits?/i.test(`${text} ${q.unit ?? ""}`)) {
    const m = text.replace(/(?<=\d),(?=\d)/g, "").match(/-?\d+(?:\.\d+)?/);
    const n = m ? Number(m[0]) : NaN;
    if (Number.isFinite(n) && n >= 0) rest.push(n);
  }
  return rest.length ? Math.max(...rest) : null;
}

async function loadCredits(paths, cfg, index, usageRows) {
  const out = new Map(); // pid -> { remaining, burnPerDay, runwayDays }
  const put = (pid, remaining, manual) => {
    if (!pid || remaining === null || !Number.isFinite(remaining)) return;
    const prev = out.get(pid);
    if (prev && (manual || prev.manual)) return; // 手工覆盖优先；多账号取最小剩余
    out.set(pid, { remaining: prev ? Math.min(prev.remaining, remaining) : remaining, manual: Boolean(manual) });
  };
  for (const [pid, value] of Object.entries(cfg.creditBalances ?? {})) {
    const n = Number(value);
    if (Number.isFinite(n) && n >= 0) put(resolvePid(pid, index), n, true);
  }
  const q = await readJson(paths.quotas, null);
  for (const entry of Object.values(q ?? {})) {
    const remaining = parseCreditBalance(entry);
    put(resolvePid(entry?.quota?.provider, index), remaining, false);
  }
  if (out.size) {
    const burn = new Map();
    for (const r of usageRows) {
      const pid = resolvePid(r?.observedProvider ?? r?.provider, index);
      const c = Number(r?.credits);
      if (pid && Number.isFinite(c) && c > 0) burn.set(pid, (burn.get(pid) ?? 0) + c);
    }
    const days = Math.max(0.04, finite(cfg.windowHours, 24) / 24);
    for (const [pid, info] of out) {
      const manual = Number(cfg.creditBurnRates?.[pid]);
      const perDay = Number.isFinite(manual) && manual >= 0 ? manual : (burn.get(pid) ?? 0) / days;
      info.burnPerDay = perDay;
      info.runwayDays = perDay > 0 ? info.remaining / perDay : Infinity;
    }
  }
  return out;
}

async function loadExpiring(paths, cfg) {
  const out = [];
  const st = await readJson(paths.checkin, null);
  for (const acc of Object.values(st?.accounts ?? {})) {
    const tq = acc?.tempQuota;
    const checkedAt = Date.parse(tq?.checkedAt ?? "");
    if (!tq?.expiresAt || tq.action === "error" || !Number.isFinite(checkedAt)
      || Date.now() < checkedAt || Date.now() - checkedAt > 15 * 60_000) continue;
    const at = Date.parse(tq.expiresAt);
    if (!Number.isFinite(at) || at < Date.now()) continue;
    const usd = Number(tq.expiringAvailableUsd ?? tq.availableUsd ?? 0);
    if (usd > 0) out.push({ providerId: acc.providerId, usd, expiresAt: at });
  }
  for (const e of cfg.expiring?.manual ?? []) {
    const at = Date.parse(e.expiresAt);
    if (Number.isFinite(at) && at > Date.now()) out.push({ providerId: e.providerId, usd: Number(e.usd ?? 0), expiresAt: at });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 打分
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// 应用
// ---------------------------------------------------------------------------
async function applyGroup(cliId, routing, weights, members, stays) {
  const args = ["group", "set", cliId, `routing=${routing}`];
  if (stays) args.push(`stays=${stays}`);
  if (routing === "order" && members?.length) args.push(`models=${members.join(",")}`);
  if (weights && Object.keys(weights).length) {
    args.push(`weight=${Object.entries(weights).map(([m, w]) => `${m}=${w}`).join(",")}`);
  }
  await runMagpie(args, 30000);
}

async function runOnce(paths, state) {
  const raw = await readJson(paths.config, null);
  if (!raw || typeof raw !== "object") return "invalid-config";
  const cfg = withDefaults(raw);
  if (cfg.enabled !== true) return "disabled";
  const dryRun = cfg.dryRun === true;
  const workingState = dryRun ? structuredClone(state ?? {}) : state;

  const groups = parseGroupsCli(await runMagpie(["groups"], 30000));
  if (!groups.length) { log("没解析到任何组"); return "no-groups"; }
  const groupProviders = groups.flatMap((g) => g.members.map((m) => m.split("/")[0]));

  const providersDoc = await readJson(paths.providers, null);
  let usageText = "";
  try { usageText = await readFile(paths.usage, "utf8"); } catch { /* 没用量就从零开始 */ }
  const usageRows = readUsageRows(usageText, cfg.windowHours);
  const index = buildProviderIndex(providersDoc, usageRows, groupProviders);

  const routeRows = [];
  try {
    const names = (await readdir(paths.routing)).filter(n => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(n)).sort().slice(-8);
    const cutoff = Date.now() - cfg.windowHours * 3600_000;
    for (const name of names) {
      let text = "";
      try { text = await readFile(join(paths.routing, name), "utf8"); } catch { continue; }
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        try { const row = JSON.parse(line); if (Date.parse(row.time) >= cutoff) routeRows.push(row); } catch { /* partial final line */ }
      }
    }
  } catch { /* routing trace may be disabled or unavailable */ }
  const weightedRefs = new Set(groups.map((g) => g.cliId));
  const signals = attachRouteSignals(usageRows, routeRows, index, weightedRefs);
  const usage = usageStats(signals, index, cfg.halfLifeHours ?? 6);
  const balances = await loadBalances(paths, cfg, index);
  const credits = await loadCredits(paths, cfg, index, usageRows);
  const expiring = await loadExpiring(paths, cfg);
  const rates = await loadRates(paths, workingState, cfg, groupProviders);

  workingState.applied ??= {};
  workingState.overrides ??= {};
  const only = new Set(cfg.onlyGroups ?? []);
  const skip = new Set(cfg.skipProviders ?? []);

  const report = { tuned: 0, unchanged: 0, overridden: 0, skipped: 0 };
  for (const g of groups) {
    if (g.members.length < 2) { report.skipped++; continue; }
    if (g.routing === "manual") { report.skipped++; continue; }
    if (only.size && !only.has(g.cliId)) { report.skipped++; continue; }
    if (g.members.every((m) => skip.has(m.split("/")[0]))) { report.skipped++; continue; }
    workingState.shrinkWatch ??= {};
    const guard = shrinkGuard(workingState.applied?.[g.cliId]?.weights, g.members, workingState.shrinkWatch[g.cliId]);
    if (guard.watch) workingState.shrinkWatch[g.cliId] = guard.watch;
    else delete workingState.shrinkWatch[g.cliId];
    if (guard.skip) {
      log(`${g.cliId}: 成员目录不完整（缺 ${guard.missing.join(",")}），本轮先不写`);
      report.skipped++;
      continue;
    }

    // 临期硬保障：把快到期的站置顶，走 order
    const hard = cfg.expiring.hardPriority
      ? expiring
        .filter((e) => e.usd >= cfg.expiring.minUsd && e.expiresAt - Date.now() <= cfg.expiring.hardHours * 3600000)
        .map((e) => e.providerId)
        .filter((pid) => g.members.some((m) => m.split("/")[0] === pid && !g.unavailable?.has(m)) && !skip.has(pid))
      : [];

    if (hard.length) {
      // `groups` leaves out members a provider does not expose, but
      // `group set models=…` rewrites the whole member list. Order the
      // daemon's full list so a pinned provider cannot drop the others.
      let all = g.members;
      if (!cfg.dryRun) {
        try { const live = parseGroupLive(await runMagpie(["group", g.cliId], 30000)); if (live.members.length) all = live.members; } catch { /* fall back to the visible list */ }
      }
      const ordered = [
        ...all.filter((m) => hard.includes(m.split("/")[0])),
        ...all.filter((m) => !hard.includes(m.split("/")[0])),
      ];
      workingState.overrides[g.cliId] ??= {
        prevRouting: g.routing,
        prevWeights: workingState.applied[g.cliId]?.weights ?? {},
        at: new Date().toISOString(),
      };
      const expectedStays = cfg.staysGroups?.[g.cliId] ?? cfg.stays;
      const changed = g.routing !== "order" || g.stays !== expectedStays || ordered.join(",") !== g.members.join(",");
      if (changed) {
        if (cfg.dryRun) log(`[dry-run] ${g.cliId} order 置顶 ${hard.join(",")}`);
        else {
          await applyGroup(g.cliId, "order", null, ordered, expectedStays);
          const saved = parseGroupLive(await runMagpie(["group", g.cliId], 30000));
          if (saved.routing !== "order" || saved.stays !== expectedStays
            || ordered.length > saved.members.length
            || ordered.some((member, i) => saved.members[i] !== member)) {
            throw new Error("group order readback mismatch");
          }
        }
        report.overridden++;
        log(`${g.cliId}: 临期保障 → order，置顶 ${hard.join(",")}`);
      } else report.unchanged++;
      continue;
    }

    const shares = actualShares(signals, g, index, cfg.feedback?.samples ?? 150);
    // 每个组可以单独指定 stays：便宜/短上下文的模型可以 off（每次重选），
    // 长上下文的留 turn（一轮之内不换，省缓存）。
    const stays = cfg.staysGroups?.[g.cliId] ?? cfg.stays;
    const rows = scoreGroup(g, { usage, balances, credits, rates, expiring, cfg, shares });
    const pulled = rows.filter((r) => r.feedback && (r.feedback > 1.15 || r.feedback < 0.85))
      .map((r) => `${r.member.split("/")[0]}:${r.feedback.toFixed(2)}`);
    if (pulled.length) log(`${g.cliId}: 闭环校正 ${pulled.join(" ")}（样本 ${shares.total}）`);
    const resting = rows.filter((r) => r.resting).map((r) => `${r.member}(${r.okCount}/${r.calls},weight=${r.weight})`);
    if (resting.length) log(`${g.cliId}: 恢复/未测试成员 ${resting.join(",")}`);
    workingState.decisions ??= {};
    workingState.decisions[g.cliId] = {
      at: new Date().toISOString(), initialChoices: shares.total,
      members: rows.map(r => ({
        member: r.member, available: r.available, degraded: r.degraded,
        calls: r.calls, successes: r.okCount, successRate: r.succ,
        successStreak: r.successStreak, lastFailureAt: r.lastFailureAt,
        balanceUsd: r.balance, balanceFactor: r.balFactor, lowBalance: r.lowBalance,
        creditRemaining: r.creditRemaining, creditBurnPerDay: r.creditBurnPerDay, creditRunwayDays: r.creditRunwayDays,
        quality: r.qualityScore, score: r.score, weight: r.weight,
        initialChoices: shares.counts.get(r.member) ?? 0,
      })),
    };
    const weights = {};
    for (const r of rows) if (!skip.has(r.pid)) weights[r.member] = r.weight;
    if (rows.some(r => skip.has(r.pid))) { report.skipped++; continue; }

    if (workingState.overrides[g.cliId]) {
      delete workingState.overrides[g.cliId];
      log(`${g.cliId}: 临期结束，恢复 weight`);
    }

    let live = null;
    try { live = parseGroupLive(await runMagpie(["group", g.cliId], 30000)); } catch { /* apply below if unavailable */ }
    const prev = workingState.applied[g.cliId];
    // 权重抖一两个点不重写，避免每 5 分钟都在动 providers.json
    if (prev && prev.routing === "weight" && g.routing === "weight"
      && prev.stays === stays && g.stays === stays
      && live && live.routing === "weight" && live.stays === stays
      && sameWeights(explicitWeights(live.weights), explicitWeights(prev.weights), 0, cfg.minWeight)
      && sameWeights(explicitWeights(prev.weights), explicitWeights(weights), cfg.hysteresis, cfg.minWeight)) {
      report.unchanged++;
      continue;
    }

    if (cfg.dryRun) {
      log(`[dry-run] ${g.cliId} weight ${rows.map((r) => `${r.member.split("/")[0]}=${r.weight}`).join(" ")}`);
      report.tuned++;
      continue;
    }
    try {
      await applyGroup(g.cliId, "weight", weights, null, stays);
      // 落盘是异步的：写完立刻读 providers.json 读到的是旧数据，会误判 mismatch、
      // 记不上 applied、下一轮全量重写（写竞争的主要来源）。回读以 CLI 的 daemon
      // 内存态为准：解析 magpie group <id> 输出里各成员的 weight。
      try {
        const out = await runMagpie(["group", g.cliId], 30000);
        const saved = parseGroupLive(out);
        // Magpie omits the default weight=1 from its human output, and
        // `group <id>` lists members `groups` leaves out (a model a provider
        // does not expose: "not served: not exposed … skipped"). Require every
        // member we wrote to be present and exact; allow the daemon to list more.
        const expected = Object.fromEntries(Object.entries(weights).filter(([, weight]) => Number(weight) !== 1));
        const expectedMembers = [...g.members].sort();
        const savedMembers = [...saved.members].sort();
        if (saved.routing !== "weight" || saved.stays !== stays
          || !expectedMembers.every((member) => savedMembers.includes(member))
          || Object.entries(expected).some(([member, weight]) => saved.weights[member] !== weight)) {
          throw new Error("group readback mismatch");
        }
      } catch (e) {
        throw e;
      }
      workingState.applied[g.cliId] = { routing: "weight", weights, stays, at: new Date().toISOString() };
      report.tuned++;
      log(`${g.cliId}: weight ${rows.map((r) => `${r.member.split("/")[0]}=${r.weight}`).join(" ")}`);
    } catch (e) {
      log(`${g.cliId}: 应用失败 ${e.message}`);
    }
    await sleep(20);
  }

  workingState.lastRunAt = new Date().toISOString();
  workingState.lastReport = report;
  if (!dryRun) await writeJsonAtomic(paths.state, workingState);
  log(`本轮：调整 ${report.tuned}，未变 ${report.unchanged}，临期保障 ${report.overridden}，跳过 ${report.skipped}`);
  return report;
}

// ---------------------------------------------------------------------------
// 调度
// ---------------------------------------------------------------------------
async function acquireLease(paths) {
  await mkdir(paths.base, { recursive: true, mode: 0o700 });
  const dir = join(paths.base, "scheduler.lock.d");
  const owner = join(dir, "owner.json");
  for (let attempt = 0; attempt < 3; attempt++) {
    const token = randomUUID();
    try {
      await mkdir(dir, { mode: 0o700 });
      await writeFile(owner, JSON.stringify({ pid: process.pid, token }), { mode: 0o600 });
      return { close: async () => {}, dir, owner, token };
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      let lock;
      try { lock = JSON.parse(await readFile(owner, "utf8")); } catch { continue; }
      try { process.kill(lock.pid, 0); return null; }
      catch (err) { if (err.code !== "ESRCH") return null; }
      const stale = `${dir}.stale-${randomUUID()}`;
      try {
        await rename(dir, stale);
        await unlink(join(stale, "owner.json")).catch(() => {});
        await rmdir(stale).catch(() => {});
      } catch (err) { if (err.code !== "ENOENT") return null; }
    }
  }
  return null;
}

async function releaseLease(lease) {
  if (!lease) return;
  try {
    const lock = JSON.parse(await readFile(lease.owner, "utf8"));
    if (lock.token === lease.token) {
      const released = `${lease.dir}.released-${randomUUID()}`;
      await rename(lease.dir, released);
      await rmdir(released).catch(() => {});
    }
  } catch { /* reclaimed or already released */ }
  await lease.close().catch(() => {});
}


let timer = null;
let running = false;

async function server(input) {
  const directory = typeof input?.directory === "string" && input.directory
    ? input.directory
    : join(process.env.HOME ?? "/root", ".config", "magpie");
  const paths = pathsOf(directory);

  const tick = async () => {
    if (running) return;
    running = true;
    let lease;
    try {
      const preflight = withDefaults(await readJson(paths.config, null));
      if (preflight.enabled !== true) return;
      if (preflight.dryRun === true) {
        const state = (await readJson(paths.state, null)) ?? {};
        await runOnce(paths, state);
        return;
      }
      lease = await acquireLease(paths);
      if (!lease) return;
      const state = (await readJson(paths.state, null)) ?? {};
      await runOnce(paths, state);
    } catch (e) {
      log("运行失败:", e.message);
    } finally {
      if (lease) await releaseLease(lease);
      running = false;
    }
  };

  if (!timer) {
    const cfg = withDefaults(await readJson(paths.config, null));
    const every = clamp(Number(cfg.intervalMinutes) || 5, 1, 120) * 60_000;
    timer = setInterval(tick, every);
    timer.unref?.();
    setTimeout(tick, 45_000).unref?.();
    log(`已加载，配置目录 ${paths.base}，每 ${every / 60000} 分钟算一次`);
  }

  return {
    config: async (cfg) => {
      cfg.provider ??= {};
      cfg.provider[PROVIDER] ??= { name: "路由调优", npm: "@ai-sdk/openai-compatible", api: "", models: {} };
    },
    auth: {
      provider: PROVIDER,
      methods: [{
        type: "api",
        label: "无需登录（配置在 route-tuner/config.json）",
        keyless: true,
        authorize: async () => ({ type: "success", key: "route-tuner", metadata: {} }),
      }],
      loader: async () => ({ apiKey: "route-tuner", fetch: globalThis.fetch }),
      usage: async () => {
        const state = await readJson(paths.state, null);
        return { windows: [], note: state?.lastRunAt ? `上次计算 ${state.lastRunAt}` : "尚未运行" };
      },
    },
    provider: { id: PROVIDER, models: async () => ({}) },
  };
}

export default { id: PROVIDER, server };
export { scoreGroup, actualShares, attachRouteSignals };
export const __test = { parseGroupsCli, parseGroupLive, parseUsdBalance, parseCreditBalance, loadBalances, loadCredits, isFreshQuota, splitMember, scoreGroup, actualShares, attachRouteSignals, usageStats, sameWeights, withDefaults, clamp, buildProviderIndex, resolvePid, readUsageRows, shrinkGuard };
