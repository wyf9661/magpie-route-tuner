// route-tuner：gateway hooks 入口。三件事：
//   1. 后台 tick（模块级）：权重调优（core runOnce）+ 上下文极限回填学习 + 回写 contexts
//   2. onUsage：请求落账时实时学每站每模型的上下文上限（400/413/422 的拒绝报文）
//   3. onProvider：请求去往某 provider 前，估输入，max_tokens + 输入超过学到的上限
//      就压到装得下——400 在发送前防住，不等 magpie 的 reactive 重试
//
// 包里没有 provider 入口（package.json 只留 magpie.hooks）→ GatewayOnly →
// 不出现在供应商列表。hooks 模块随 Bun 宿主启动即加载，模块级 setInterval 常驻。
//
// 权重计算、打分、临期、余额、上下文学习/执行的核心都在 tuner-core.mjs；这里只做
// 接线：tick、钩子、内存缓存。onProvider 每请求每 provider 触发，不能每次打盘，
// 所以 cfg/state/index 走内存缓存，tick 与 onUsage 学习时刷新。

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  pathsOf, withDefaults, readJson, writeJsonAtomic,
  runOnce, acquireLease, releaseLease, readUsageRows, buildProviderIndex,
  learnContexts, learnContextRow, enforceContextBody, writeContextsBack,
} from "./tuner-core.mjs";

const log = (...a) => console.log("[route-tuner]", ...a);

function configDirectory() {
  return process.env.MAGPIE_CONFIG_DIR || join(process.env.HOME ?? "/root", ".config", "magpie");
}
const paths = pathsOf(configDirectory());

// 内存缓存：onProvider 热路径用。tick 与 onUsage 学习时刷新。
let cfgCache = null;
let stateCache = null;
let indexCache = { ids: new Set(), alias: new Map() };

async function refreshCache() {
  cfgCache = withDefaults(await readJson(paths.config, null));
  stateCache = (await readJson(paths.state, null)) ?? {};
  indexCache = buildProviderIndex(await readJson(paths.providers, null), [], []);
}

// ---------------------------------------------------------------------------
// 上下文一轮：回填学习（usage.jsonl 窗口内）+ 遗忘过期 + 回写 magpie contexts
// ---------------------------------------------------------------------------
async function contextRound(dryRun) {
  const cfg = cfgCache;
  if (!cfg || cfg.contexts?.enabled === false || cfg.contexts?.learn === false) return;
  let text = "";
  try { text = await readFile(paths.usage, "utf8"); } catch { return; }
  const rows = readUsageRows(text, cfg.windowHours);
  const index = buildProviderIndex(await readJson(paths.providers, null), rows, []);
  const learned = learnContexts(rows, index, stateCache);
  const forgetMs = (cfg.contexts.forgetDays ?? 60) * 86_400_000;
  const now = Date.now();
  for (const models of Object.values(stateCache.contexts ?? {})) {
    for (const [model, info] of Object.entries(models)) {
      if (now - (info?.updatedAt ?? 0) > forgetMs) delete models[model];
    }
  }
  if (learned) log(`context: 学到/更新 ${learned} 个站点模型上限`);
  if (!dryRun) {
    const written = await writeContextsBack(stateCache, cfg, log);
    if (written.length) log(`context: 回写 ${written.join(", ")}`);
    await writeJsonAtomic(paths.state, stateCache);
  }
}

// ---------------------------------------------------------------------------
// 后台 tick（模块级常驻）
// ---------------------------------------------------------------------------
let timer = null;
let running = false;

async function tick() {
  if (running) return;
  running = true;
  let lease;
  try {
    await refreshCache();
    if (cfgCache?.enabled !== true) return;
    if (cfgCache.dryRun === true) {
      const state = (await readJson(paths.state, null)) ?? {};
      await runOnce(paths, state);
      await contextRound(true);
      return;
    }
    lease = await acquireLease(paths);
    if (!lease) return;
    const state = (await readJson(paths.state, null)) ?? {};
    await runOnce(paths, state);
    await contextRound(false);
  } catch (e) {
    log("tick 失败:", e?.message ?? e);
  } finally {
    if (lease) await releaseLease(lease);
    running = false;
  }
}

function startTimer() {
  if (timer) return;
  const every = Math.min(120, Math.max(1, Number(cfgCache?.intervalMinutes) || 5)) * 60_000;
  timer = setInterval(tick, every);
  timer.unref?.();
  setTimeout(tick, 45_000).unref?.();
  log(`已加载（hooks），配置目录 ${paths.base}，每 ${every / 60000} 分钟算一次`);
}
refreshCache().then(startTimer).catch(() => startTimer());

// ---------------------------------------------------------------------------
// onRequest：gateway hooks 的入口钩子（加载器强制要求导出）。供应商直连请求
// （body.model = "provider/model"）在路由前就能压顶；组请求（auto/X）的目标
// provider 要到 onProvider 才知道，这里跳过。
// ---------------------------------------------------------------------------
export function onRequest(body, ctx) {
  try {
    const cfg = cfgCache;
    if (cfg?.contexts?.enabled === false || cfg?.contexts?.enforce === false) return;
    const model = body?.model;
    if (typeof model !== "string") return;
    const slash = model.indexOf("/");
    if (slash <= 0 || slash === model.length - 1) return;
    const pid = model.slice(0, slash);
    const sub = model.slice(slash + 1);
    if (!stateCache?.contexts?.[pid]) return;
    const out = enforceContextBody(body, pid, sub, stateCache, cfg);
    if (out !== body) {
      log(`context: ${pid}/${sub} max_tokens 压到 ${out.max_tokens ?? out.max_completion_tokens}（onRequest）`);
      return out;
    }
  } catch { /* 尽力而为 */ }
}

// ---------------------------------------------------------------------------
// onUsage：请求落账时实时学上下文上限
// ---------------------------------------------------------------------------
export async function onUsage(row) {
  try {
    const cfg = cfgCache;
    if (cfg?.contexts?.enabled === false || cfg?.contexts?.learn === false) return;
    const status = Number(row?.status);
    if (status !== 400 && status !== 413 && status !== 422) return;
    if (!stateCache) await refreshCache();
    if (learnContextRow(row, indexCache, stateCache)) {
      const model = row?.served ?? row?.model;
      log(`context: 学到 ${row?.provider}/${model} 上限`);
      await writeJsonAtomic(paths.state, stateCache);
    }
  } catch { /* 学习尽力而为，tick 回填兜底 */ }
}

// ---------------------------------------------------------------------------
// onProvider：请求去往某 provider 前压 max_tokens（发送前防住 400）
// ---------------------------------------------------------------------------
export function onProvider(body, ctx) {
  try {
    const cfg = cfgCache;
    if (cfg?.contexts?.enabled === false || cfg?.contexts?.enforce === false) return;
    const pid = ctx?.provider;
    if (!pid || !stateCache?.contexts?.[pid]) return;
    const model = body?.model;
    if (!model) return;
    const out = enforceContextBody(body, pid, String(model), stateCache, cfg);
    if (out !== body) {
      const capped = out.max_tokens ?? out.max_completion_tokens;
      log(`context: ${pid}/${model} max_tokens 压到 ${capped}`);
      return out;
    }
  } catch { /* 尽力而为 */ }
}