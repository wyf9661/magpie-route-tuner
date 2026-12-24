// route-tuner：Bun 侧（magpie.hooks）。三件事：
//   1. 后台 tick（模块级）：权重调优（core runOnce）+ 上下文极限回填学习 + 回写
//      magpie contexts + 把学到的极限写成 tuner-limits.mjs 喂给 middleware
//   2. onRequest：供应商直连请求（body.model = "provider/model"）路由前压顶
//   3. 文件 I/O、magpie CLI、定时器——都只有 Bun 宿主有
//
// 每请求的 onProvider 压顶 + onUsage 实时学习在 tuner.gateway.js（moejs
// middleware）那边：gateway hooks 路径（host.js）只调 onRequest/onResponse，
// onProvider/onUsage 是 middleware（Tried）专属。两个文件共用 tuner-limits.mjs
// 这份极限数据（Bun 写、moejs import）。
//
// 包里没有 provider 入口（package.json 只有 magpie.hooks/magpie.gateway）→
// GatewayOnly → 不出现在供应商列表。

import { readFile, writeFile, utimes } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  pathsOf, withDefaults, readJson, writeJsonAtomic,
  runOnce, acquireLease, releaseLease, readUsageRows, buildProviderIndex,
  learnContexts, learnContextRow, enforceContextBody, writeContextsBack, reconcileManaged,
} from "./tuner-core.mjs";

const log = (...a) => console.log("[route-tuner]", ...a);

function configDirectory() {
  return process.env.MAGPIE_CONFIG_DIR || join(process.env.HOME ?? "/root", ".config", "magpie");
}
const paths = pathsOf(configDirectory());
const limitsPath = fileURLToPath(new URL("./tuner-limits.mjs", import.meta.url));
const gatewayPath = fileURLToPath(new URL("./tuner.gateway.js", import.meta.url));

// 内存缓存：onRequest 热路径用。tick 与学习时刷新。
let cfgCache = null;
let stateCache = null;
let indexCache = { ids: new Set(), alias: new Map() };

async function refreshCache() {
  cfgCache = withDefaults(await readJson(paths.config, null));
  stateCache = (await readJson(paths.state, null)) ?? {};
  indexCache = buildProviderIndex(await readJson(paths.providers, null), [], []);
}

// 学到的极限写成 tuner-limits.mjs，供 tuner.gateway.js（moejs）import。
// moejs 没有 fs，只能编译期读这份；站点上下文窗口稳定，插件重载即刷新。
// 学到的极限写成 tuner-limits.mjs（本地状态，gitignore，不进仓库），供 tuner.gateway.js
// （moejs）import。moejs 没有 fs，只能编译期读这份；而 middleware 的重编译只由 stamp
// 触发、stamp 只跟踪中间件文件本身的 modTime——所以值变了就 bump tuner.gateway.js 的
// mtime，让 stamp 变化、middleware 重编译拿到新极限。
let lastLimitsJson = null;
async function writeLimitsModule(state) {
  const limits = {};
  for (const [pid, models] of Object.entries(state?.contexts ?? {})) {
    for (const [model, info] of Object.entries(models ?? {})) {
      if (info?.limit > 0) { (limits[pid] ??= {})[model] = info.limit; }
    }
  }
  const json = JSON.stringify(limits, null, 2);
  const src = "// 由 tuner.hooks.js 每轮回写（moejs 无 fs，只能 import 这份）。本地状态，不进仓库。\n"
    + "export const LIMITS = " + json + ";\n";
  await writeFile(limitsPath, src, "utf8");
  if (json !== lastLimitsJson) {
    lastLimitsJson = json;
    const now = new Date();
    await utimes(gatewayPath, now, now); // stamp 变 → middleware 重编译
  }
  return limits;
}

// ---------------------------------------------------------------------------
// 上下文一轮：回填学习 + 遗忘过期 + 回写 magpie contexts + 写 limits 模块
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
    try { await writeLimitsModule(stateCache); } catch (e) { log(`limits 模块写失败: ${e?.message ?? e}`); }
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
      stateCache = state;
      await contextRound(true);
      return;
    }
    lease = await acquireLease(paths);
    if (!lease) return;
    const state = (await readJson(paths.state, null)) ?? {};
    await runOnce(paths, state);
    // contextRound 结束时把 stateCache 整份写回 state.json；stateCache 是 tick 开头
    // refreshCache 读的旧快照，不换成 runOnce 刚改过的 state，会把本轮 applied 权重、
    // shrinkWatch / staleWatch / lastReport 全盖回上一轮（甚至几天前）的值。
    stateCache = state;
    await contextRound(false);
    await reconcileManaged(paths, cfgCache, log);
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
// 加载即写一份 limits（有 state 用 state、没有就空）：首次安装时 middleware 编译期要
// import 这份，先有它才不至于编译失败；值有变化再 bump mtime 触发重编译。
refreshCache()
  .then(async () => { try { await writeLimitsModule(stateCache); } catch { /* 还没 state */ } })
  .then(startTimer)
  .catch(() => startTimer());

// ---------------------------------------------------------------------------
// onRequest：gateway hooks 入口钩子。供应商直连请求路由前压顶；组请求/直连路由
// 的目标 provider 要到 onProvider（middleware）才知道，这里跳过。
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