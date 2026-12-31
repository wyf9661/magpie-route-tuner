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

import { mkdir, readFile, writeFile, rename, open, unlink, rmdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { performance } from "node:perf_hooks";
import { clampContext, contextPolicy, estimateInputTokens, parseContextRefusal, isContextRefusal, classifyRefusal } from "./context-policy.mjs";
import { collectLogWindow } from "./log-window.mjs";
import { scoreGroup, actualShares, attachRouteSignals } from "./scoring.mjs";

const PROVIDER = "route-tuner";
const MAGPIE_BIN = process.env.MAGPIE_BIN || "/opt/magpie/bin/magpie";
const GROUP_ROUTINGS = new Set(["smart", "order", "rotate", "usage", "pace", "weight", "free", "fast", "drain", "pace-drain", "cheap", "expiring", "free-cheap", "fit", "manual"]);
const MEMBER_RE = /^[A-Za-z0-9_.@-]+\/[A-Za-z0-9_.:@ /-]+$/;
// magpie provider.IsPattern: a "free:" or "re:" prefix, or a "*" anywhere.
const isPatternText = (s) => {
  const p = String(s ?? "").trim();
  return p.startsWith("free:") || p.startsWith("re:") || p.includes("*");
};
// magpie provider.CleanPattern: trim, drop a leading "magpie/" (also after
// "free:"), reject a model id that is not a pattern. "" for an empty entry.
function cleanPattern(value) {
  let p = String(value ?? "").trim();
  if (p.startsWith("magpie/")) p = p.slice(7);
  if (p.startsWith("free:")) {
    let scope = p.slice(5).trim();
    if (scope.startsWith("magpie/")) scope = scope.slice(7);
    if (!scope || scope.startsWith("free:")) return null;
    p = `free:${scope}`;
  }
  if (!p) return "";
  return isPatternText(p) ? p : null;
}
const RATE_CACHE_MS = 60 * 60 * 1000;

const log = (...a) => console.log("[route-tuner]", ...a);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

const finite = (value, fallback) => Number.isFinite(Number(value)) ? Number(value) : fallback;
const positiveInteger = (value, fallback) => {
  const number = typeof value === "number" ? value
    : typeof value === "string" && value.trim() ? Number(value) : NaN;
  return Number.isFinite(number) && number > 0 ? Math.max(1, Math.floor(number)) : fallback;
};
const DEFAULTS = {
  enabled: false,
  intervalMinutes: 5,
  windowHours: 72,
  halfLifeHours: 24,
  balanceMode: "rank",
  minWeight: 8,
  maxRatio: 3,
  probeWeight: 2,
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
  // Keep new/recovered members from being starved by a mature high-weight peer.
  // This only caps excess healthy weight; it never raises a probe above probeWeight
  // or lowers the normal healthy floor below minWeight.
  exploration: { enabled: true, minShare: 0.1, minChoices: 3 },
  stays: "auto",
  staysGroups: {},
  gamma: 0.6,
  hysteresis: 2,
  exponents: { quality: 1.0, balance: 1.0, price: 1.0 },
  metrics: { minSamples: 5, weights: { ttft: 0.35, firstText: 0.15, duration: 0.2, endToEnd: 0.15, speed: 0.15 } },
  health: { minSamples: 5, minSuccessRate: 0.75, failureStreak: 2, streakWindowMinutes: 60, recoverySuccesses: 3, probeBackoffBaseMinutes: 5, probeBackoffCapMinutes: 60, slowTtftMs: 60000, slowTtftMinSamples: 5, slowTtftStreak: 2, slowCancelMs: 60000 },
  secondaryMax: 1.25,
  balanceRefUsd: 20,
  expiring: { hardHours: 2, boostHours: 24, boost: 2.0, minUsd: 0.3, stopUsd: 0.3, hardPriority: false, priorityShare: 0.2, stopRouting: true, manual: [] },
  // 上下文极限：从站点 400 学每站每模型的真实上限，onProvider 发送前压 max_tokens，
  // 学到的值经 magpie model context 回写——手配 contexts 从此可省。
  contexts: { ...contextPolicy(), writeBack: true, forgetDays: 60 },
  manage: { groups: {}, aliases: {}, patterns: {} },
  skipProviders: [],
  onlyGroups: [],
  dryRun: false,
  pruneStale: true,
  addMissing: true,
  staleProviderListMaxHours: 24,
  rates: {},
  balances: {},
  creditBalances: {},
  creditBurnRates: {},
  // Slow hosts (single-core ptrace/proot) need a bounded group pass. The
  // per-tick limits default to off; the production config enables them.
  scheduler: {
    groupsTimeoutMs: 180000,
    groupTimeoutMs: 60000,
    auxTimeoutMs: 60000,
    budgetMs: 0,
    maxGroupsPerTick: 0,
    groupReadEstimateMs: 20000,
    budgetMarginMs: 3000,
    activityMinutes: 30,
    failureMinutes: 30,
    prioritizeExpiring: true,
    maxRateReadsPerTick: 0,
    rateReadEstimateMs: 10000,
    maxContextWritesPerTick: 0,
    contextWriteEstimateMs: 10000,
    groupWriteReserveCount: 3,
  },
};

// ---------------------------------------------------------------------------
// 文件
// ---------------------------------------------------------------------------
const providersStatePath = () => process.env.MAGPIE_PROVIDERS_STATE
  || join(process.env.HOME ?? "/root", ".cache", "magpie", "providers-state.json");

function pathsOf(directory) {
  const base = join(directory, "route-tuner");
  return {
    base,
    config: join(base, "config.json"),
    state: join(base, "state.json"),
    usage: join(directory, "usage.jsonl"),
    quotas: join(directory, "quotas.json"),
    providers: join(directory, "providers.json"),
    pluginProviders: join(directory, "plugin-providers.json"),
    stateCache: providersStatePath(),
    checkin: join(directory, "newapi-checkin", "state.json"),
    accounts: join(directory, "newapi-checkin", "accounts.json"),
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

function normalizedHalfLife(hours) {
  const value = Number(hours);
  return Number.isFinite(value) && value > 0 ? Math.max(1, value) : DEFAULTS.halfLifeHours;
}

function withDefaults(cfg) {
  const merged = { ...DEFAULTS, ...(cfg ?? {}) };
  merged.halfLifeHours = normalizedHalfLife(merged.halfLifeHours);
  merged.exponents = {
    quality: clamp(finite(cfg?.exponents?.quality, DEFAULTS.exponents.quality), 0, 4),
    balance: clamp(finite(cfg?.exponents?.balance, DEFAULTS.exponents.balance), 0, 2),
    price: clamp(finite(cfg?.exponents?.price, DEFAULTS.exponents.price), 0, 2),
  };
  merged.metrics = { ...DEFAULTS.metrics, ...(cfg?.metrics ?? {}) };
  merged.metrics.weights = Object.fromEntries(Object.entries({ ...DEFAULTS.metrics.weights, ...(cfg?.metrics?.weights ?? {}) })
    .map(([key, value]) => [key, clamp(finite(value, DEFAULTS.metrics.weights[key] ?? 0), 0, 1)]));
  merged.health = { ...DEFAULTS.health, ...(cfg?.health ?? {}) };
  merged.health.failureStreak = positiveInteger(merged.health.failureStreak, DEFAULTS.health.failureStreak);
  merged.expiring = { ...DEFAULTS.expiring, ...(cfg?.expiring ?? {}) };
  merged.expiring.priorityShare = clamp(finite(merged.expiring.priorityShare, DEFAULTS.expiring.priorityShare), 0, 0.5);
  merged.contexts = { ...DEFAULTS.contexts, ...(cfg?.contexts ?? {}) };
  merged.manage = { ...DEFAULTS.manage, ...(cfg?.manage ?? {}) };
  merged.feedback = { ...DEFAULTS.feedback, ...(cfg?.feedback ?? {}) };
  merged.exploration = { ...DEFAULTS.exploration, ...(cfg?.exploration ?? {}) };
  merged.exploration.enabled = cfg?.exploration?.enabled !== false;
  merged.exploration.minShare = clamp(finite(merged.exploration.minShare, DEFAULTS.exploration.minShare), 0, 0.5);
  merged.exploration.minChoices = positiveInteger(merged.exploration.minChoices, DEFAULTS.exploration.minChoices);
  merged.scheduler = { ...DEFAULTS.scheduler, ...(cfg?.scheduler ?? {}) };
  for (const key of Object.keys(DEFAULTS.scheduler)) {
    const fallback = DEFAULTS.scheduler[key];
    if (typeof fallback === "boolean") {
      const value = cfg?.scheduler?.[key];
      merged.scheduler[key] = value === false || value === "false" || value === 0
        ? false : value === true || value === "true" || value === 1 ? true : fallback;
    } else {
      const value = cfg?.scheduler?.[key];
      const valid = value !== null && value !== undefined && typeof value !== "boolean"
        && !(typeof value === "string" && !value.trim());
      merged.scheduler[key] = valid ? Math.max(0, finite(value, fallback)) : fallback;
    }
  }
  merged.lowBalanceRunwayDays = clamp(finite(merged.lowBalanceRunwayDays, DEFAULTS.lowBalanceRunwayDays), 0, 3650);
  merged.creditFloor = Math.max(0, finite(merged.creditFloor, DEFAULTS.creditFloor));
  merged.minWeight = clamp(Number.isFinite(Number(merged.minWeight)) ? Number(merged.minWeight) : DEFAULTS.minWeight, 1, 1000);
  merged.maxRatio = clamp(Number.isFinite(Number(merged.maxRatio)) ? Number(merged.maxRatio) : DEFAULTS.maxRatio, 1, 20);
  const minWeightInt = Math.max(1, Math.floor(merged.minWeight));
  merged.probeWeight = clamp(Math.round(finite(merged.probeWeight, DEFAULTS.probeWeight)), 1, minWeightInt);
  merged.restingWeight = clamp(Math.round(finite(merged.restingWeight, DEFAULTS.restingWeight)), 1, minWeightInt);
  merged.gamma = clamp(finite(merged.gamma, DEFAULTS.gamma), 0.1, 1);
  merged.secondaryMax = clamp(Number.isFinite(Number(merged.secondaryMax)) ? Number(merged.secondaryMax) : 1.25, 1, 1.25);
  return merged;
}

// ---------------------------------------------------------------------------
// magpie CLI
// ---------------------------------------------------------------------------
const CLI_TIMEOUTS = { groups: 180000, group: 60000, aux: 60000 };
let cliTimeouts = { ...CLI_TIMEOUTS };
let observedGroupMs = 0;
let observedAuxMs = 0;

function configureCli(cfg) {
  const s = withDefaults(cfg).scheduler;
  cliTimeouts = {
    groups: Math.max(1000, finite(s.groupsTimeoutMs, CLI_TIMEOUTS.groups)),
    group: Math.max(1000, finite(s.groupTimeoutMs, CLI_TIMEOUTS.group)),
    aux: Math.max(1000, finite(s.auxTimeoutMs, CLI_TIMEOUTS.aux)),
  };
}

function runMagpie(args, timeoutMs = 30000) {
  const started = performance.now();
  return new Promise((resolve, reject) => {
    execFile(process.env.MAGPIE_BIN || MAGPIE_BIN, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
      const elapsed = performance.now() - started;
      if (args[0] === "group") observedGroupMs = observedGroupMs > 0 ? observedGroupMs * 0.5 + elapsed * 0.5 : elapsed;
      else if (args[0] === "provider" || args[0] === "model") observedAuxMs = observedAuxMs > 0 ? observedAuxMs * 0.5 + elapsed * 0.5 : elapsed;
      if (err) {
        // A child can echo arguments, URLs or credentials on stderr. Report
        // exit metadata only, never relay arbitrary host output.
        const code = typeof err.code === "number" ? `exit ${err.code}` : (err.killed ? "timeout" : "spawn error");
        reject(new Error(`magpie ${args[0]}: ${code}`));
        return;
      }
      resolve(String(stdout ?? ""));
    });
  });
}

// The scheduler budget covers the whole tick (log window, census, scoring and
// live group checks). Estimate each command from the configured floor and the
// host's own observed latency; reserve headroom for writes and readbacks.
function createRunBudget(cfg, startedAt = performance.now()) {
  const s = cfg?.scheduler ?? {};
  const limitMs = Math.max(0, finite(s.budgetMs, 0));
  const fallback = Math.max(1, finite(s.groupReadEstimateMs, 20000));
  const margin = Math.max(0, finite(s.budgetMarginMs, 3000));
  const estimate = () => Math.max(fallback, observedGroupMs || 0);
  return {
    enabled: limitMs > 0,
    estimateMs: estimate,
    remainingMs() {
      return limitMs <= 0 ? Infinity : limitMs - (performance.now() - startedAt);
    },
    canSpendMs(ms, count = 1, reserveMs = 0) {
      if (limitMs <= 0) return true;
      const cost = Math.max(1, Number(ms) || fallback, observedAuxMs || 0) * Math.max(1, count) * 1.1;
      return this.remainingMs() >= cost + margin + Math.max(0, reserveMs);
    },
    canSpend(count = 1) {
      return this.canSpendMs(estimate(), count);
    },
  };
}

function traceHasFailure(tries) {
  if (!Array.isArray(tries)) return false;
  return tries.some((t) => {
    const status = Number(t?.status);
    return Number.isFinite(status) && status !== 200 && status !== 499
      && (status >= 500 || [401, 403, 404, 408, 409, 429].includes(status));
  });
}

function groupTraceActivity(routeRows, now, cfg) {
  const s = cfg?.scheduler ?? {};
  const activeMs = Math.max(1, finite(s.activityMinutes, 30)) * 60_000;
  const failureMs = Math.max(1, finite(s.failureMinutes, 30)) * 60_000;
  const out = new Map();
  for (const row of routeRows ?? []) {
    const rawId = row?.group?.ref ?? row?.group?.id;
    const id = row?.group?.ref ?? (rawId !== undefined && rawId !== null ? `auto/${rawId}` : null);
    const at = Date.parse(row?.time);
    if (typeof id !== "string" || !Number.isFinite(at) || at > now) continue;
    let entry = out.get(id);
    if (!entry) { entry = { lastAt: 0, lastFailureAt: 0 }; out.set(id, entry); }
    if (at >= now - activeMs && at > entry.lastAt) entry.lastAt = at;
    if (at >= now - failureMs && at > entry.lastFailureAt && traceHasFailure(row.tries)) entry.lastFailureAt = at;
  }
  return out;
}

function orderGroupCandidates(candidates, { activity, expiringProviders, state, now, cfg, availabilityChanged = null, availabilityPending = null }) {
  const s = cfg?.scheduler ?? {};
  const activeMs = Math.max(1, finite(s.activityMinutes, 30)) * 60_000;
  const failureMs = Math.max(1, finite(s.failureMinutes, 30)) * 60_000;
  const max = Math.max(0, finite(s.maxGroupsPerTick, 0));
  const checkedAt = id => {
    const value = state?.groupSchedule?.checkedAt?.[id];
    if (typeof value === "number") return value;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  };
  const rows = candidates.map((g, index) => {
    const a = activity.get(g.cliId) ?? {};
    const failure = a.lastFailureAt > 0 && a.lastFailureAt >= now - failureMs;
    const active = a.lastAt > 0 && a.lastAt >= now - activeMs;
    const followUp = Boolean(
      state?.staleWatch?.[g.cliId]?.members?.length ||
      state?.addWatch?.[g.cliId]?.members?.length ||
      state?.shrinkWatch?.[g.cliId]
    );
    const expiring = Array.isArray(expiringProviders)
      ? g.members.some(m => expiringProviders.includes(m.split("/")[0]))
      : [...expiringProviders].some(pid => g.members.some(m => m.split("/")[0] === pid));
    const availability = Boolean(availabilityChanged?.has?.(g.cliId) || availabilityPending?.has?.(g.cliId));
    const tier = failure || followUp || expiring || availability ? 0 : active ? 1 : 2;
    return { g, index, tier, at: checkedAt(g.cliId) };
  });
  rows.sort((a, b) => a.tier - b.tier || a.at - b.at || a.index - b.index);
  const urgent = rows.filter(r => r.tier === 0);
  const active = rows.filter(r => r.tier === 1);
  const cold = rows.filter(r => r.tier === 2);
  if (max === 1 && cold.length && urgent.length === 0 && active.length > 0) {
    return state?.groupSchedule?.coldTurn
      ? [...cold, ...urgent, ...active].map(r => r.g)
      : [...urgent, ...active, ...cold].map(r => r.g);
  }
  // Reserve a cold slot only after all urgent groups. A persistent failure is
  // never displaced by background rotation; active groups share the remaining
  // slots with one cold group and the checkedAt order keeps that slot fair.
  if (max > 1 && cold.length && urgent.length < max) {
    return [...urgent, cold[0], ...active, ...cold.slice(1)].map(r => r.g);
  }
  return [...urgent, ...active, ...cold].map(r => r.g);
}

// 成员后面可能挂 "(not served)" / "(not served: 某站 is off)" / "(no member ready)"
function splitMember(raw) {
  const text = String(raw).trim();
  const m = text.match(/^(.*?)\s*\(([^)]*)\)\s*$/);
  if (!m) return { id: text, available: true };
  return { id: m[1].trim(), available: !/not served|no member ready/i.test(m[2]) };
}

// Members are separated by · or →, but a member's note may hold one too
// ("not served: not exposed · magpie provider models X +m"): split only
// outside parentheses so annotated members are not cut in half and dropped.
function splitTopLevel(text) {
  const parts = [];
  let buf = "";
  let depth = 0;
  for (const ch of String(text)) {
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    if (depth === 0 && (ch === "·" || ch === "→")) { parts.push(buf); buf = ""; continue; }
    buf += ch;
  }
  parts.push(buf);
  return parts;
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
    const chunks = splitTopLevel(rest);
    const patterns = [];
    const parsed = chunks.map((chunk) => {
      const s = splitMember(chunk);
      // magpie groups appends each group pattern as "<pattern> (N)" or
      // "<pattern> (matches nothing…)". Keep them apart from members.
      const pat = chunk.trim().match(/^(.+?)\s+\((\d+|matches nothing.*)\)\s*$/i);
      if (pat) {
        const cleaned = cleanPattern(pat[1]);
        if (cleaned) {
          patterns.push(cleaned);
          return null;
        }
      }
      return s;
    }).filter((s) => s && MEMBER_RE.test(s.id));
    groups.push({
      name,
      cliId,
      routing,
      stays,
      patterns,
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
  const matched = [];
  const unavailable = new Set();
  const patterns = [];
  let inPatterns = false;
  for (const line of String(text ?? "").split("\n")) {
    const route = line.match(/^\s*routing\s+(\S+)/i);
    if (route) routing = route[1];
    const affinity = line.match(/^\s*stays\s+(\S+)/i);
    if (affinity) stays = affinity[1];
    // magpie group <id> prints "  patterns  <pattern>  1 model" / "  N models" and
    // continuation lines of the same shape; pattern lines are read to reconcile rules.
    // A pattern may contain spaces (e.g. "re:^relay/GPT-6 Sol.*"), so capture up
    // to the trailing count/matches-nothing suffix instead of the first token.
    const labeled = /^\s*patterns\s+/i.test(line);
    const pat = line.match(/^\s*(?:patterns\s+)?(.+?)\s{2,}(?:\d+ models?|matches nothing.*)\s*$/i);
    if (pat && (labeled || inPatterns)) {
      const cleaned = cleanPattern(pat[1]);
      if (cleaned) {
        patterns.push(cleaned);
        inPatterns = true;
        continue;
      }
      inPatterns = false;
      continue;
    }
    if (labeled) { inPatterns = false; continue; }
    inPatterns = false;
    // member id can hold spaces (e.g. "relay/GPT-6 Sol"); magpie separates it
    // from the label with two spaces, and from the weight with " · weight N".
    const member = line.match(/^\s*(?:models\s+)?\d+\s+(\S+\/[^]*?)(?:\s{2,}|\s*$)/i);
    if (member) {
      const id = member[1].trim();
      members.push(id);
      if (/ · by pattern\s*$/i.test(line)) matched.push(id);
      if (/\bnot served\b|now, skipped/i.test(line.split(/\s{2,}/).at(-1))) unavailable.add(id);
      const weight = line.match(/\bweight\s+(\d+(?:\.\d+)?)(?![\d.])/i);
      if (weight) {
        const value = Number(weight[1]);
        if (Number.isFinite(value)) weights[id] = value;
      }
    }
  }
  return { routing, stays, weights, members, matched, unavailable, namedMembers: members.filter((m) => !matched.includes(m)), patterns };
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

// A plugin host restart can briefly hide providers a plugin signs in to.
// `magpie group set` persists the shorter member list it reads, so don't
// release the guard just because the same member is missing on a second tick.
// Only a deletion audit entry with the provider absent from the current
// catalog proves that the member was intentionally removed.
function shrinkGuard(prevWeights, members, watch, deletedAtById = null, catalogIds = null, appliedAt = null) {
  const list = Array.isArray(members) ? members : [];
  const missing = Object.keys(prevWeights ?? {}).filter((m) => !list.includes(m));
  if (!missing.length) return { skip: false, missing, watch: null };
  const deletedAt = deletedAtById instanceof Map ? deletedAtById : new Map(Object.entries(deletedAtById ?? {}));
  const catalog = catalogIds instanceof Set ? catalogIds : new Set(catalogIds ?? []);
  const lastApplied = Date.parse(appliedAt ?? "");
  const transient = missing.filter((member) => {
    const pid = member.split("/")[0];
    const deleted = Date.parse(deletedAt.get(pid) ?? "");
    // providers.json.deleted is append-only and keeps old tombstones after a
    // provider is re-added. Only a deletion newer than this group's last
    // verified membership write can prove that this particular loss is real.
    return catalog.has(pid) || !Number.isFinite(lastApplied) || !Number.isFinite(deleted) || deleted <= lastApplied;
  });
  if (!transient.length) return { skip: false, missing, watch: null };
  const key = [...missing].sort().join(",");
  return { skip: true, missing, watch: key };
}

// ---------------------------------------------------------------------------
// 上游模型目录：每个 provider 此刻列了哪些模型
// ---------------------------------------------------------------------------
// magpie 把组里的 provider/model 一律解析成 served（留给 agent 临时写没列出的模型），
// 所以上游把模型下掉后，旧成员还留在组里、权重照样把它选出来，请求到上游就报
// "无可用渠道"。这里只认 magpie 页面状态缓存里每个 provider 的模型全表
// （~/.cache/magpie/providers-state.json，providers[].models，带 ready/off/fetched，
// 按每个 provider 自己的 fetched 新鲜度判）。config/plugin-providers.json 与
// providers.json 的 picks 只用作「保守否决」：那两处还有这个模型时，不摘普通的
// 清单缺失；listError/endpointless 的目录不可信，也不摘，交给可用性状态保留并
// 在恢复后重新探针。
function modelIdsOf(list) {
  const out = new Set();
  for (const m of list ?? []) {
    const id = typeof m === "string" ? m : m?.id;
    if (typeof id === "string" && id) out.add(id);
  }
  return out;
}

const lowerSet = (set) => new Set([...(set ?? [])].map((id) => String(id).toLowerCase()));

const PROVIDER_ENDPOINT_FIELDS = ["chat", "responses", "anthropic", "gemini", "decide"];

function hasProviderEndpoint(provider) {
  return PROVIDER_ENDPOINT_FIELDS.some((field) => typeof provider?.[field] === "string" && provider[field].trim());
}

async function loadServedModels(paths, { now = Date.now() } = {}) {
  const map = new Map();
  const statePath = paths?.stateCache ?? providersStatePath();
  const doc = await readJson(statePath, null);
  for (const p of doc?.providers?.providers ?? []) {
    if (!p?.id) continue;
    const models = modelIdsOf(p.models);
    const endpointUnavailable = Boolean(p.listError && !hasProviderEndpoint(p));
    if (!models.size && !endpointUnavailable) continue;
    // on = magpie 此刻暴露（served）给 agent 的模型：状态里每个模型对象自带 on。
    // 补成员（add-sync）只用它，不用 Available 全表——没暴露的模型加了也会被网关跳过。
    const on = new Set();
    for (const m of p.models ?? []) {
      if (m && typeof m === "object" && m.on === true && typeof m.id === "string" && m.id) on.add(m.id);
    }
    map.set(p.id, {
      models,
      modelsLower: lowerSet(models),
      on,
      onLower: lowerSet(on),
      ready: p.ready !== false,
      off: p.off === true,
      fetched: Date.parse(p.fetched ?? "") || 0,
      endpointUnavailable,
      listError: Boolean(p.listError),
      extra: new Set(),
      extraLower: new Set(),
    });
  }
  const addExtra = (pid, ids) => {
    const info = map.get(pid);
    if (!info) return;
    for (const id of ids) if (typeof id === "string" && id) info.extra.add(id);
    info.extraLower = lowerSet(info.extra);
  };
  // 用户挑过（picks）但供应商清单里没有的模型：magpie 照样暴露给 agent，不能当已下线摘掉。
  const providersDoc = paths?.providers ? await readJson(paths.providers, null) : null;
  for (const p of providersDoc?.providers ?? []) {
    if (Array.isArray(p?.models)) addExtra(p.id, p.models);
  }
  const plug = paths?.pluginProviders ? await readJson(paths.pluginProviders, null) : null;
  if (Array.isArray(plug)) {
    for (const p of plug) if (p?.id) addExtra(p.id, modelIdsOf(p.models));
  }
  return map;
}

// ---------------------------------------------------------------------------
// File-backed group view
// ---------------------------------------------------------------------------
// `magpie groups` and `magpie group <id>` spawn the host CLI, which rebuilds
// the whole provider catalog on every call. On slow hosts (a single-core proot
// sandbox) that took minutes and every tick aborted at the CLI timeout. The
// persisted group records in providers.json and the served catalog cache in
// providers-state.json already hold what the tuner reads; build the read view
// from them directly. Writes still go through `magpie group set`.
function groupSlug(value) {
  return String(value ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}
function groupCanonical(value) {
  let s = String(value ?? "");
  if (s.startsWith("auto/")) s = s.slice(5);
  else if (s.startsWith("group/")) s = s.slice(6);
  else if (s.startsWith("auto-")) s = s.slice(5);
  else if (s.startsWith("group-")) s = s.slice(6);
  return groupSlug(s);
}
function createFileGroupReader(paths, initialDoc, servedModels, state = {}) {
  let providersDoc = initialDoc;
  const pickIds = new Map();
  for (const p of providersDoc?.providers ?? []) {
    if (p?.id && Array.isArray(p.models)) pickIds.set(p.id, p.models.filter(x => typeof x === "string" && x));
  }
  const servedLower = new Map();
  for (const [pid, info] of servedModels ?? []) {
    const set = new Set(info?.onLower ?? [...(info?.on ?? [])].map(x => String(x).toLowerCase()));
    for (const id of pickIds.get(pid) ?? []) set.add(id.toLowerCase());
    servedLower.set(pid, set);
  }
  const cliIdByCanon = new Map();
  for (const source of [state?.decisions, state?.applied, state?.availability, state?.pendingWeights]) {
    for (const key of Object.keys(source ?? {})) {
      if (!key.startsWith("auto/") && !key.startsWith("group/")) continue;
      const canon = groupCanonical(key);
      if (!cliIdByCanon.has(canon)) cliIdByCanon.set(canon, key);
    }
  }
  function memberServed(member) {
    const parsed = memberModelOf(member);
    if (!parsed) return true; // nested group/...: keep it, the host decides
    const info = servedModels?.get(parsed.pid);
    if (!info || info.off || info.ready === false || info.endpointUnavailable) return false;
    const set = servedLower.get(parsed.pid);
    return Boolean(set?.has(String(parsed.model).toLowerCase()) || set?.has(String(parsed.full).toLowerCase()));
  }
  function isExcluded(exclude, id) {
    if (!Array.isArray(exclude)) return false;
    const parsed = memberModelOf(id);
    const base = parsed ? `${parsed.pid}/${parsed.model}` : id;
    for (const raw of exclude) {
      const rule = String(raw ?? "").trim().replace(/^magpie\//, "");
      if (!rule) continue;
      if (isPatternText(rule)) {
        if (patternMatches(rule, id, { strict: true }) || (base !== id && patternMatches(rule, base, { strict: true }))) return true;
      } else if (id.toLowerCase() === rule.toLowerCase() || base.toLowerCase() === rule.toLowerCase()) {
        return true;
      }
    }
    return false;
  }
  function build() {
    const entries = [];
    for (const [pid, info] of servedModels ?? []) {
      if (!info || info.off || info.ready === false || info.endpointUnavailable) continue;
      const seen = new Set();
      const add = raw => {
        if (typeof raw !== "string" || !raw) return;
        const key = raw.toLowerCase();
        if (seen.has(key)) return;
        seen.add(key);
        entries.push({ id: `${pid}/${raw}`, pid, model: raw });
      };
      for (const id of info.on ?? []) add(id);
      for (const id of pickIds.get(pid) ?? []) add(id);
    }
    const spellingByKey = new Map();
    for (const e of entries) {
      const key = groupSlug(sameModelId(e.model));
      if (!spellingByKey.has(key)) spellingByKey.set(key, []);
      spellingByKey.get(key).push(e.model);
    }
    const spellFor = id => {
      const key = id.startsWith("auto-") ? id.slice(5) : "";
      const list = spellingByKey.get(key) ?? [];
      return list.find(x => !/\s/.test(x)) ?? list[0] ?? key;
    };
    const groups = [];
    const storedByCliId = new Map();
    const buildRecord = (g, derived = false) => {
      const storedId = g?.id ?? "";
      const auto = storedId.startsWith("auto-");
      let cliId = cliIdByCanon.get(groupCanonical(storedId));
      if (!cliId || (auto ? !cliId.startsWith("auto/") : !cliId.startsWith("group/"))) {
        cliId = auto ? `auto/${spellFor(storedId)}` : `group/${g.listedAs || storedId}`;
      }
      const named = (g.members ?? []).filter(m => typeof m === "string" && m);
      const patterns = (g.match ?? []).map(cleanPattern).filter(p => p !== null && p !== "");
      const namedBase = new Set(named.map(m => {
        const parsed = memberModelOf(m);
        return (parsed ? `${parsed.pid}/${parsed.model}` : m).toLowerCase();
      }));
      const matched = [];
      if (patterns.length) {
        for (const e of entries) {
          const lower = e.id.toLowerCase();
          if (namedBase.has(lower) || matched.includes(e.id) || isExcluded(g.exclude, e.id)) continue;
          if (patterns.some(p => patternMatches(p, e.id, { strict: true }))) matched.push(e.id);
        }
      }
      let members = [...named, ...matched];
      if (Array.isArray(g.placed) && g.placed.length) {
        const left = new Set(members);
        const placed = [];
        for (const id of g.placed) if (left.has(id)) { placed.push(id); left.delete(id); }
        for (const id of members) if (left.has(id)) { placed.push(id); left.delete(id); }
        members = placed;
      }
      const unavailable = new Set(members.filter(m => !memberServed(m)));
      return {
        name: g.name || storedId, cliId, storedId, derived,
        routing: g.routing || "smart",
        stays: g.affinity ?? g.stays ?? "auto",
        patterns, members, matched,
        namedMembers: members.filter(m => !matched.includes(m)),
        unavailable, weights: isObject(g.weights) ? g.weights : {},
      };
    };
    const hidden = new Set();
    const storedAutoKeys = new Set();
    for (const g of providersDoc?.groups ?? []) {
      if (!g?.id) continue;
      if (g.hidden) { hidden.add(g.id); continue; }
      if (g.id.startsWith("auto-")) storedAutoKeys.add(g.id.slice(5));
      const rec = buildRecord(g);
      groups.push(rec);
      storedByCliId.set(rec.cliId, rec);
    }
    // Derived auto groups not stored yet: same grouping as Magpie (models more
    // than one provider exposes under the same normalized name).
    const byKey = new Map();
    for (const e of entries) {
      const key = sameModelId(e.model);
      let list = byKey.get(key);
      if (!list) { list = []; byKey.set(key, list); }
      if (!list.some(x => x.pid === e.pid)) list.push(e);
    }
    for (const [key, list] of byKey) {
      if (list.length < 2 || storedAutoKeys.has(groupSlug(key)) || hidden.has(`auto-${groupSlug(key)}`)) continue;
      const id = `auto-${groupSlug(key)}`;
      const members = list.map(e => e.id);
      const rec = buildRecord({ id, name: list[0].model, members }, true);
      if (!groups.some(g => g.cliId === rec.cliId)) {
        groups.push(rec);
        storedByCliId.set(rec.cliId, rec);
      }
    }
    return { groups, storedByCliId };
  }
  let view = build();
  const liveOf = rec => {
    const weights = {};
    if (rec.routing === "weight") {
      for (const member of rec.members) {
        const value = Number(rec.weights?.[member]);
        weights[member] = Number.isFinite(value) && value > 0 ? value : 1;
      }
    }
    return {
      routing: rec.routing, stays: rec.stays, weights,
      members: rec.members, matched: rec.matched,
      unavailable: rec.unavailable, namedMembers: rec.namedMembers, patterns: rec.patterns,
    };
  };
  return {
    groups: () => view.groups,
    async read(id, { fresh = false } = {}) {
      if (fresh && paths?.providers) {
        const latest = await readJson(paths.providers, null);
        if (latest) { providersDoc = latest; view = build(); }
      }
      const rec = view.storedByCliId.get(id);
      if (!rec) throw new Error(`magpie group ${id}: not found`);
      return liveOf(rec);
    },
  };
}
function isObject(value) { return Boolean(value) && typeof value === "object" && !Array.isArray(value); }

const MEMBER_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", "fast"]);

// 成员 id 可以带 ":" 后缀：:high（固定推理档）、:fast（快通道），还能叠加（a/m:high:fast）；
// 从后往前剥掉这些 token，剩下的才是模型名。
function memberModelOf(member) {
  const text = String(member);
  const slash = text.indexOf("/");
  if (slash <= 0) return null;
  const full = text.slice(slash + 1);
  let model = full;
  for (;;) {
    const i = model.lastIndexOf(":");
    if (i <= 0) break;
    const tokens = model.slice(i + 1).toLowerCase().split("+");
    if (!tokens.every((t) => MEMBER_EFFORTS.has(t))) break;
    model = model.slice(0, i);
  }
  return { pid: text.slice(0, slash), model, full };
}

// 有 "(not served...)" 标注的成员（站点 off / 额度尽 / 模型未暴露）不在此列——
// 那是临时状态，由权重 1 的探针逻辑处理；端点全空、listError 等本地不可用也
// 不是「上游已下线」，保留成员，等目录恢复后重新进入探针期，避免不可逆摘除后
// 无法自动入组。只有清单新鲜、ready、未 off、无 listError 的明确缺失才进入两轮
// 摘除确认。
function staleMembers(group, served, now, listMaxAgeMs = 24 * 3600_000) {
  const out = [];
  for (const member of group?.members ?? []) {
    if (member.startsWith("group/")) continue;
    if (group.unavailable?.has(member)) continue;
    const parsed = memberModelOf(member);
    if (!parsed) continue;
    const info = served?.get(parsed.pid);
    if (!info || !info.ready || info.off || info.endpointUnavailable || info.listError) continue;
    if (!info.models?.size) continue;
    if (!info.fetched || now - info.fetched > listMaxAgeMs) continue;
    const known = (id) => {
      const lower = String(id).toLowerCase();
      return info.models.has(id) || info.modelsLower?.has(lower)
        || info.extra?.has(id) || info.extraLower?.has(lower);
    };
    if (known(parsed.full) || known(parsed.model)) continue;
    out.push({ member, pid: parsed.pid, model: parsed.model, reason: "model" });
  }
  return out;
}

// 连续两轮（中间不能隔太久：watch 带时间戳，隔了 maxGapMs 就作废）都看到同一批成员
// 才动手：插件重载/列表刷新到一半的单轮变化只记着不动。
function watchDecision(watch, found, now = Date.now(), maxGapMs = 30 * 60_000, cooldownMs = 0) {
  if (cooldownMs > 0 && watch?.failedAt && now - Number(watch.failedAt) < cooldownMs) {
    return { ready: [], watch, cooling: true };
  }
  const prevMembers = Array.isArray(watch?.members) ? watch.members : [];
  const prevAt = Number(watch?.at);
  const fresh = prevMembers.length > 0 && Number.isFinite(prevAt) && now - prevAt <= maxGapMs;
  const prev = new Set(fresh ? prevMembers : []);
  const current = found.map((s) => s.member);
  return { ready: current.filter((m) => prev.has(m)), watch: { at: now, members: current } };
}

function stalePruneDecision(watch, found, now = Date.now(), maxGapMs = 30 * 60_000) {
  const { ready, watch: next } = watchDecision(watch, found, now, maxGapMs);
  return { prune: ready, watch: next };
}

// magpie 自动组按 sameModel 归并（见 magpie-ref internal/provider/group.go sameModel）：
// 小写、去 vendor 前缀、数字间的 . / p 换成 -、空白/_/- 并成 -、去快照日期后缀。
function snapshotDate(s) {
  if (!/^[0-9]+$/.test(s)) return false;
  if (s.length === 8 && s.startsWith("20")) return true;
  if (s.length === 6) {
    const yy = Number(s.slice(0, 2)), mm = Number(s.slice(2, 4)), dd = Number(s.slice(4, 6));
    return yy >= 23 && yy <= 39 && mm >= 1 && mm <= 12 && dd >= 1 && dd <= 31;
  }
  return false;
}

// Unicode White_Space as Go's strings.TrimSpace sees it (JS trim differs:
// it drops U+FEFF and keeps U+0085).
const GO_SPACE_EDGE = /^[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/gu;
// Go's strings.ToLower maps runes one-to-one (simple case mapping): JS
// toLowerCase expands U+0130 to "i\u0307" and folds final sigma contextually.
function simpleLower(text) {
  let out = "";
  for (const ch of text) {
    const lower = ch.toLowerCase();
    out += lower.length > 1 ? lower[0] : lower;
  }
  return out;
}
function sameModelId(id) {
  let k = simpleLower(String(id ?? "").replace(GO_SPACE_EDGE, ""));
  const slash = k.lastIndexOf("/");
  if (slash >= 0) k = k.slice(slash + 1);
  k = k.replace(/[ \t\n\f\r\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000_-]+/g, "-").replace(/^-+|-+$/g, "");
  const b = [...k];
  for (let i = 1; i + 1 < b.length; i++) {
    if ((b[i] === "." || b[i] === "p") && b[i - 1] >= "0" && b[i - 1] <= "9" && b[i + 1] >= "0" && b[i + 1] <= "9") b[i] = "-";
  }
  k = b.join("");
  const m = k.match(/^(.*)[-@]([0-9]+)$/);
  if (m && m[1] && snapshotDate(m[2])) k = m[1];
  return k;
}

// 组里有模型但缺了当前正在暴露它的 provider：首轮自动组存成 stored 组后 magpie 不再从
// 派生表里长新成员（buildGroupsIn 跳过同 id 的 foundGroups），所以由这里补。只用
// state 的 on 列表（= agent 真能选到的模型），要求 provider ready/未 off/清单新鲜。
function missingServedMembers(group, served, now, listMaxAgeMs = 24 * 3600_000) {
  const keys = new Set();
  const havePids = new Set();
  for (const member of group?.members ?? []) {
    if (member.startsWith("group/")) continue; // a nested routing group is not a provider/model
    const parsed = memberModelOf(member);
    if (!parsed) continue;
    havePids.add(parsed.pid);
    keys.add(sameModelId(parsed.model));
  }
  if (keys.size !== 1) return [];
  const key = [...keys][0];
  const out = [];
  for (const [pid, info] of served ?? []) {
    if (havePids.has(pid)) continue;
    if (!info || !info.ready || info.off || !info.on?.size || info.endpointUnavailable || info.listError) continue;
    if (!info.fetched || now - info.fetched > listMaxAgeMs) continue;
    for (const model of info.on) {
      if (sameModelId(model) === key) { out.push({ member: `${pid}/${model}`, pid, model }); break; }
    }
  }
  return out;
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

// Refusals scoped to a session, model window, quota reset, rate window,
// request shape/protocol or content policy are not whole-site reliability
// observations. Unknown 4xx and model-level attribution remain observations.
const NON_SITE_REFUSAL_KINDS = new Set(['session', 'context', 'quota', 'rate', 'concurrency', 'shape', 'protocol', 'policy']);
const REFUSAL_STATUSES = new Set([400, 403, 413, 422, 429]);
const positiveNumber = (x) => typeof x === 'number' && Number.isFinite(x) && x > 0 ? x : null;
const netProvesSent = (net) => {
  if (!net || typeof net !== 'object') return false;
  const send = Number(net.send), wait = Number(net.wait);
  return (Number.isFinite(send) && send > 0) || (Number.isFinite(wait) && wait > 0);
};
const weakSlowCancelRow = (r, slowCancelMs) => {
  if (!r || Number(r.status) !== 499) return false;
  if (r.traceTryMatched === false) return false;
  const confirmed = r.attempt_sent === true || r.attempt_slow_canceled === true
    || r.slowCanceled === true || netProvesSent(r.attempt_net);
  if (!confirmed) return false;
  // A cancel after content started is a normal user stop, not slow-start evidence.
  if (positiveNumber(r.attempt_ttft_ms) || positiveNumber(r.attempt_first_text_ms)
    || positiveNumber(r.ttft_ms) || positiveNumber(r.first_text_ms)) return false;
  const wait = positiveNumber(r.attempt_ms ?? r.ms);
  return wait !== null && wait >= slowCancelMs;
};
const weakSlowCancelTry = (t, slowCancelMs) => {
  if (!t || Number(t.status) !== 499) return false;
  const confirmed = t.sent === true || t.slowCanceled === true || netProvesSent(t.net);
  if (!confirmed) return false;
  if (positiveNumber(t.ttft) || positiveNumber(t.firstText)) return false;
  const wait = positiveNumber(t.ms ?? t.millis);
  return wait !== null && wait >= slowCancelMs;
};

// 时间衰减：越近的调用越算数（半衰期默认 24h）。
// n/ok 是衰减后的权重和，calls/okCount 是独立请求观测的整数计数。
// 同一 route_id 的同一候选尝试合并为一个可靠性观测：多次 5xx 只算一次
// 连续失败，随后同候选 200 算一次成功，但 attempts/retryMs 保留重试成本。
function usageStats(rows, index, halfLifeHours, now = Date.now(), options = {}) {
  const decayHours = normalizedHalfLife(halfLifeHours);
  const slowCancelMs = Math.max(1, finite(options.slowCancelMs, 60000));
  const stats = new Map();
  const ensure = (key) => {
    let s = stats.get(key);
    if (!s) {
      s = {
        n: 0, ok: 0, calls: 0, okCount: 0, latencies: [], samples: [],
        failures: 0, successStreak: 0, lastFailureAt: 0, events: [],
        // Reliability uses every real upstream observation. Promotion/probing
        // uses only independent initial choices, so a sticky tool loop or a
        // failover success cannot warm a new member by itself.
        independentCalls: 0, independentOkCount: 0, independentFailures: 0,
        independentSuccessStreak: 0, independentEvents: [],
        attempts: 0, failedAttempts: 0, retryMs: 0,
        slowCanceled: 0, lastFailureKind: null,
      };
      stats.set(key, s);
    }
    return s;
  };
  const keyOf = (pid, rawModel) => {
    if (!pid || !rawModel) return null;
    const model = String(rawModel);
    if (!model || model.startsWith('group/')) return null;
    return model.startsWith(`${pid}/`) ? model : `${pid}/${model}`;
  };
  const classifyRow = (r, status) => REFUSAL_STATUSES.has(status)
    ? classifyRefusal(r?.err ?? r?.error ?? r?.message, status) : 'unknown';
  const classifyTry = (t, status) => REFUSAL_STATUSES.has(status)
    ? classifyRefusal(t?.error ?? t?.fail, status) : 'unknown';
  const ignored = (kind) => NON_SITE_REFUSAL_KINDS.has(kind);

  const routeBuckets = new Map();
  const direct = [];
  let seq = 0;
  for (const r of rows ?? []) {
    if (!r || typeof r !== 'object' || r.kind || !r.provider) continue;
    const status = Number(r.status);
    if (!Number.isFinite(status)) continue;
    const pid = resolvePid(r.observedProvider ?? r.provider, index);
    const key = keyOf(pid, r.served ?? r.model);
    if (!key) continue;
    const atRaw = Date.parse(r.t);
    const entry = { r, key, status, at: Number.isFinite(atRaw) ? atRaw : now, seq: seq++ };
    const rid = r.route_id;
    if (rid !== undefined && rid !== null && String(rid) !== '') {
      let bucket = routeBuckets.get(String(rid));
      if (!bucket) { bucket = { rows: [], traceTries: null, seq: seq++ }; routeBuckets.set(String(rid), bucket); }
      bucket.rows.push(entry);
      if (!Array.isArray(bucket.traceTries) && Array.isArray(r.traceTries)) bucket.traceTries = r.traceTries;
    } else direct.push(entry);
  }

  const observations = [];
  const weakEvents = [];
  let obsSeq = 0;
  const pushObs = (o) => observations.push({ ...o, seq: obsSeq++ });

  for (const bucket of routeBuckets.values()) {
    const candidates = new Map();
    const candidate = (key) => {
      let c = candidates.get(key);
      if (!c) {
        c = { key, success: null, fail: false, failAt: 0, at: 0, lastFailureKind: null,
          usageAttempts: 0, usageFailed: 0, usageRetryMs: 0,
          traceAttempts: 0, traceFailed: 0, traceRetryMs: 0, weakSlow: false,
          independent: false };
        candidates.set(key, c);
      }
      return c;
    };
    const hasTrace = Array.isArray(bucket.traceTries) && bucket.traceTries.length > 0;
    const hasChoiceFlags = bucket.rows.some(({ r }) => Object.hasOwn(r, 'initialChoice'));
    const firstTrace = hasTrace ? bucket.traceTries.find(t => t && typeof t === 'object' && t.id) : null;
    const firstKey = firstTrace
      ? keyOf(resolvePid(firstTrace.id, index), firstTrace.model ?? bucket.rows[0]?.r?.served ?? bucket.rows[0]?.r?.model)
      : null;
    for (const entry of bucket.rows) {
      const { r, key, status, at } = entry;
      if (status === 499) {
        if (weakSlowCancelRow(r, slowCancelMs)) candidate(key).weakSlow = true;
        continue;
      }
      const kind = classifyRow(r, status);
      if (ignored(kind)) continue;
      const c = candidate(key);
      if (!hasTrace && hasChoiceFlags && r.initialChoice === true) c.independent = true;
      c.at = Math.max(c.at, at);
      c.usageAttempts++;
      if (status === 200 && !r.handed_on) {
        if (!c.success || at >= c.success.at) c.success = { at, row: r };
      } else {
        c.fail = true;
        c.failAt = Math.max(c.failAt, at);
        c.usageFailed++;
        c.usageRetryMs += positiveNumber(r.attempt_ms ?? r.ms) ?? 0;
        if (kind && kind !== 'unknown') c.lastFailureKind = kind;
      }
    }
    if (Array.isArray(bucket.traceTries)) {
      for (const t of bucket.traceTries) {
        if (!t || typeof t !== 'object') continue;
        const status = Number(t.status);
        if (!Number.isFinite(status)) continue;
        const pid = resolvePid(t.id, index);
        const key = keyOf(pid, t.model ?? bucket.rows[0]?.r?.served ?? bucket.rows[0]?.r?.model);
        if (!key) continue;
        const startAt = Date.parse(t.start ?? '');
        const at = Number.isFinite(startAt) ? startAt : (bucket.rows[0]?.at ?? now);
        const ms = positiveNumber(t.ms ?? t.millis) ?? 0;
        if (status === 499) {
          if (weakSlowCancelTry(t, slowCancelMs)) candidate(key).weakSlow = true;
          continue;
        }
        const kind = classifyTry(t, status);
        if (ignored(kind)) continue;
        const err = String(t.error ?? t.fail ?? '');
        if (/no endpoint configured/i.test(err)) continue; // local config failure, not site reliability
        const c = candidate(key);
        c.at = Math.max(c.at, at);
        c.traceAttempts++;
        if (status === 200 && t.done !== false) {
          if (!c.success) c.success = { at, try: t };
        } else {
          c.fail = true;
          c.failAt = Math.max(c.failAt, at);
          c.traceFailed++;
          c.traceRetryMs += ms;
          if (kind && kind !== 'unknown') c.lastFailureKind = kind;
        }
      }
    }
    const routeIndependent = hasChoiceFlags
      ? bucket.rows.some(({ r }) => r.initialChoice === true)
      : !hasTrace && candidates.size === 1;
    if (routeIndependent && firstKey) {
      const initial = candidates.get(firstKey);
      if (initial) initial.independent = true;
    } else if (routeIndependent && !hasChoiceFlags && candidates.size === 1) {
      candidates.values().next().value.independent = true;
    }
    for (const c of candidates.values()) {
      if (c.weakSlow) weakEvents.push(c.key);
      const attempts = (hasTrace && c.traceAttempts > 0 ? c.traceAttempts : c.usageAttempts) || 1;
      const failedAttempts = hasTrace && c.traceAttempts > 0 ? c.traceFailed : c.usageFailed;
      const retryMs = hasTrace && c.traceAttempts > 0 ? c.traceRetryMs : c.usageRetryMs;
      if (c.success) {
        pushObs({
          key: c.key, ok: true, at: c.success.at, attempts, failedAttempts, retryMs,
          row: c.success.row ?? null, try: c.success.try ?? null,
          traceAttempts: hasTrace ? bucket.traceTries.length : undefined,
          independent: c.independent,
          lastFailureKind: c.lastFailureKind,
        });
      } else if (c.fail) {
        pushObs({
          key: c.key, ok: false, at: c.failAt, attempts, failedAttempts, retryMs,
          independent: c.independent,
          lastFailureKind: c.lastFailureKind,
        });
      }
    }
  }

  for (const entry of direct) {
    const { r, key, status, at } = entry;
    if (status === 499) {
      if (weakSlowCancelRow(r, slowCancelMs)) weakEvents.push(key);
      continue;
    }
    const kind = classifyRow(r, status);
    if (ignored(kind)) continue;
    const ok = status === 200 && !r.handed_on;
    pushObs({
      key, ok, at,
      attempts: 1,
      failedAttempts: ok ? 0 : 1,
      retryMs: ok ? 0 : (positiveNumber(r.attempt_ms ?? r.ms) ?? 0),
      row: ok ? r : null,
      try: null,
      traceAttempts: r.traceAttempts,
      independent: r.initialChoice !== false,
      lastFailureKind: ok ? null : (kind && kind !== 'unknown' ? kind : null),
    });
  }

  observations.sort((a, b) => a.at - b.at || a.seq - b.seq);
  for (const obs of observations) {
    const s = ensure(obs.key);
    const ageH = Number.isFinite(obs.at) ? Math.max(0, (now - obs.at) / 3600000) : 0;
    const w = Math.pow(0.5, ageH / decayHours);
    s.n += w;
    s.calls++;
    s.attempts += Math.max(1, Number(obs.attempts) || 1);
    s.failedAttempts += Math.max(0, Number(obs.failedAttempts) || 0);
    s.retryMs += Math.max(0, Number(obs.retryMs) || 0);
    s.events.push({ t: obs.at, ok: Boolean(obs.ok), independent: Boolean(obs.independent) });
    if (obs.independent) {
      s.independentCalls++;
      s.independentEvents.push({ t: obs.at, ok: Boolean(obs.ok) });
      if (obs.ok) {
        s.independentOkCount++;
        s.independentSuccessStreak++;
      } else {
        s.independentFailures++;
      }
    }
    if (!obs.ok) s.independentSuccessStreak = 0;
    if (obs.lastFailureKind) s.lastFailureKind = obs.lastFailureKind;
    if (!obs.ok) {
      s.failures++;
      s.successStreak = 0;
      if (Number.isFinite(obs.at)) s.lastFailureAt = obs.at;
      continue;
    }
    s.failures = 0;
    s.successStreak++;
    s.ok += w;
    s.okCount++;
    const r = obs.row;
    const t = obs.try;
    const duration = positiveNumber(r?.attempt_ms ?? r?.ms ?? t?.ms ?? t?.millis);
    // Never substitute total duration for TTFT. Trace timings exclude earlier failovers.
    const ttft = positiveNumber(r
      ? (r.attempt_ttft_ms ?? (r.traceAttempts > 1 ? null : r.ttft_ms))
      : (t?.ttft));
    const firstText = positiveNumber(r?.first_text_ms ?? t?.firstText);
    const singleAttempt = r?.traceAttempts === undefined || r?.traceAttempts === 1;
    const flow = duration && ttft && duration - ttft >= 50
      ? duration - ttft
      : (singleAttempt ? positiveNumber(r?.flow_ms) : null);
    const speed = flow && Number(r?.out) >= 32 ? Number(r.out) * 1000 / flow : null;
    const input = (Number(r?.in) || 0) + (Number(r?.cache_read) || 0) + (Number(r?.cache_write) || 0);
    const size = input < 16000 ? "small" : input < 128000 ? "medium" : "large";
    const cache = input >= 16000 ? ((Number(r?.cache_read) || 0) / input >= 0.5 ? "warm" : "cold") : "small";
    const profile = `${r?.effort || "unknown"}|${size}|${cache}`;
    const output = Number(r?.out) < 128 ? "short" : Number(r?.out) < 1000 ? "medium" : "long";
    s.samples.push({ w, t: obs.at, ttft, firstText, duration, speed, profile, completionProfile: `${profile}|${output}`,
      endToEnd: positiveNumber(r?.routeEndToEndMs ?? r?.ms ?? t?.ms), endToEndTtft: positiveNumber(r?.routeEndToEndTtft ?? r?.ttft_ms ?? t?.ttft) });
    if (ttft) s.latencies.push(ttft);
  }
  for (const key of weakEvents) ensure(key).slowCanceled++;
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
async function loadRates(paths, state, cfg, providerIds, budget = null) {
  const cache = state.rates ?? {};
  const now = Date.now();
  const rates = new Map();
  providerIds = [...new Set(providerIds ?? [])].filter((id) => /^[a-z0-9][a-z0-9._-]*$/i.test(id));
  const stale = providerIds.filter((pid) => {
    const at = Date.parse(cache[pid]?.at);
    return !(cache[pid] && Number.isFinite(at) && now - at < RATE_CACHE_MS);
  }).sort((a, b) => (Date.parse(cache[a]?.at) || 0) - (Date.parse(cache[b]?.at) || 0));
  const maxReads = Math.max(0, finite(cfg.scheduler?.maxRateReadsPerTick, 0));
  const rateEstimate = Math.max(1, finite(cfg.scheduler?.rateReadEstimateMs, 10000));
  const reserveCount = Math.max(1, finite(cfg.scheduler?.groupWriteReserveCount, 3));
  const reservedGroupMs = Math.max(0, finite(cfg.scheduler?.groupReadEstimateMs, 20000)) * reserveCount;
  const probe = state.rateProbeFailures ?? {};
  const knownProviders = new Set(providerIds);
  for (const pid of Object.keys(probe)) if (!knownProviders.has(pid)) delete probe[pid];
  const eligibleStale = stale.filter(pid => Number(probe[pid]?.nextAt ?? 0) <= now);
  const orderIndex = new Map(providerIds.map((pid, i) => [pid, i]));
  const cursor = providerIds.length ? Math.max(0, Number(state.rateReadCursor) || 0) % providerIds.length : 0;
  const staleOrder = [...eligibleStale].sort((a, b) => {
    const da = (orderIndex.get(a) - cursor + providerIds.length) % providerIds.length;
    const db = (orderIndex.get(b) - cursor + providerIds.length) % providerIds.length;
    return da - db;
  });
  const refresh = new Set(staleOrder.slice(0, maxReads > 0 ? maxReads : staleOrder.length));
  if (!cfg.dryRun && maxReads > 0 && providerIds.length) state.rateReadCursor = (cursor + maxReads) % providerIds.length;
  for (const pid of providerIds) {
    if (cfg.dryRun) {
      rates.set(pid, Number.isFinite(Number(cfg.rates?.[pid])) ? Number(cfg.rates[pid]) : (cache[pid]?.rate ?? 1));
      continue;
    }
    const hit = cache[pid];
    if (!refresh.has(pid)) {
      rates.set(pid, Number.isFinite(Number(cfg.rates?.[pid])) ? Number(cfg.rates[pid]) : (hit?.rate ?? 1));
      continue;
    }
    if (!cfg.dryRun && budget && !budget.canSpendMs(rateEstimate, 1, reservedGroupMs)) {
      rates.set(pid, Number.isFinite(Number(cfg.rates?.[pid])) ? Number(cfg.rates[pid]) : (hit?.rate ?? 1));
      continue;
    }
    try {
      const text = await runMagpie(["provider", pid], cliTimeouts.aux);
      const m = text.match(/·\s*([0-9]+(?:\.[0-9]+)?)x/);
      const rate = m ? Number(m[1]) : 1;
      rates.set(pid, rate);
      cache[pid] = { rate, at: new Date().toISOString() };
      delete probe[pid];
    } catch {
      rates.set(pid, cfg.rates?.[pid] ?? hit?.rate ?? 1);
      const attempts = Math.min(8, (Number(probe[pid]?.attempts) || 0) + 1);
      const delayMs = Math.min(60 * 60_000, 5 * 60_000 * 2 ** (attempts - 1));
      probe[pid] = { attempts, at: now, nextAt: now + delayMs };
    }
  }
  // 手写倍率优先级最高：key 站没有 · Nx 标签，自动抓又抓不到（/models 403 或没有 pricing），
  // 只剩这条路能表达"这家贵/便宜"。
  for (const [pid, rate] of Object.entries(cfg.rates ?? {})) {
    if (Number.isFinite(Number(rate))) rates.set(resolvePid(pid, { ...state, ids: new Set(providerIds), alias: new Map() }), Number(rate));
  }
  state.rates = cache;
  state.rateProbeFailures = probe;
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

// 「临时额度 $4.0118」或「临时额度 $10.79 · 近期到期 $4.01」→ {available, expiring}。
// 网关把 per-site usage 的临时额度窗口写进 quotas.json，display 是这两种格式之一。
function parseTempQuotaDisplay(display) {
  const text = String(display ?? "");
  const nums = [...text.matchAll(/(\d+(?:\.\d+)?)/g)].map((m) => Number(m[1])).filter((n) => Number.isFinite(n));
  if (!nums.length) return null;
  const available = nums[0];
  const expiring = /近期到期/.test(text) && nums.length > 1 ? nums[1] : available;
  return { available, expiring };
}

// 单次调用成本（USD）：近期该 provider 成功调用的 (in + out + cache_read×0.1 +
// cache_write×1.25) token 均量 × 倍率 / quotaPerUsd。cache 读 ~0.1x、写 ~1.25x 是
// newapi 计费惯例。给「临时额度不够一次调用就停」定阈值，比固定值贴得住各站真实单价。
const CACHE_READ_FACTOR = 0.1, CACHE_WRITE_FACTOR = 1.25, DEFAULT_QUOTA_PER_USD = 500000, STOP_FLOOR = 0.02;

function estimateCallCost(rows, providerId, rate) {
  const mine = (rows ?? []).filter((r) => String(r?.provider ?? "") === providerId && Number(r?.status) === 200);
  if (!mine.length) return 0;
  let sum = 0;
  for (const r of mine) {
    sum += (Number(r?.in) || 0) + (Number(r?.out) || 0)
      + (Number(r?.cache_read) || 0) * CACHE_READ_FACTOR
      + (Number(r?.cache_write) || 0) * CACHE_WRITE_FACTOR;
  }
  return (sum / mine.length) * (Number(rate) || 1) / DEFAULT_QUOTA_PER_USD;
}

// 每个 provider 最新鲜的一条「临时额度」窗口读数（同一 provider 多条时取 entry.at
// 最新的一条）。loadExpiring 与临时额度恢复共用这一个选择逻辑。
function tempQuotaReadings(quotas, now = Date.now()) {
  const out = new Map();
  for (const entry of Object.values(quotas ?? {})) {
    const quota = entry?.quota;
    const provider = quota?.provider;
    if (!provider || !isFreshQuota(entry, now)) continue;
    const win = (quota.windows ?? []).find((w) => /临时额度/.test(String(w?.name ?? "")));
    if (!win) continue;
    const resetsAt = Date.parse(win.resetsAt ?? "");
    if (Number.isFinite(resetsAt) && resetsAt <= now) continue; // 已过期的窗口读数不算数
    const parsed = parseTempQuotaDisplay(win.display);
    if (!parsed) continue;
    const ts = Date.parse(entry.at ?? "") || 0;
    const prev = out.get(provider);
    if (!prev || ts > prev.ts) out.set(provider, { ts, parsed, resetsAt: Number.isFinite(resetsAt) ? resetsAt : null, now });
  }
  return out;
}

async function loadExpiring(paths, cfg) {
  const out = [];
  const seenPid = new Set();
  // (1) newapi-checkin state.json 的 tempQuota（非 nativeProvider 站，5 分钟轮询落盘）
  const st = await readJson(paths.checkin, null);
  for (const acc of Object.values(st?.accounts ?? {})) {
    const tq = acc?.tempQuota;
    const checkedAt = Date.parse(tq?.checkedAt ?? "");
    if (!tq?.expiresAt || tq.action === "error" || !Number.isFinite(checkedAt)
      || Date.now() < checkedAt || Date.now() - checkedAt > 15 * 60_000) continue;
    const at = Date.parse(tq.expiresAt);
    if (!Number.isFinite(at) || at < Date.now()) continue;
    const usd = Number(tq.expiringAvailableUsd ?? tq.availableUsd ?? 0);
    if (usd > 0) {
      out.push({ providerId: acc.providerId, usd, available: Number(tq.availableUsd ?? usd), expiresAt: at });
      seenPid.add(acc.providerId);
    }
  }
  // (2) 网关 quotas.json 的「临时额度」窗口（nativeProvider 站——igrok 这类站被 newapi-checkin
  //     的轮询跳过、state.json 里没有，但网关轮询 per-site usage 把额度写进了 quotas.json）。
  //     同一 provider 有多条（旧条目/多账号）时始终取 at 最新的一条——和恢复时的
  //     tempQuotaReadingOf 用同一套选择，避免同轮按旧条目暂停、又按新条目还原。
  const q = await readJson(paths.quotas, null);
  for (const [provider, r] of tempQuotaReadings(q)) {
    if (seenPid.has(provider)) continue;
    const at = Number.isFinite(r.resetsAt) ? r.resetsAt : NaN;
    const live = Number.isFinite(at) && at > r.now;
    if (live && r.parsed.expiring > 0) {
      // 活跃额度 → 优先级（boost/hardPriority）+ 耗尽检测
      out.push({ providerId: provider, usd: r.parsed.expiring, available: r.parsed.available, expiresAt: at, tempQuota: true });
    } else {
      // 无到期时间的窗口（$0 或已耗尽）：不进优先级，交给 runOnce 按单次调用成本判
      // 是否 depleted；哨兵 expiresAt 要撑过同轮 scoreGroup 的 now 检查（1ms 会已过期
      // 导致停调失效）。
      out.push({ providerId: provider, usd: 0, available: r.parsed.available, expiresAt: r.now + 24 * 3600_000, tempQuota: true });
    }
    seenPid.add(provider);
  }
  // (3) 手工
  for (const e of cfg.expiring?.manual ?? []) {
    const at = Date.parse(e.expiresAt);
    if (Number.isFinite(at) && at > Date.now()) out.push({ providerId: e.providerId, usd: Number(e.usd ?? 0), available: Number(e.usd ?? 0), expiresAt: at, manual: true });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 上下文极限：从 400 学每站真实上限，发送前压 max_tokens
// ---------------------------------------------------------------------------
// Each pass consumes a complete usage window. Request identities stay in memory;
// they are never written to state or copied into the gateway snapshot.
function learnContexts(rows, index, state, fullWindow = true) {
  const observations = new Map();
  for (const row of rows ?? []) {
    if (row?.kind || ![400, 413, 422, 429].includes(Number(row?.status))) continue;
    const parsed = parseContextRefusal(row.err ?? row.error ?? row.message);
    if (!parsed?.window) continue;
    const pid = resolvePid(row.observedProvider ?? row.provider, index);
    const model = row.served ?? row.model;
    if (!pid || !model || String(model).startsWith("group/") || pid === "__proto__" || model === "__proto__") continue;
    const key = JSON.stringify([pid, model]);
    const item = observations.get(key) ?? { pid, model, seen: new Set(), first: Infinity, latest: -Infinity };
    const time = Date.parse(row.t);
    if (!Number.isFinite(time) && fullWindow) continue;
    const at = Number.isFinite(time) ? time : Date.now();
    const id = row.route_id ?? row.rid;
    const identity = id == null || id === ""
      ? JSON.stringify([row.t ?? at, row.status, parsed.window, parsed.prompt])
      : JSON.stringify([row.route_id == null ? "request" : "route", id]);
    item.seen.add(identity);
    item.first = Math.min(item.first, at);
    if (at >= item.latest) {
      item.latest = at;
      item.limit = parsed.window;
      item.prompt = parsed.prompt ?? null;
    }
    observations.set(key, item);
  }
  if (fullWindow) {
    for (const models of Object.values(state.contexts ?? {})) {
      for (const info of Object.values(models ?? {})) if (info) info.samples = 0;
    }
  }
  let changed = 0;
  for (const { pid, model, seen, first, latest, limit, prompt } of observations.values()) {
    state.contexts ??= {};
    if (!Object.hasOwn(state.contexts, pid)) state.contexts[pid] = {};
    const models = state.contexts[pid];
    const cur = Object.hasOwn(models, model) ? models[model] : {};
    // Old snapshots used the scan time. Rebase once on actual event time;
    // a truncated or out-of-order replay must not resurrect an older limit.
    if (cur.windowed && cur.updatedAt > latest) {
      cur.samples = seen.size;
      continue;
    }
    if (cur.limit !== limit || cur.updatedAt !== latest) changed++;
    models[model] = {
      ...cur, limit, prompt, windowed: true, samples: seen.size,
      firstAt: cur.windowed ? Math.min(cur.firstAt ?? first, first) : first, updatedAt: latest,
    };
    if (cur.limit !== limit) delete models[model].writeFailed;
  }
  return changed;
}

function learnContextRow(row, index, state) {
  return learnContexts([row], index, state, false) > 0;
}

// 发送前压顶：onProvider 已知目标 provider，估输入，max_tokens + 输入超过学到的
// 上限就压到装得下。报文里没写 max_tokens 的不动（站点默认输出，交给 magpie 的
// reactive 路径兜底）。
function enforceContextBody(body, providerId, model, state, cfg) {
  if (!body || typeof body !== "object") return body;
  const limits = state?.contexts?.[providerId];
  if (!limits) return body;
  const key = limits[model] !== undefined ? model : (String(model).includes("/") ? String(model).split("/").pop() : null);
  const info = key ? limits[key] : null;
  return clampContext(body, info?.limit, cfg?.contexts)?.out ?? body;
}

// 回写：学到的上限 → magpie model context <pid>/<model> <n>。只在变化时写，
// 免得每 5 分钟打一遍 CLI。written 记上次写过的值；写失败（provider 已删、站点
// 不认这个模型）记 writeFailed，同一 limit 隔 6 小时再试，避免每轮刷 CLI 和日志。
const CONTEXT_WRITE_RETRY_MS = 6 * 3600_000;
async function writeContextsBack(state, cfg, log, budget = null) {
  if (cfg?.contexts?.writeBack === false) return [];
  const written = [];
  let count = 0;
  const maxWrites = Math.max(0, finite(cfg.scheduler?.maxContextWritesPerTick, 0));
  const estimate = Math.max(1, finite(cfg.scheduler?.contextWriteEstimateMs, 10000));
  const reserveGroupCommands = Math.max(1, finite(cfg.scheduler?.groupWriteReserveCount, 3));
  const reserveManagedMs = budget ? budget.estimateMs() * reserveGroupCommands : 0;
  for (const [pid, models] of Object.entries(state?.contexts ?? {})) {
    for (const [model, info] of Object.entries(models ?? {})) {
      const limit = info?.limit;
      if (!(limit > 0) || info?.written === limit) continue;
      const failed = info?.writeFailed;
      if (failed && failed.limit === limit && Date.now() - Number(failed.at ?? 0) < CONTEXT_WRITE_RETRY_MS) continue;
      if (maxWrites > 0 && count >= maxWrites) continue;
      if (!cfg.dryRun && budget && !budget.canSpendMs(estimate, 1, reserveManagedMs)) continue;
      count++;
      try {
        await runMagpie(["model", "context", `${pid}/${model}`, String(limit)], cliTimeouts.aux);
        info.written = limit;
        delete info.writeFailed;
        written.push(`${pid}/${model}=${limit}`);
      } catch (e) {
        info.writeFailed = { limit, at: Date.now() };
        log?.(`context 回写失败 ${pid}/${model}: ${String(e?.message ?? e).slice(0, 80)}（6h 后重试）`);
      }
    }
  }
  return written;
}

// ---------------------------------------------------------------------------
// 打分
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// 应用
// ---------------------------------------------------------------------------
// Group writes normally go through the host web API when it is reachable on
// this machine: it is the same save path the Routing page uses and it runs in
// the already-warm daemon, while spawning `magpie group set` rebuilds the
// whole catalog from disk (on slow hosts that exceeded the CLI timeout).
// Fall back to the CLI whenever the web endpoint, session or shape is unknown.
let webSession = null;
async function hostWebBase() {
  const explicit = process.env.MAGPIE_WEB_URL || process.env.MAGPIE_WEB_ADDR;
  if (explicit) {
    const text = /^[a-z]+:\/\//i.test(explicit) ? explicit : `http://${explicit}`;
    try { return new URL(text).origin; } catch {}
  }
  try {
    const raw = await readFile(`/proc/${process.ppid}/cmdline`);
    const args = raw.toString().split("\0").filter(Boolean);
    for (let i = 0; i < args.length; i++) {
      let value = null;
      if (args[i].startsWith("--web=")) value = args[i].slice(6);
      else if (args[i] === "--web" && args[i + 1]) value = args[++i];
      if (!value) continue;
      const hostPort = value.replace(/^[a-z]+:\/\//i, "");
      const m = hostPort.match(/^(.*):(\d+)$/);
      if (!m) continue;
      let host = m[1] || "127.0.0.1";
      if (host === "0.0.0.0" || host === "[::]" || host === "::") host = "127.0.0.1";
      if (host.includes(":") && !host.startsWith("[")) host = `[${host}]`;
      return `http://${host}:${m[2]}`;
    }
  } catch {}
  return null;
}
async function webLogin(base) {
  const key = process.env.MAGPIE_WEB_KEY;
  if (!key) return null;
  const res = await fetch(`${base}/?k=${encodeURIComponent(key)}`, {
    redirect: "manual", signal: AbortSignal.timeout(5000),
  });
  try { await res.body?.cancel(); } catch {}
  const headers = typeof res.headers.getSetCookie === "function"
    ? res.headers.getSetCookie() : [res.headers.get("set-cookie")].filter(Boolean);
  const cookies = headers.map(x => String(x).split(";")[0].trim()).filter(x => /^magpie_web_\d+=/.test(x));
  return cookies.length ? cookies.join("; ") : null;
}
async function webGroupSnapshot(id) {
  const base = await hostWebBase();
  if (!base) return null;
  if (!webSession || webSession.base !== base) {
    webSession = { base, cookie: await webLogin(base) };
  }
  if (!webSession?.cookie) return null;
  const headers = { Cookie: webSession.cookie };
  const got = await fetch(`${base}/api/groups`, { headers, signal: AbortSignal.timeout(10_000) });
  if (got.status === 401) { webSession = null; return null; }
  if (!got.ok) { try { await got.body?.cancel(); } catch {} return null; }
  const doc = await got.json();
  const list = Array.isArray(doc?.groups) ? doc.groups : [];
  const canon = groupCanonical(id);
  const group = list.find(g => g?.ref === id || g?.id === id || groupCanonical(g?.ref ?? g?.id ?? "") === canon);
  if (!group) return null;
  return { base, headers, payload: { ...group } };
}
async function webSaveGroup(snapshot) {
  const res = await fetch(`${snapshot.base}/api/groups/save`, {
    method: "POST",
    headers: { ...snapshot.headers, "Content-Type": "application/json" },
    body: JSON.stringify(snapshot.payload),
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 401) webSession = null;
  try { await res.body?.cancel(); } catch {}
  return res.ok;
}
async function webApplyGroup(id, routing, weights, members, stays) {
  const snapshot = await webGroupSnapshot(id);
  if (!snapshot) return false;
  const { payload } = snapshot;
  // groupJSON embeds provider.Group; derived read-only fields are ignored by
  // the host decoder, and the raw group fields go back unchanged except ours.
  if (routing) payload.routing = routing === "smart" ? "" : routing;
  if (stays) payload.affinity = stays === "auto" ? "" : stays;
  if (routing === "order" && Array.isArray(members) && members.length) payload.members = members;
  if (weights && Object.keys(weights).length) {
    if (Object.values(weights).some(w => !Number.isSafeInteger(Number(w)))) return false;
    payload.weights = Object.fromEntries(Object.entries(weights).map(([m, w]) => [m, Math.max(1, Math.round(Number(w)))]));
    delete payload.weightTenths;
  }
  return webSaveGroup(snapshot);
}
async function webChangeMembers(id, values, adding) {
  const snapshot = await webGroupSnapshot(id);
  if (!snapshot) return false;
  const { payload } = snapshot;
  const matched = new Set(Array.isArray(payload.matched) ? payload.matched : []);
  const named = (Array.isArray(payload.members) ? payload.members : []).filter(m => !matched.has(m));
  const next = adding ? [...named.filter(m => !values.includes(m)), ...values] : named.filter(m => !values.includes(m));
  if (equalList(next, named)) return true;
  payload.members = next;
  return webSaveGroup(snapshot);
}
function equalList(a, b) { return a.length === b.length && a.every((x, i) => x === b[i]); }
async function applyGroup(cliId, routing, weights, members, stays) {
  try {
    if (await webApplyGroup(cliId, routing, weights, members, stays)) return;
  } catch { /* web unavailable: CLI fallback below */ }
  const args = ["group", "set", cliId, `routing=${routing}`];
  if (stays) args.push(`stays=${stays}`);
  if (routing === "order" && members?.length) args.push(`models=${members.join(",")}`);
  if (weights && Object.keys(weights).length) {
    args.push(`weight=${Object.entries(weights).map(([m, w]) => `${m}=${w}`).join(",")}`);
  }
  return runMagpie(args, cliTimeouts.group);
}

const sameList = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const PLUGIN_ROUTING_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9][A-Za-z0-9._-]*$/;
const validGroupLive = live => (GROUP_ROUTINGS.has(live.routing) || PLUGIN_ROUTING_RE.test(live.routing)) && Boolean(live.stays)
  && live.members.every(m => MEMBER_RE.test(m)) && new Set(live.members).size === live.members.length;
const cliGroupReader = { async read(id) { return parseGroupLive(await runMagpie(["group", id], cliTimeouts.group)); } };
const readGroup = id => cliGroupReader.read(id);

function agreesWithCensus(group, live) {
  return validGroupLive(live) && live.routing !== "manual"
    && group.routing === live.routing && group.stays === live.stays
    && sameList(group.members, live.members) && sameList(group.patterns, live.patterns)
    && group.members.every(member => group.unavailable.has(member) === live.unavailable.has(member));
}

function unchangedAfterWrite(before, after, members, routing = before.routing, stays = before.stays) {
  return validGroupLive(after) && after.routing === routing && after.stays === stays
    && sameList(after.namedMembers, members) && sameList(after.patterns, before.patterns)
    && sameList(after.matched, before.matched)
    && members.filter(m => before.members.includes(m)).every(m => before.unavailable.has(m) === after.unavailable.has(m));
}

function groupIntent(g, weights, stays) {
  return { routing: "weight", members: g.members, weights, stays };
}

async function applyGroupIntent(g, intent, cfg, state, report, now, budget = null, reader = cliGroupReader) {
  if (budget && !budget.canSpend(1)) return "deferred";
  const id = g.cliId;
  const { routing, stays, weights } = intent;
  const clearPending = () => {
    if (!state.pendingWeights || !Object.hasOwn(state.pendingWeights, id)) return;
    delete state.pendingWeights[id];
    if (!Object.keys(state.pendingWeights).length) delete state.pendingWeights;
  };
  let phase = `${routing}-read`;
  let liveChecked = false;
  try {
    const live = await reader.read(id);
    liveChecked = true;
    let stagedAdopt = null;
    const liveWeights = Object.fromEntries(live.members.map(m => [m, live.weights[m] ?? 1]));
    const adoptLive = (verifiedStays) => {
      delete state.overrides[id];
      clearPending();
      state.applied[id] = { routing: "weight", stays: verifiedStays, weights: liveWeights, at: new Date(now).toISOString() };
      stagedAdopt = null;
    };
    const commitStaged = () => {
      if (stagedAdopt) adoptLive(stagedAdopt.stays);
    };
    phase = `${routing}-conflict`;
    if (!agreesWithCensus(g, live)) throw new Error("live routing, stays, members or patterns differ from census");
    let prev = state.applied[id];
    const matchingWeights = (candidate, tol) => Object.entries(candidate ?? {}).every(([m, w]) => {
      const got = live.weights[m] ?? 1;
      return Math.min(got, w) < cfg.minWeight ? got === w : Math.abs(got - w) <= tol;
    });
    if (prev?.routing === "weight" && live.routing === "weight" && !matchingWeights(prev.weights, 0)) {
      // Live weights changed outside the last verified write. If a previous
      // write landed before its readback failed, adopt that intended live state
      // as verified before judging this round. If live instead matches this
      // round's intent, adopt it as well. Otherwise preserve manual changes by
      // blocking only this round; later rounds re-read live and re-evaluate.
      const pending = state.pendingWeights?.[id];
      const pendingMatch = routing === "weight" && pending?.routing === "weight"
        && live.stays === pending.stays && matchingWeights(pending.weights, 0);
      if (pendingMatch) {
        // A previous write likely succeeded but its readback was interrupted.
        // Stage the recovery; committing it before the budget gate would make a
        // deferred round mutate applied/pending state without writing anything.
        stagedAdopt = { stays: pending.stays };
        prev = { routing: "weight", stays: pending.stays, weights: liveWeights };
      } else if (routing === "weight" && live.stays === stays && matchingWeights(weights, cfg.hysteresis)) {
        adoptLive(stays);
        report.unchanged++;
        return "unchanged";
      } else {
        // Manual live weights changed since the last verified write. Preserve
        // them (no write this round), but adopt the live routing/stays/weights
        // as the new baseline so the next round re-evaluates instead of
        // repeating the same conflict forever.
        adoptLive(live.stays);
        throw new Error("live weights differ from the last verified write");
      }
    }
    if (routing === "weight" && live.routing === routing && live.stays === stays && matchingWeights(weights, 0)) {
      commitStaged();
      report.unchanged++;
      delete state.overrides[id];
      clearPending();
      return "unchanged";
    }
    if (routing === "weight" && prev?.routing === routing && prev.stays === stays
      && live.routing === routing && live.stays === stays && matchingWeights(weights, cfg.hysteresis)) {
      commitStaged();
      report.unchanged++;
      delete state.overrides[id];
      clearPending();
      return "unchanged";
    }
    if (!cfg.dryRun && budget && !budget.canSpend(2)) return "deferred";
    commitStaged();
    clearPending();
    if (!cfg.dryRun) {
      phase = `${routing}-write`;
      if (routing === "weight") {
        state.pendingWeights ??= {};
        state.pendingWeights[id] = { routing, stays, weights, at: new Date(now).toISOString() };
      }
      await applyGroup(id, routing, weights, null, stays);
      phase = `${routing}-readback`;
      const saved = await reader.read(id, { fresh: true });
      if (!unchangedAfterWrite(live, saved, live.namedMembers, routing, stays)
        || Object.entries(weights ?? {}).some(([m, w]) => (saved.weights[m] ?? 1) !== w)) {
        throw new Error("live routing, stays, members, patterns or weights differ from intent");
      }
      if (routing === "weight") {
        delete state.overrides[id];
        clearPending();
        state.applied[id] = { routing, stays, weights, at: new Date(now).toISOString() };
      }
    }
    report[routing === "weight" ? "tuned" : "overridden"]++;
    log(`${cfg.dryRun ? "[dry-run] " : ""}${id}: ${routing} ${stays}`);
    return "done";
  } catch (err) {
    report.failures.push({ group: id, phase });
    log(`${id}: ${phase}: ${err.message}`);
    return liveChecked ? "failed-checked" : "failed";
  }
}

// Never rewrite models from a partial list: order is a whole-group operation.
// Read the daemon's full member list, exclude pattern/manual groups, then write
// and read back. A host that cannot do this only skips the order write.
async function prioritizeGroup(g, hard, cfg, state, report, now, budget = null, reader = cliGroupReader) {
  const id = g.cliId;
  if (budget && !budget.canSpend(1)) return "deferred";
  let phase = "order-read";
  let liveChecked = false;
  try {
    const live = await reader.read(id);
    liveChecked = true;
    if (!live.routing || live.routing === "manual" || live.patterns.length
      || !g.members.every(m => live.members.includes(m))) {
      throw new Error("group changed or incomplete");
    }
    const pinned = m => hard.includes(m.split("/")[0]);
    const ordered = [...live.members.filter(pinned), ...live.members.filter(m => !pinned(m))];
    const stays = cfg.staysGroups?.[id] ?? cfg.stays;
    const matches = group => group.routing === "order" && group.stays === stays
      && group.members.length === ordered.length && ordered.every((m, i) => group.members[i] === m);
    if (matches(live)) {
      report.unchanged++;
      return "unchanged";
    }
    if (!cfg.dryRun && budget && !budget.canSpend(2)) return "deferred";
    if (!cfg.dryRun) {
      // A failing CLI or readback may follow a successful save. Retain recovery
      // metadata without claiming a verified override in the report.
      state.overrides[id] ??= {
        prevRouting: live.routing, prevWeights: state.applied[id]?.weights ?? {}, at: new Date(now).toISOString(),
      };
      phase = "order-write";
      await applyGroup(id, "order", null, ordered, stays);
      phase = "order-readback";
      const saved = await reader.read(id, { fresh: true });
      if (!matches(saved)) throw new Error("group order readback mismatch");
    }
    report.overridden++;
    log(`${cfg.dryRun ? "[dry-run] " : ""}${id}: 临期保障 → order，置顶 ${hard.join(",")}`);
    return "done";
  } catch (err) {
    report.failures.push({ group: id, phase });
    log(`${id}: ${phase} 失败 ${err?.message ?? err}`);
    return liveChecked ? "failed-checked" : "failed";
  }
}

async function changeMembers(g, values, adding, report, budget = null, reader = cliGroupReader) {
  const id = g.cliId, op = adding ? "add" : "prune";
  if (budget && !budget.canSpend(1)) return "deferred";
  let phase = `${op}-read`;
  let liveChecked = false;
  try {
    const before = await reader.read(id);
    liveChecked = true;
    phase = `${op}-conflict`;
    if (!agreesWithCensus(g, before)) throw new Error("group changed since census");
    const expected = adding ? [...before.namedMembers, ...values] : before.namedMembers.filter(m => !values.includes(m));
    if (budget && !budget.canSpend(2)) return "deferred";
    phase = `${op}-write`;
    if (!await webChangeMembers(id, values, adding)) {
      await runMagpie(["group", "set", id, `models${adding ? "+" : "-"}=${values.join(",")}`], cliTimeouts.group);
    }
    phase = `${op}-readback`;
    const saved = await reader.read(id, { fresh: true });
    if (!unchangedAfterWrite(before, saved, expected)
      || expected.some(m => (before.weights[m] ?? 1) !== (saved.weights[m] ?? 1))) throw new Error("member readback mismatch");
    g.members = saved.members;
    g.unavailable = saved.unavailable;
    return "done";
  } catch (err) {
    report.failures.push({ group: id, phase });
    log(`${id}: ${phase}: ${err.message}`);
    return liveChecked ? "failed-checked" : "failed";
  }
}

// 组要不要动：成员（顺序+内容）、routing、stays 任一不同才动，避免每 5 分钟空写。
// 只比「命名成员」：pattern 匹配到的成员由 magpie 实时算出，不是组成员表里写死的。
function groupNeedsChange(cur, spec) {
  const models = (spec?.models ?? []).filter(Boolean);
  if (!models.length) return false;
  const curMembers = cur?.namedMembers ?? cur?.members ?? [];
  const sameMembers = curMembers.length === models.length && curMembers.every((m, i) => m === models[i]);
  const sameRouting = !spec.routing || cur?.routing === spec.routing;
  const sameStays = !spec.stays || cur?.stays === spec.stays;
  return !(sameMembers && sameRouting && sameStays);
}

// magpie 的组 pattern（#766）是按「provider/model」表达式自动维护成员的模型级规则：
// 新站点/新暴露模型自动加入，上游摘除自动离开。配置在 manage.patterns，用
// models+= / models-= 单独增删 pattern，避免 models= 把命名成员或其它规则冲掉。
function patternMatches(pattern, id, { strict = false } = {}) {
  const cleaned = cleanPattern(pattern);
  if (cleaned === null) return !strict; // unreadable pattern: conservative unless strict
  let p = cleaned;
  if (p.startsWith("free:")) p = p.slice(5).trim();
  if (!p) return false;
  if (p.startsWith("re:")) {
    let src = p.slice(3);
    let icase = true;
    const flag = src.match(/^\(\?(-?i)\)/);
    if (flag) { icase = flag[1] !== "-i"; src = src.slice(flag[0].length); }
    for (const flags of (icase ? ["iu", "i", "u", ""] : ["u", ""])) {
      try { return new RegExp(`^(?:${src})$`, flags).test(id); } catch { /* try next */ }
    }
    // 读不懂的正则（lookahead 之类）保守当作「可能覆盖」：宁可少摘一个成员，不误摘
    return !strict;
  }
  const esc = p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  // Unicode simple case folding needs the `u` flag too (k matches U+212A, s
  // matches U+017F). Fall back for engines without it.
  for (const flags of ["iu", "i", "u", ""]) {
    try { return new RegExp(`^${esc}$`, flags).test(id); } catch { /* try next */ }
  }
  return !strict;
}

// 配置驱动 reconcile：把 config.manage 里声明的组/别名/规则对齐到 magpie。
// 读现状 → diff → 变了才 group add/set / model name，没变不动。跑在 tick 里（Bun 侧有 CLI）。
async function reconcileManaged(paths, cfg, log, conflicts = [], budget = null, reader = null) {
  configureCli(cfg);
  const manage = cfg?.manage ?? {};
  const report = { groups: 0, aliases: 0, patterns: 0, deferred: 0, failures: [] };
  if (cfg.dryRun) return report;
  let groupReader = reader;
  if (!groupReader) {
    try {
      const doc = await readJson(paths.providers, null);
      if (Array.isArray(doc?.groups)) {
        const served = await loadServedModels(paths, { now: Date.now() });
        const current = await readJson(paths.state, {});
        groupReader = createFileGroupReader(paths, doc, served, current);
      }
    } catch { groupReader = null; }
  }
  const readOne = id => groupReader ? groupReader.read(id) : readGroup(id);
  const blockedGroups = new Set(conflicts);
  const blockedPatterns = new Set();
  const fail = (blocked, id, phase, err) => {
    blocked.add(id);
    report.failures.push({ group: id, phase });
    log(`manage: ${id}: ${phase}: ${err.message}`);
  };
  for (const [id, spec] of Object.entries(manage.groups ?? {})) {
    if (blockedGroups.has(id)) continue;
    if (budget && !budget.canSpend(1)) { report.deferred++; break; }
    const models = (spec?.models ?? []).filter(Boolean);
    if (!models.length) continue;
    let phase = "managed-read";
    try {
      const before = await readOne(id);
      if (!validGroupLive(before) || before.routing === "manual") throw new Error("incomplete or manual group");
      // Pattern groups only manage their declared patterns; membership and
      // routing stay with manage.patterns / the host so pattern overlap or a
      // reorder cannot rewrite dynamic members.
      if (before.patterns.length > 0) continue;
      if (!groupNeedsChange(before, spec)) continue;
      if (budget && !budget.canSpend(2)) { report.deferred++; break; }
      const remove = before.namedMembers.filter(m => !models.includes(m));
      const add = models.filter(m => !before.namedMembers.includes(m));
      phase = "managed-precondition";
      if (!sameList(models, [...before.namedMembers.filter(m => !remove.includes(m)), ...add])
        || models.some(m => !MEMBER_RE.test(m) || before.matched.includes(m))) {
        throw new Error("host cannot conditionally replace group membership");
      }
      const args = ["group", "set", id];
      if (add.length) args.push(`models+=${add.join(",")}`);
      if (remove.length) args.push(`models-=${remove.join(",")}`);
      if (spec.routing) args.push(`routing=${spec.routing}`);
      if (spec.stays) args.push(`stays=${spec.stays}`);
      phase = "managed-write";
      await runMagpie(args, cliTimeouts.group);
      phase = "managed-readback";
      const saved = await readOne(id);
      if (!unchangedAfterWrite(before, saved, models, spec.routing ?? before.routing, spec.stays ?? before.stays)) throw new Error("managed group readback mismatch");
      report.groups++;
    } catch (err) { fail(blockedGroups, id, phase, err); }
  }
  for (const [target, alias] of Object.entries(manage.aliases ?? {})) {
    if (budget && !budget.canSpend(1)) { report.deferred++; break; }
    try {
      const curName = (await runMagpie(["model", "name", target], cliTimeouts.aux)).trim();
      if (curName === alias) continue;
      if (budget && !budget.canSpend(2)) { report.deferred++; break; }
      await runMagpie(["model", "name", target, alias], cliTimeouts.aux);
      if ((await runMagpie(["model", "name", target], cliTimeouts.aux)).trim() !== alias) throw new Error("alias readback mismatch");
      report.aliases++;
    } catch (err) { fail(blockedGroups, target, "alias", err); }
  }
  for (const [id, want] of Object.entries(manage.patterns ?? {})) {
    if (blockedPatterns.has(id)) continue;
    if (budget && !budget.canSpend(1)) { report.deferred++; break; }
    let phase = "patterns-read";
    try {
      const cleaned = (Array.isArray(want) ? want : [want]).filter(Boolean).map(cleanPattern);
      if (cleaned.some(p => p === null)) throw new Error("invalid pattern declaration");
      const patterns = [...new Set(cleaned.filter(Boolean))];
      const before = await readOne(id);
      if (!validGroupLive(before)) throw new Error("incomplete group");
      const remove = before.patterns.filter(p => !patterns.includes(p));
      const add = patterns.filter(p => !before.patterns.includes(p));
      if (!remove.length && !add.length) continue;
      if (budget && !budget.canSpend(2)) { report.deferred++; break; }
      phase = "patterns-write";
      await runMagpie(["group", "set", id, ...add.map(p => `models+=${p}`), ...remove.map(p => `models-=${p}`)], cliTimeouts.group);
      phase = "patterns-readback";
      const saved = await readOne(id);
      if (!validGroupLive(saved) || saved.routing !== before.routing || saved.stays !== before.stays
        || !sameList(saved.namedMembers, before.namedMembers) || !sameList([...saved.patterns].sort(), [...patterns].sort())) {
        throw new Error("pattern readback mismatch");
      }
      report.patterns += add.length + remove.length;
    } catch (err) { fail(blockedPatterns, id, phase, err); }
  }
  return report;
}

// 临时额度不够一次调用：不关供应商（off 会让供应商界面禁用、usage 卡也不再刷新），
// 而是用 magpie 原生的「provider models <id> none」（编辑器里的 Select none、列表上的
// 「仅看用量」）：供应商保持启用，余额与用量照常读，但它的模型不列出、不进任何路由组或
// 回退、也不被 provider/model 直连命中 —— 界面不禁用，只是不路由。
// 只接管本插件自己按过的 provider（state.tempQuotaPaused）；人工 off、人工 Select none
// 不碰，newapi-checkin 自己管的 tempQuota 站也不碰。恢复时按暂停前记下的模型选择
// （all / best / free / 命名列表）原样还原；恢复条件是读到一个新鲜的临时额度读数
// >= 暂停前按单次调用成本算出的阈值（provider 一直启用，网关照常刷新 usage 卡）。
const PICK_KEYWORDS = new Set(["none", "best", "free", "all", "-"]);

// How to put a provider's saved model selection back. `provider models <id> a b`
// treats +x/-x as edits and none/best/free/all/- as keywords, so a saved pick
// that spells one of those (or starts with +/-) goes through `provider set
// models=a,b` instead, which assigns the list verbatim.
function restoreModelSelectionArgs(pid, saved = {}) {
  if (saved.bestInFamily) return { args: ["provider", "models", pid, "best"] };
  if (saved.freeOnly) return { args: ["provider", "models", pid, "free"] };
  const models = Array.isArray(saved.models) ? saved.models.filter((id) => typeof id === "string" && id) : [];
  if (!models.length) return { args: ["provider", "models", pid, "all"] };
  const unsafe = models.some((id) => /^[+-]/.test(id) || PICK_KEYWORDS.has(id));
  if (!unsafe) return { args: ["provider", "models", pid, ...models] };
  if (!models.some((id) => id.includes(","))) return { args: ["provider", "set", pid, `models=${models.join(",")}`] };
  return { error: "保存的模型选择含 +/- 开头或关键字且含逗号，无法安全还原" };
}

// 临时额度暂停记录要在 provider 记录的变动里活下来：
// 插件卸载/改名时 magpie 会把只有 picks 的 provider 记录收进 providers.json 的
// pluginLeft（plugin_left.go setAside；重装时按包名认领，包名一变就认不回）。这时
// providers.json 里连续几轮看不到它，但 provider 还在组里被路由——暂停记录是我们唯一
// 「这站该停」的凭据，一轮看不到就删，它一回来就带着全部模型按满权重被调
// （2026-12-24 igrok：插件改名那一轮记录被静默删除，之后临时额度 $0.00 的它被调了
// 308 次）。所以 pluginLeft 里有它就无限期保留；纯缺失也要连续这么多轮才清，清必留日志。
const TEMP_QUOTA_MISSING_LIMIT = 12;

async function reconcileTempQuotaPause(paths, cfg, state, expiring, log, knownProviders, budget = null, options = {}) {
  const resumeOnly = options.resumeOnly === true;
  const handledResumes = options.handledResumes ?? new Set();
  const skip = new Set(cfg.skipProviders ?? []);
  const accounts = await readJson(paths.accounts, null);
  const checkinManaged = new Set((accounts?.accounts ?? [])
    .filter((a) => a?.tempQuota === true && a?.nativeProvider !== true && a?.routeEnabled !== false)
    .map((a) => a.providerId).filter(Boolean));
  let providersDoc = null;
  const loadProviders = async () => {
    const doc = await readJson(paths.providers, null);
    if (!doc || !Array.isArray(doc.providers)) return null;
    providersDoc = doc;
    return doc;
  };
  const providerOf = (pid) => (providersDoc?.providers ?? []).find((p) => p?.id === pid);
  // 「provider 还在」不等于「providers.json 里有它的记录」：插件 provider 没被选过模型
  // 就不留记录，但它在组里照样被路由。known 是 magpie groups 列出的成员 provider
  // （runOnce 传进来）；aside 是插件卸载时被收进 pluginLeft 的记录；deleted 是 magpie
  // 记下的删除事件（重加后仍留着旧条目，所以只看「删除晚于暂停」）。
  const known = new Set(knownProviders ?? []);
  // 写在函数里、取的时候才算：pluginLeft 要等 loadProviders() 跑过才读得到。
  const asideIds = () => new Set((providersDoc?.pluginLeft ?? []).map((l) => l?.provider?.id).filter(Boolean));
  const lastDeletedAt = (pid) => {
    let at = 0;
    for (const d of providersDoc?.deleted ?? []) {
      if (d?.id !== pid) continue;
      const t = Date.parse(d?.at ?? "");
      if (Number.isFinite(t) && t > at) at = t;
    }
    return at;
  };
  state.tempQuotaPaused ??= {};
  state.tempQuotaSkipped ??= {};
  const result = { paused: [], resumed: [], deferred: 0 };
  // Existing quota pauses must recover before spending the headroom reserved for group work.
  const canAux = (reserveGroupWrites = true) => !budget || budget.canSpendMs(
    Math.max(1, finite(cfg.scheduler?.rateReadEstimateMs, 10000)),
    1,
    reserveGroupWrites
      ? Math.max(0, finite(cfg.scheduler?.groupReadEstimateMs, 20000)) * Math.max(1, finite(cfg.scheduler?.groupWriteReserveCount, 3))
      : 0,
  );
  // providers.json 读不到（被非原子写/临时缺失）时既不能把记录当成「provider 已删除」
  // 清账，也不该发暂停/恢复命令：整轮等下一次。
  if (!(await loadProviders())) {
    log?.("providers.json 读不到，本轮跳过临时额度暂停/恢复");
    return result;
  }
  const stopUsd = Number(cfg.expiring?.stopUsd ?? 0.3);
  const enabled = cfg.expiring?.stopRouting !== false && stopUsd > 0;
  let changed = false;
  const persist = async () => {
    if (cfg.dryRun || !changed) return;
    try { await writeJsonAtomic(paths.state, state); changed = false; }
    catch (err) { log?.(`临时额度暂停记录写盘失败：${err?.message ?? err}`); } // 保留 changed，下次 persist 再试
  };
  // 旧版（曾用 magpie provider off --for 停调）的 state.tempQuotaOff：只有记录里的
  // edited 与当前一致（确认当时是插件关的、之后没人动过）才放回启用；缺 edited 或对
  // 不上就放弃接管，不覆盖人工 off；命令失败保留记录。
  if (!resumeOnly && state.tempQuotaOff && typeof state.tempQuotaOff === "object") {
    for (const pid of Object.keys(state.tempQuotaOff)) {
      const rec = state.tempQuotaOff[pid] ?? {};
      delete state.tempQuotaOff[pid];
      changed = true;
      const cur = providerOf(pid);
      if (cur?.off !== true) continue;
      if (skip.has(pid) || checkinManaged.has(pid)) {
        log?.(`${pid}: 旧停调记录跳过（skipProviders 或签到插件管理）`);
        continue;
      }
      if (!rec.edited || !cur.edited || cur.edited !== rec.edited) {
        log?.(`${pid}: 旧停调记录放弃接管（缺 edited 或 provider 被人工改过），保持当前 off`);
        continue;
      }
      if (cfg.dryRun) { log?.(`[dry-run] 迁移旧停调：magpie provider on ${pid}`); continue; }
      if (!canAux()) { state.tempQuotaOff[pid] = rec; changed = true; result.deferred++; continue; }
      try {
        await runMagpie(["provider", "on", pid], cliTimeouts.aux);
        if (!(await loadProviders())) {
          state.tempQuotaOff[pid] = rec; changed = true;
          log?.(`${pid}: 旧停调迁移后 providers.json 读不到，保留记录`);
          continue;
        }
        log?.(`${pid}: 迁移旧停调：magpie provider on ${pid}（改用仅看用量暂停路由）`);
      } catch (err) {
        state.tempQuotaOff[pid] = rec; changed = true;
        log?.(`迁移旧停调 ${pid} 失败：${err?.message ?? err}`);
      }
    }
    if (!Object.keys(state.tempQuotaOff).length) delete state.tempQuotaOff;
    await persist();
  }
  // 该 provider 的临时额度新读数：和 loadExpiring 同一选择（at 最新的一条）；没有新鲜
  // 读数返回 null（等网关下次刷新）。
  const freshTempQuota = async (pid) => {
    const quotas = await readJson(paths.quotas, null);
    return tempQuotaReadings(quotas).get(pid)?.parsed ?? null;
  };
  if (!resumeOnly && enabled) {
    for (const e of expiring ?? []) {
      const pid = e.providerId;
      if (!pid || !e.tempQuota || e.manual || skip.has(pid) || checkinManaged.has(pid)) continue;
      const threshold = e.stopUsd ?? stopUsd;
      // An invalid usage window leaves one-call cost unknown. Unknown cost is
      // not evidence for a new pause: existing `costUnknown` pause records are
      // kept by the resume loop until valid cost evidence returns, and
      // providers without a pause record keep routing under their current
      // selection instead of being paused broadly.
      if (e.costKnown === false) continue;
      if (!(Number.isFinite(e.available) && e.available < threshold)) continue;
      if (state.tempQuotaPaused[pid] || handledResumes.has(pid)) continue;
      const cur = providerOf(pid);
      // 记录不在不等于站不在：插件 provider 没选过模型就不留记录，但它在组里照常被路由
      // （igrok 重装后就是这样）。组里有它就能按，按完 magpie 会为它写一条 picks 记录。
      if (!cur && !known.has(pid)) continue;
      if (cur?.off === true || cur?.noModels === true) continue; // 人工/其它机制的状态，不接管
      if (Array.isArray(cur?.match) && cur.match.length) {
        // provider 自己的 match 图案让 picking() 为真：magpie 存盘 normalize 会把
        // NoModels 清掉，`provider models <id> none` 不是 Select none（照旧按图案服务）。
        const why = "provider 带模型匹配规则（match），Select none 对它不生效";
        if (state.tempQuotaSkipped[pid] !== why) {
          state.tempQuotaSkipped[pid] = why; changed = true;
          log?.(`${pid}: ${why}，跳过临时额度暂停`);
        }
        continue;
      }
      delete state.tempQuotaSkipped[pid];
      const whyPause = `临时额度 $${e.available} < 一次调用 $${threshold.toFixed(4)}`;
      if (cfg.dryRun) {
        result.paused.push(pid);
        log(`[dry-run] ${whyPause}：magpie provider models ${pid} none（保持启用，仅不路由）`);
        continue;
      }
      if (!canAux()) { result.deferred++; continue; }
      const saved = {
        models: Array.isArray(cur?.models) && cur.models.length ? [...cur.models] : null,
        bestInFamily: cur?.bestInFamily === true,
        freeOnly: cur?.freeOnly === true,
      };
      // 先落记录再发命令：命令可能在 magpie Save 之后失败（例如 joinPicks 写设置失败），
      // 先把所有权记下来，才不会留下永久 Select none 却没人还原。
      const record = { at: new Date().toISOString(), available: e.available, stopUsd: threshold, saved, edited: cur?.edited ?? null };
      state.tempQuotaPaused[pid] = record;
      changed = true;
      await persist();
      let cliErr = null;
      try { await runMagpie(["provider", "models", pid, "none"], cliTimeouts.aux); }
      catch (err) { cliErr = err; log?.(`暂停路由 ${pid} 命令失败：${err?.message ?? err}`); }
      const doc = await loadProviders();
      if (!doc) {
        log?.(`${pid}: 暂停后 providers.json 读不到，保留记录等下一轮确认`);
        continue;
      }
      const after = providerOf(pid);
      if (after?.noModels === true) {
        state.tempQuotaPaused[pid].edited = after.edited ?? state.tempQuotaPaused[pid].edited;
        changed = true; await persist();
        result.paused.push(pid);
        log(`${whyPause}：${pid} 暂停路由（供应商保持启用，模型仅看用量）`);
      } else {
        delete state.tempQuotaPaused[pid]; changed = true; await persist();
        log?.(`暂停路由 ${pid} 未生效${cliErr ? "（命令失败）" : ""}：noModels 未置上，回滚记录`);
      }
    }
    await persist();
  }
  for (const pid of Object.keys(state.tempQuotaPaused)) {
    if (result.paused.includes(pid) || handledResumes.has(pid)) continue;
    const recorded = state.tempQuotaPaused[pid] ?? {};
    const cur = providerOf(pid);
    // The priority pass only handles an owned, visible pause with a known cost.
    // Missing records and unknown costs stay in the full pass; an already-restored
    // provider's stale record may be cleared without changing its selection.
    if (resumeOnly && (!cur || cur.off === true || cur.noModels === true && recorded.costUnknown)) continue;
    // provider 记录暂时不在 providers.json 里，不代表站没了：插件卸载/改名时 magpie 会把
    // 只有 picks 的记录收进 pluginLeft（认不回来就一直躺着），重装后又以「全模型」重新
    // 出现。旧版在这里一轮看不到就清账，暂停就这么丢了（2026-12-24 igrok）。现在：
    // 除了「magpie 记了晚于本次暂停的删除」以外，都不当场清——pluginLeft 里有它、或它仍在
    // 组里、或还没连续缺 MISSING_LIMIT 轮 → 留着，等它回来再按上；真没了才清，且一定留日志。
    if (!cur) {
      const miss = (Number(recorded.missingRounds) || 0) + 1;
      recorded.missingRounds = miss; changed = true;
      if (lastDeletedAt(pid) > (Date.parse(recorded.at ?? "") || 0)) {
        delete state.tempQuotaPaused[pid];
        delete state.tempQuotaSkipped[pid];
        changed = true;
        log(`${pid}: provider 已被删除（删除记录晚于暂停），清掉临时额度暂停记录`);
        continue;
      }
      const aside = asideIds().has(pid);
      if (aside || known.has(pid) || miss < TEMP_QUOTA_MISSING_LIMIT) {
        if (!recorded.missingLogged) {
          recorded.missingLogged = true; changed = true;
          const why = aside ? "插件卸载把它收进了 pluginLeft" : known.has(pid) ? "它仍在组里被路由" : "可能正在重装/重写";
          log?.(`${pid}: providers.json 里暂时看不到它的记录（${why}），保留临时额度暂停记录，等它回来再确认`);
        }
        continue;
      }
      delete state.tempQuotaPaused[pid];
      delete state.tempQuotaSkipped[pid];
      changed = true;
      log(`${pid}: provider 已不存在（连续 ${miss} 轮找不到，也不在 pluginLeft/组里），清掉临时额度暂停记录`);
      continue;
    }
    // 记录回来了。「它曾离开过」的记号（missingRounds）要一直留到本轮确实把暂停按住
    // （noModels）或额度已恢复为止：只消记号、重按又没成，下一轮 wasMissing 就成了 false，
    // 会被误判成「人工把模型选回来」把记录清掉——事故重演。
    const wasMissing = Number(recorded.missingRounds) > 0;
    // 只看可见状态，不看 edited：别的操作可能顺手保存 provider 把 edited 改了；
    // 人工把模型选回来（noModels 不再是 true）或把 provider 关了，才放弃接管。
    if (cur.off === true) {
      delete state.tempQuotaPaused[pid]; changed = true;
      log(`${pid}: provider 已被关闭，放弃接管（不再还原模型选择）`);
      continue;
    }
    if (cur.noModels !== true) {
      // noModels 没了有两种可能：
      // ① 人工把模型选回来（记录一直在，从没消失过）→ 放弃接管。
      // ② provider 记录被插件重装/改名重建（我们看到它消失过）→ 这是暂停丢了，不是人工恢复。
      //    额度若已新鲜恢复就清账；否则重新按上，别让它带着全模型被调（308 次就是这么来的）。
      if (wasMissing && enabled && !skip.has(pid) && !checkinManaged.has(pid)) {
        if (Array.isArray(cur.match) && cur.match.length) {
          const why = "provider 带模型匹配规则（match），重新按 Select none 对它不生效";
          if (state.tempQuotaSkipped[pid] !== why) {
            state.tempQuotaSkipped[pid] = why; changed = true;
            log?.(`${pid}: ${why}，保留暂停记录`);
          }
          continue;
        }
        const parsed = await freshTempQuota(pid);
        const threshold = recorded.stopUsd ?? stopUsd;
        const recovered = parsed && Number.isFinite(parsed.available) && parsed.available >= threshold;
        if (!recovered) {
          // The early pass must not create a new pause before a valid census.
          // Keep a missing-provider record for the full pass when quota has not
          // recovered, but allow an already-restored provider's stale record to
          // be cleared before the census can block.
          if (resumeOnly) continue;
          if (cfg.dryRun) {
            result.paused.push(pid);
            log(`[dry-run] ${pid}: 记录被重装重建、模型又全暴露，临时额度仍不足，重新暂停路由`);
            continue;
          }
          if (!canAux()) { result.deferred++; continue; }
          try { await runMagpie(["provider", "models", pid, "none"], cliTimeouts.aux); }
          catch (err) { log?.(`重新暂停 ${pid} 失败：${err?.message ?? err}，保留记录下一轮再试`); continue; }
          const doc = await loadProviders();
          const after = doc ? providerOf(pid) : null;
          if (after?.noModels === true) {
            recorded.edited = after.edited ?? recorded.edited;
            recorded.at = new Date().toISOString(); // 重按后以这次为准（删除记录的比较基准）
            delete recorded.missingRounds; delete recorded.missingLogged;
            delete state.tempQuotaSkipped[pid];
            changed = true; await persist();
            result.paused.push(pid);
            log(`${pid}: 记录被重装重建后模型又全暴露（临时额度${parsed ? ` $${parsed.available}` : "读数未知"}仍不足），重新暂停路由（保持启用，模型仅看用量）`);
          } else {
            log?.(`重新暂停 ${pid} 未生效：noModels 没置上，保留记录下一轮再试`);
          }
          continue;
        }
      }
      // A manual restore or a verified recovery must not be paused again by
      // the new-pause pass later in this same tick.
      handledResumes.add(pid);
      delete state.tempQuotaPaused[pid]; changed = true;
      log(`${pid}: 模型已恢复（不再是仅看用量），清掉暂停记录`);
      continue;
    }
    // 仍在仅看用量：这一轮的暂停是实打实的，之前「暂时看不到」的记号可以清了。
    if (recorded.missingRounds || recorded.missingLogged) {
      delete recorded.missingRounds; delete recorded.missingLogged; changed = true;
    }
    let why = "";
    if (!enabled) why = "stopRouting 已关闭";
    else if (skip.has(pid)) why = "skipProviders 已包含";
    else {
      const parsed = await freshTempQuota(pid);
      if (!parsed) continue; // 还没读到新的临时额度读数，等下一轮
      if (recorded.costUnknown) {
        const current = (expiring ?? []).find((e) => e?.providerId === pid);
        if (current?.costKnown === false) continue; // 日志证据仍不可用，继续 fail-closed
        if (Number.isFinite(current?.stopUsd)) {
          recorded.stopUsd = current.stopUsd;
          delete recorded.costUnknown;
          changed = true;
        }
      }
      const threshold = recorded.stopUsd ?? stopUsd;
      if (!(Number.isFinite(parsed.available) && parsed.available >= threshold)) continue;
      why = `临时额度 $${parsed.available} 已恢复`;
    }
    handledResumes.add(pid);
    if (cfg.dryRun) { result.resumed.push(pid); log(`[dry-run] ${why}：还原 ${pid} 的模型选择`); continue; }
    // A verified recovery is higher priority than group tuning: do not let the
    // same reserved group headroom defer it again on every tick.
    if (!canAux(false)) { result.deferred++; continue; }
    const restored = restoreModelSelectionArgs(pid, recorded.saved ?? {});
    if (restored.error) {
      if (recorded.restoreError !== restored.error) {
        recorded.restoreError = restored.error; changed = true;
        log?.(`${pid}: ${restored.error}，保留暂停记录`);
        await persist();
      }
      continue;
    }
    try {
      await runMagpie(restored.args, cliTimeouts.aux);
    } catch (err) {
      log?.(`恢复 ${pid} 失败：${err?.message ?? err}`);
      continue;
    }
    const doc = await loadProviders();
    if (!doc) {
      log?.(`${pid}: 恢复命令已发，providers.json 暂时读不到，保留记录等下一轮确认`);
      continue;
    }
    const after = providerOf(pid);
    if (after?.noModels === true) {
      log?.(`${pid}: 恢复命令后仍是仅看用量，保留记录`);
      continue;
    }
    delete state.tempQuotaPaused[pid];
    delete state.tempQuotaSkipped[pid];
    changed = true;
    await persist();
    result.resumed.push(pid);
    log(`${why}：${pid} 恢复路由（还原模型选择）`);
  }
  await persist();
  return result;
}

function resolveExpiringProviders(expiring, index) {
  for (const e of expiring ?? []) {
    if (!e || typeof e.providerId !== "string" || !e.providerId || !index) continue;
    const pid = resolvePid(e.providerId, index);
    if (pid) e.providerId = pid;
  }
  return expiring;
}

export { collectLogWindow };

async function applyContextRound(state, signals, index, cfg, now, log, dryRun, budget = null) {
  if (cfg.contexts.enabled === false || cfg.contexts.learn === false) return false;
  const learned = learnContexts(signals, index, state);
  const forgetMs = (cfg.contexts.forgetDays ?? 60) * 86_400_000;
  for (const models of Object.values(state.contexts ?? {})) {
    for (const [model, info] of Object.entries(models)) {
      if (now - (info?.updatedAt ?? 0) > forgetMs) delete models[model];
    }
  }
  if (learned) log(`context: updated ${learned} provider/model windows`);
  if (!dryRun) {
    const written = await writeContextsBack(state, cfg, log, budget);
    if (written.length) log(`context: wrote ${written.join(", ")}`);
  }
  return true;
}

function memberAvailability(g, member, servedModels, now = Date.now()) {
  const parsed = memberModelOf(member);
  const info = parsed ? servedModels?.get(parsed.pid) : null;
  let reason = 'ok';
  if (g.unavailable?.has(member)) reason = 'not-served';
  if (info) {
    if (info.off) reason = 'provider-off';
    else if (info.endpointUnavailable) reason = 'endpoint-unavailable';
    else if (info.ready === false) reason = 'not-ready';
    else if (!info.listError && info.models?.size && info.fetched
      && now - info.fetched <= 24 * 3600_000) {
      const known = (id) => {
        const lower = String(id).toLowerCase();
        return info.models.has(id) || info.modelsLower?.has(lower)
          || info.extra?.has(id) || info.extraLower?.has(lower);
      };
      if (!known(parsed.full) && !known(parsed.model)) reason = 'model-not-exposed';
    }
  }
  return { available: reason === 'ok', reason };
}

function previousMemberAvailability(state, cliId, member) {
  const dec = state?.decisions?.[cliId];
  if (!Array.isArray(dec?.members)) return { snapshot: false, value: undefined };
  const row = dec.members.find(m => m?.member === member);
  return { snapshot: true, value: typeof row?.available === 'boolean' ? row.available : undefined };
}

// Availability comes from the current live census/catalog, never an off edit
// timestamp. A transition to available starts a recovery epoch; only successes
// observed after it can prove the member is healthy again.
function updateAvailability(state, groups, servedModels, now) {
  if (!state.availability || typeof state.availability !== 'object') state.availability = {};
  const nowIso = new Date(now).toISOString();
  const changedGroups = new Set();
  const pendingGroups = new Set();
  for (const g of groups) {
    const prevGroup = state.availability[g.cliId] && typeof state.availability[g.cliId] === 'object'
      ? state.availability[g.cliId] : {};
    const nextGroup = {};
    for (const member of g.members ?? []) {
      const live = memberAvailability(g, member, servedModels, now);
      const prev = prevGroup[member];
      const old = previousMemberAvailability(state, g.cliId, member);
      let rec;
      if (prev && typeof prev === 'object' && typeof prev.available === 'boolean') {
        rec = { ...prev };
        if (prev.available !== live.available) {
          rec.available = live.available;
          rec.since = nowIso;
          rec.changedAt = nowIso;
          rec.reason = live.reason;
          rec.recovery = live.available;
          rec.kind = live.available ? 'recovered' : null;
          changedGroups.add(g.cliId);
        } else {
          rec.reason = live.reason;
          if (live.available && rec.recovery && !rec.kind) rec.kind = 'recovered';
        }
        rec.observedAt = nowIso;
      } else {
        let recovery = false, kind = null, changed = false;
        if (typeof old.value === 'boolean') {
          if (old.value !== live.available) changed = true;
          if (old.value === false && live.available) { recovery = true; kind = 'recovered'; }
        } else if (old.snapshot) {
          if (live.available) { recovery = true; kind = 'new'; changed = true; }
        } else {
          const knownApplied = Boolean(state.applied?.[g.cliId]?.weights
            && Object.hasOwn(state.applied[g.cliId].weights, member));
          if (!knownApplied && live.available && state.decisions) { recovery = true; kind = 'new'; changed = true; }
        }
        rec = {
          available: live.available,
          since: nowIso,
          observedAt: nowIso,
          reason: live.reason,
          recovery: live.available && recovery,
          kind: live.available && recovery ? kind : null,
        };
        if (changed) {
          rec.changedAt = nowIso;
          changedGroups.add(g.cliId);
        }
      }
      nextGroup[member] = rec;
    }
    state.availability[g.cliId] = nextGroup;
    const decAt = Date.parse(state.decisions?.[g.cliId]?.at ?? '');
    for (const rec of Object.values(nextGroup)) {
      if (rec.changedAt && (!Number.isFinite(decAt) || Date.parse(rec.changedAt) > decAt)) {
        pendingGroups.add(g.cliId);
        break;
      }
    }
  }
  return { changedGroups, pendingGroups };
}

function markMemberAdded(state, cliId, member, now) {
  if (!state.availability || typeof state.availability !== 'object') state.availability = {};
  if (!state.availability[cliId] || typeof state.availability[cliId] !== 'object') state.availability[cliId] = {};
  const nowIso = new Date(now).toISOString();
  state.availability[cliId][member] = {
    available: true, since: nowIso, observedAt: nowIso, reason: 'added',
    recovery: true, kind: 'new', changedAt: nowIso,
  };
}

async function runOnce(paths, state, options = {}) {
  const startedAt = performance.now();
  const raw = Object.hasOwn(options, "raw") ? options.raw : await readJson(paths.config, null);
  if (!raw || typeof raw !== "object") return "invalid-config";
  const cfg = withDefaults(raw);
  if (cfg.enabled !== true) return "disabled";
  configureCli(cfg);
  const budget = options.budget ?? createRunBudget(cfg, startedAt);
  const dryRun = cfg.dryRun === true;
  const workingState = dryRun ? structuredClone(state ?? {}) : state;

  // Resume owned quota pauses before the group census can block or fail. The
  // resume-only pass requires no group membership or knownProviders: it only
  // touches a visible provider still paused as noModels with fresh recovered
  // quota. New pauses still wait for the full census and evidence pass.
  const handledResumes = new Set();
  const priorityQuota = Object.keys(workingState.tempQuotaPaused ?? {}).length
    ? await reconcileTempQuotaPause(paths, cfg, workingState, [], log, [], budget,
      { resumeOnly: true, handledResumes })
    : { deferred: 0 };
  // New pauses and tuning still require a valid census; resume-only work above
  // never pauses a provider on its own.
  const providersDocAtStart = await readJson(paths.providers, null);
  const servedModelsAtStart = await loadServedModels(paths, { now: Date.now() });
  let groupReader = null;
  let groups = null;
  if (Array.isArray(providersDocAtStart?.groups)) {
    const candidate = createFileGroupReader(paths, providersDocAtStart, servedModelsAtStart, workingState);
    const listed = candidate.groups();
    if (listed.length) { groupReader = candidate; groups = listed; }
  }
  if (!groups) {
    groups = parseGroupsCli(await runMagpie(["groups"], cliTimeouts.groups));
    groupReader = { read: id => cliGroupReader.read(id) };
  }
  const groupProviders = groups.flatMap((g) => g.members.map((m) => m.split("/")[0]));

  let now = Date.now();
  let usageRows = [], routeRows = [];
  let logFailure = null;
  try {
    ({ now, usageRows, routeRows } = await collectLogWindow(paths, cfg.windowHours));
  } catch (err) {
    logFailure = err;
    log(`日志窗口不可用，本轮跳过打分证据: ${err?.message ?? err}`);
  }
  const providersDoc = providersDocAtStart;
  const deletedProviderAt = new Map();
  for (const entry of Array.isArray(providersDoc?.deleted) ? providersDoc.deleted : []) {
    const id = entry?.id;
    const at = Date.parse(entry?.at ?? "");
    if (!id || !Number.isFinite(at) || at > now) continue;
    if (at > (Date.parse(deletedProviderAt.get(id) ?? "") || 0)) deletedProviderAt.set(id, new Date(at).toISOString());
  }
  const catalogProviderIds = new Set((Array.isArray(providersDoc?.providers) ? providersDoc.providers : [])
    .map((provider) => provider?.id).filter(Boolean));
  const index = buildProviderIndex(providersDoc, usageRows, groupProviders);
  const weightedRefs = new Set(groups.map((g) => g.cliId));
  const signals = attachRouteSignals(usageRows, routeRows, index, weightedRefs);
  if (!groups.length) {
    log("没解析到任何组");
    const schedulerActive = cfg.scheduler.budgetMs > 0 || cfg.scheduler.maxGroupsPerTick > 0;
    const contextApplied = !logFailure && options.contexts
      ? await applyContextRound(workingState, signals, index, cfg, now, log, dryRun, budget) : false;
    if (!dryRun && (contextApplied || schedulerActive)) {
      if (schedulerActive) {
        workingState.lastRunAt = new Date(now).toISOString();
        workingState.lastReport = { groups: 0, tuned: 0, unchanged: 0, overridden: 0, pruned: 0, added: 0, skipped: 0, deferred: 0, skipReasons: {}, failures: [] };
      }
      await writeJsonAtomic(paths.state, workingState);
    }
    return "no-groups";
  }
  const byGroup = new Map();
  for (const row of signals) {
    if (!row.initialChoice) continue;
    if (!byGroup.has(row.groupId)) byGroup.set(row.groupId, []);
    byGroup.get(row.groupId).push(row);
  }
  const usage = usageStats(signals, index, cfg.halfLifeHours, now, { slowCancelMs: cfg.health?.slowCancelMs });
  const balances = await loadBalances(paths, cfg, index);
  const credits = await loadCredits(paths, cfg, index, usageRows);
  const expiring = await loadExpiring(paths, cfg);
  // quotas.json 里的 provider 可能是改名前的旧 id（原 provider 改名后 usage/quotas
  // 仍留旧名），按 index（host 别名 / 唯一前缀）对到现在的 provider id，否则余额、
  // 权重打分和临时额度暂停都认不出来。
  resolveExpiringProviders(expiring, index);
  const rates = await loadRates(paths, workingState, cfg, groupProviders, budget);
  // 每个到期条目的停调阈值 = max(小下限, 该 provider 的单次调用成本)：临时额度低于
  // 「一次调用」就停，不留到 0 去扣永久额度。日志窗口不可用时单次成本未知：
  // 本轮明确标记成本未知并跳过打分/权重/置顶，但不据此新暂停任何临时额度站；
  // 已有的 costUnknown 暂停记录由 reconcileTempQuotaPause 保留，直到有效日志
  // 回来重新算出真实成本阈值再判断恢复；有效的空日志/首轮无历史仍走已知成本 0
  // → STOP_FLOOR，不因缺历史而盲停。
  const stopUsdCfg = Number(cfg.expiring?.stopUsd ?? 0.3);
  for (const e of expiring) {
    e.costKnown = !logFailure;
    if (logFailure) {
      e.stopUsd = stopUsdCfg > 0 ? Math.max(STOP_FLOOR, stopUsdCfg) : 0;
    } else {
      e.stopUsd = stopUsdCfg > 0 ? Math.max(STOP_FLOOR, estimateCallCost(usageRows, e.providerId, rates.get(e.providerId) ?? 1)) : 0;
      // 「不够一次调用」按每个站自己的单次成本判，而不是全局 stopUsd（默认 0.3）。
      if (Number.isFinite(e.available)) e.depleted = stopUsdCfg > 0 && e.available < e.stopUsd;
    }
  }
  const quotaResult = await reconcileTempQuotaPause(paths, cfg, workingState, expiring, log, groupProviders, budget,
    { handledResumes });
  const quotaDeferred = priorityQuota.deferred + quotaResult.deferred;
  if (quotaDeferred) log(`temp quota: budget deferred ${quotaDeferred} transitions`);
  const quotaBudgetBlocked = quotaDeferred > 0;

  workingState.applied ??= {};
  workingState.overrides ??= {};
  const only = new Set(cfg.onlyGroups ?? []);
  const skip = new Set(cfg.skipProviders ?? []);

  const skipReasons = { empty: 0, manual: 0, outsideScope: 0, excludedProvider: 0, single: 0, incomplete: 0 };
  const report = { groups: groups.length, tuned: 0, unchanged: 0, overridden: 0, pruned: 0, added: 0, skipped: 0, deferred: 0, skipReasons, failures: [] };
  const recordSkip = reason => { skipReasons[reason]++; report.skipped++; };
  const intents = [];
  const listMaxAgeMs = Math.max(1, Number(cfg.staleProviderListMaxHours) || 24) * 3600_000;
  const retryMinutes = Number(cfg.addRetryCooldownMinutes);
  const addRetryMs = (Number.isFinite(retryMinutes) && retryMinutes >= 0 ? retryMinutes : 30) * 60_000;
  const needServed = cfg.pruneStale !== false || cfg.addMissing !== false;
  const servedModels = servedModelsAtStart;
  if (needServed && !servedModels?.size) log("上游模型目录读不到，本轮不摘除已下线成员、不补新暴露成员");
  const availabilityResult = updateAvailability(workingState, groups, servedModels, now);
  if (cfg.pruneStale === false) workingState.staleWatch = {};
  if (cfg.addMissing === false) workingState.addWatch = {};
  const seenGroups = new Set();
  const duplicateGroups = new Set();
  for (const { cliId } of groups) {
    if (seenGroups.has(cliId)) duplicateGroups.add(cliId);
    seenGroups.add(cliId);
  }
  const candidates = [];
  for (const g of groups) {
    if (duplicateGroups.has(g.cliId)) { recordSkip("incomplete"); continue; }
    if (!g.members.length) { recordSkip("empty"); continue; }
    if (g.routing === "manual") { recordSkip("manual"); continue; }
    if (only.size && !only.has(g.cliId)) { recordSkip("outsideScope"); continue; }
    if (g.members.every((m) => skip.has(m.split("/")[0]))) { recordSkip("excludedProvider"); continue; }
    candidates.push(g);
  }
  const maxPerTick = Math.max(0, finite(cfg.scheduler?.maxGroupsPerTick, 0));
  const schedulerActive = maxPerTick > 0 || budget.enabled;
  const activity = groupTraceActivity(routeRows, now, cfg);
  const expiringProviders = new Set(cfg.scheduler?.prioritizeExpiring === false ? [] : expiring
    .filter((e) => e.costKnown !== false && e.usd >= cfg.expiring.minUsd && !e.depleted
      && e.expiresAt > now && e.expiresAt - now <= cfg.expiring.hardHours * 3600000)
    .map((e) => e.providerId));
  let liveGroups = 0;
  let budgetCap = 0;
  if (budget.enabled) {
    const perRead = budget.estimateMs() * 1.1 + cfg.scheduler.budgetMarginMs;
    budgetCap = perRead > 0 ? Math.floor(Math.max(0, budget.remainingMs()) / perRead) : 0;
  }
  const selectionCap = maxPerTick > 0
    ? (budget.enabled ? Math.min(maxPerTick, budgetCap) : maxPerTick)
    : budgetCap;
  const ordered = schedulerActive
    ? orderGroupCandidates(candidates, { activity, expiringProviders, state: workingState, now,
      availabilityChanged: availabilityResult.changedGroups,
      availabilityPending: availabilityResult.pendingGroups,
      cfg: { ...cfg, scheduler: { ...cfg.scheduler, maxGroupsPerTick: selectionCap } } })
    : candidates;
  const markChecked = (id) => {
    workingState.groupSchedule ??= { checkedAt: {} };
    workingState.groupSchedule.checkedAt ??= {};
    workingState.groupSchedule.checkedAt[id] = new Date(now).toISOString();
  };
  for (const g of ordered) {
    const isPatternGroup = (g.patterns?.length ?? 0) > 0;
    let liveStarted = false;
    const canLive = () => {
      if (quotaBudgetBlocked) return false;
      if (!liveStarted && maxPerTick > 0 && liveGroups >= maxPerTick) return false;
      if (!budget.canSpend(1)) return false;
      if (!liveStarted) { liveStarted = true; liveGroups++; }
      return true;
    };

    // 上游已下线的成员：连续两轮确认后从自动组摘掉（手动组不动；pattern 组的成员
    // 由 magpie 每次读组时按当前服务目录实时算出，只摘「显式命名且不被 pattern 覆盖」的）。
    if (cfg.pruneStale !== false && servedModels?.size && g.cliId.startsWith("auto/")) {
      workingState.staleWatch ??= {};
      const found = staleMembers(g, servedModels, now, listMaxAgeMs)
        .filter((s) => !isPatternGroup || !g.patterns.some((p) => patternMatches(p, s.member)));
      const { prune, watch } = stalePruneDecision(workingState.staleWatch[g.cliId], found, now);
      if (watch.members.length) workingState.staleWatch[g.cliId] = watch;
      else delete workingState.staleWatch[g.cliId];
      if (prune.length) {
        const remainingAll = g.members.filter((m) => !prune.includes(m));
        if (remainingAll.length < 1) {
          // magpie 不允许把组摘空（"a group needs a model in it"），留给用户自己 group rm。
          log(`${g.cliId}: 成员全部已下线（${prune.join(",")}），保留组不动`);
        } else {
          if (!cfg.dryRun) {
            if (!canLive()) { report.deferred++; continue; }
            const changed = await changeMembers(g, prune, false, report, budget, groupReader);
            if (changed === "deferred") { report.deferred++; continue; }
            if (changed !== "done") {
              if (changed === "failed-checked") markChecked(g.cliId);
              continue;
            }
          }
          if (cfg.dryRun) g.members = remainingAll;
          const appliedWeights = workingState.applied?.[g.cliId]?.weights;
          if (appliedWeights) for (const m of prune) delete appliedWeights[m];
          for (const m of prune) delete workingState.availability?.[g.cliId]?.[m];
          delete workingState.staleWatch[g.cliId];
          report.pruned++;
        }
      }
    }

    // Require two compatible catalog observations before adding members.
    if (cfg.addMissing !== false && servedModels?.size && g.cliId.startsWith("auto/") && !isPatternGroup) {
      workingState.addWatch ??= {};
      const missing = missingServedMembers(g, servedModels, now, listMaxAgeMs).filter(s => !skip.has(s.pid));
      const { ready, watch } = watchDecision(workingState.addWatch[g.cliId], missing, now, 30 * 60_000, addRetryMs);
      if (!missing.length) delete workingState.addWatch[g.cliId];
      else if (watch.members.length) workingState.addWatch[g.cliId] = watch;
      else if (!watch.failedAt) delete workingState.addWatch[g.cliId];
      if (ready.length) {
        if (!cfg.dryRun) {
          if (!canLive()) { report.deferred++; continue; }
          const changed = await changeMembers(g, ready, true, report, budget, groupReader);
          if (changed === "deferred") { report.deferred++; continue; }
          if (changed !== "done") {
            workingState.addWatch[g.cliId] = { ...watch, at: now, failedAt: now };
            if (changed === "failed-checked") markChecked(g.cliId);
            continue;
          }
        }
        if (cfg.dryRun) g.members = [...g.members, ...ready];
        for (const item of ready) markMemberAdded(workingState, g.cliId, item.member, now);
        delete workingState.addWatch[g.cliId];
        report.added++;
      }
    }

    if (g.members.length < 2) {
      delete workingState.shrinkWatch?.[g.cliId];
      if (schedulerActive) markChecked(g.cliId);
      recordSkip("single");
      continue;
    }

    // 成员目录守卫放在 prune/add 之后：成员暂时缺失（插件 provider 重启）时挡的是
    // 权重/顺序写入，不能把摘除/补入也挡掉——否则只剩 1 个成员的组每轮交替 skip，
    // addMissing 永远跑不到。pruneStale 自己会跳过不可用/清单缺失的 provider，安全。
    workingState.shrinkWatch ??= {};
    const applied = workingState.applied?.[g.cliId];
    const guard = shrinkGuard(applied?.weights, g.members, workingState.shrinkWatch[g.cliId],
      deletedProviderAt, catalogProviderIds, applied?.at);
    if (guard.watch) workingState.shrinkWatch[g.cliId] = guard.watch;
    else delete workingState.shrinkWatch[g.cliId];
    if (!guard.skip && guard.missing.length) {
      for (const member of guard.missing) delete workingState.applied?.[g.cliId]?.weights?.[member];
    }
    if (guard.skip) {
      log(`${g.cliId}: 成员目录不完整（缺 ${guard.missing.join(",")}），本轮先不写`);
      if (schedulerActive) markChecked(g.cliId);
      recordSkip("incomplete");
      continue;
    }

    const scoreGroupFor = (shares) => {
      const availabilityMap = new Map();
      const recoverySince = new Map();
      for (const member of g.members) {
        const rec = workingState.availability?.[g.cliId]?.[member];
        if (!rec) continue;
        availabilityMap.set(member, { available: rec.available !== false, reason: rec.reason ?? 'ok' });
        if (rec.available !== false && rec.recovery && rec.since) {
          const since = Date.parse(rec.since);
          if (Number.isFinite(since)) recoverySince.set(member, { since, kind: rec.kind === 'new' ? 'new' : 'recovered' });
        }
      }
      const rows = scoreGroup(g, { usage, balances, credits, rates, expiring, cfg, shares, now, availability: availabilityMap, recoverySince });
      return { rows, shares };
    };

    // Hard order is an explicit legacy option. It may move only a currently
    // healthy, available, non-depleted member; a quota deadline never bypasses
    // health, warmup, one-call cost or availability checks.
    const hardCandidates = cfg.expiring.hardPriority && !isPatternGroup && !logFailure
      ? [...new Set(expiring
        .filter((e) => e.costKnown !== false && e.usd >= cfg.expiring.minUsd && !e.depleted && e.expiresAt > now && e.expiresAt - now <= cfg.expiring.hardHours * 3600000)
        .map((e) => e.providerId)
        .filter((pid) => g.members.some((m) => m.split("/")[0] === pid && !g.unavailable?.has(m)) && !skip.has(pid)))]
      : [];
    const scoredForPriority = hardCandidates.length
      ? scoreGroupFor(actualShares(byGroup.get(g.cliId) ?? [], g, index, cfg.feedback?.samples ?? 150))
      : null;
    const hard = hardCandidates.filter(pid => scoredForPriority?.rows.some(r =>
      r.pid === pid && r.available && r.state === 'healthy' && !r.quotaCapped));

    const stays = cfg.staysGroups?.[g.cliId] ?? cfg.stays;
    if (hard.length) {
      if (!canLive()) { report.deferred++; continue; }
      const result = await prioritizeGroup(g, hard, cfg, workingState, report, now, budget, groupReader);
      if (result === "deferred") { report.deferred++; continue; }
      if (schedulerActive && result !== "failed") markChecked(g.cliId);
      continue;
    }
    if (logFailure) {
      if (schedulerActive) markChecked(g.cliId);
      recordSkip("incomplete");
      continue;
    }
    if (!canLive()) { report.deferred++; continue; }
    const scored = scoredForPriority ?? scoreGroupFor(actualShares(byGroup.get(g.cliId) ?? [], g, index, cfg.feedback?.samples ?? 150));
    const { rows, shares } = scored;
    const pulled = rows.filter((r) => r.feedback && (r.feedback > 1.15 || r.feedback < 0.85))
      .map((r) => `${r.member.split("/")[0]}:${r.feedback.toFixed(2)}`);
    if (pulled.length) log(`${g.cliId}: 闭环校正 ${pulled.join(" ")}（样本 ${shares.total}）`);
    const resting = rows.filter((r) => r.resting).map((r) => `${r.member}(${r.independentOkCount}/${r.independentCalls} independent,weight=${r.weight})`);
    if (resting.length) log(`${g.cliId}: 恢复/未测试成员 ${resting.join(",")}`);
    workingState.decisions ??= {};
    workingState.decisions[g.cliId] = {
      at: new Date(now).toISOString(), initialChoices: shares.total,
      members: rows.map(r => ({
        member: r.member, available: r.available, degraded: r.degraded,
        state: r.state, reason: r.reason, evidence: r.evidence,
        probing: r.state === 'probing', recovering: r.state === 'recovering', slowTtft: Boolean(r.slowTtft),
        calls: r.calls, successes: r.okCount, successRate: r.succ,
        independentCalls: r.independentCalls, independentSuccesses: r.independentOkCount,
        independentFailures: r.independentFailures, independentSuccessStreak: r.independentSuccessStreak,
        recoveryCalls: r.recoveryCalls, recoverySuccesses: r.recoveryIndependentSuccesses,
        successStreak: r.successStreak, lastFailureAt: r.lastFailureAt,
        balanceUsd: r.balance, balanceFactor: r.balFactor, lowBalance: r.lowBalance,
        creditRemaining: r.creditRemaining, creditBurnPerDay: r.creditBurnPerDay, creditRunwayDays: r.creditRunwayDays,
        quality: r.qualityScore, score: r.score, weight: r.weight,
        explorationCapped: Boolean(r.explorationCapped), explorationLimited: Boolean(r.explorationLimited),
        expiringPriority: Boolean(r.expiringPriority), expiringCapped: Boolean(r.expiringCapped), expiringLimited: Boolean(r.expiringLimited),
        initialChoices: shares.counts.get(r.member) ?? 0,
      })),
    };
    const weights = {};
    for (const r of rows) if (!skip.has(r.pid)) weights[r.member] = r.weight;
    if (!Object.keys(weights).length) {
      if (schedulerActive) markChecked(g.cliId);
      recordSkip("excludedProvider");
      continue;
    }
    intents.push([g, groupIntent(g, weights, stays)]);
  }
  for (const [group, intent] of intents) {
    const result = await applyGroupIntent(group, intent, cfg, workingState, report, now, budget, groupReader);
    if (result === "deferred") report.deferred++;
    else if (schedulerActive && result !== "failed") markChecked(group.cliId);
  }
  if (schedulerActive && workingState.groupSchedule?.checkedAt) {
    const known = new Set(groups.map(g => g.cliId));
    for (const id of Object.keys(workingState.groupSchedule.checkedAt)) {
      if (!known.has(id)) delete workingState.groupSchedule.checkedAt[id];
    }
  }
  const effectiveCap = selectionCap > 0 ? selectionCap : (maxPerTick > 0 ? maxPerTick : Infinity);
  if (schedulerActive && effectiveCap === 1 && liveGroups > 0 && ordered.length > 1) {
    workingState.groupSchedule ??= { checkedAt: {} };
    workingState.groupSchedule.coldTurn = !workingState.groupSchedule.coldTurn;
  }

  if (options.contexts && !logFailure) await applyContextRound(workingState, signals, index, cfg, now, log, dryRun, budget);
  workingState.lastRunAt = new Date(now).toISOString();
  workingState.lastReport = report;
  if (!dryRun) await writeJsonAtomic(paths.state, workingState);
  log(`本轮：调整 ${report.tuned}，未变 ${report.unchanged}，临期保障 ${report.overridden}，摘除下线 ${report.pruned}，补入新增 ${report.added}，跳过 ${report.skipped}，延后 ${report.deferred}`);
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
      let lock = null;
      try { lock = JSON.parse(await readFile(owner, "utf8")); } catch { /* missing or torn owner */ }
      if (lock && Number.isFinite(Number(lock.pid))) {
        try { process.kill(lock.pid, 0); return null; }
        catch (err) { if (err.code !== "ESRCH") return null; }
      } else {
        // A crash between mkdir and write(owner) leaves an empty lock dir behind.
        // Give a fresh one a minute (another process may be writing it now);
        // reclaim an old one instead of waiting for it forever.
        try {
          const st = await stat(dir);
          if (Date.now() - st.mtimeMs < 60_000) return null;
        } catch (err) { if (err.code === "ENOENT") continue; return null; }
      }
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
      // rmdir needs the dir empty: remove owner.json first (leaving it made every
      // tick leak a scheduler.lock.d.released-* directory).
      await unlink(join(released, "owner.json")).catch(() => {});
      await rmdir(released).catch(() => {});
    }
  } catch { /* reclaimed or already released */ }
  await lease.close().catch(() => {});
}


// ---------------------------------------------------------------------------
// 导出：tuner.hooks.js（gateway hooks 入口）复用这里的核心。
// 后台 tick、onUsage/onProvider 钩子、组/别名 reconcile 都在 hooks 侧；本文件
// 不再带 provider 入口（package.json 只留 magpie.hooks）→ 不进供应商列表。
// ---------------------------------------------------------------------------
export {
  runOnce, acquireLease, releaseLease, pathsOf, withDefaults, readJson, writeJsonAtomic, createRunBudget,
  runMagpie, loadExpiring, readUsageRows, buildProviderIndex, resolvePid,
  parseGroupsCli, parseGroupLive, applyGroup, applyGroupIntent, usageStats,
  learnContexts, learnContextRow, parseContextRefusal, isContextRefusal,
  estimateInputTokens, enforceContextBody, writeContextsBack,
  parseTempQuotaDisplay, reconcileManaged, groupNeedsChange, estimateCallCost,
  reconcileTempQuotaPause, restoreModelSelectionArgs, tempQuotaReadings,
};
export { resolveExpiringProviders };
export { scoreGroup, actualShares, attachRouteSignals };
export const __test = { createFileGroupReader, webApplyGroup, webChangeMembers, hostWebBase, parseGroupsCli, parseGroupLive, parseUsdBalance, parseCreditBalance, loadBalances, loadCredits, isFreshQuota, splitMember, splitTopLevel, scoreGroup, actualShares, attachRouteSignals, usageStats, sameWeights, withDefaults, clamp, buildProviderIndex, resolvePid, readUsageRows, shrinkGuard, modelIdsOf, loadServedModels, memberModelOf, staleMembers, stalePruneDecision, watchDecision, sameModelId, snapshotDate, missingServedMembers, patternMatches, cleanPattern, groupTraceActivity, orderGroupCandidates };
