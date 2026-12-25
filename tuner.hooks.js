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

import { randomUUID } from "node:crypto";
import { contextPolicy } from "./context-policy.mjs";
import { readFile, writeFile, rename, unlink, utimes } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  pathsOf, withDefaults, readJson, writeJsonAtomic,
  runOnce, acquireLease, releaseLease, readUsageRows, buildProviderIndex,
  learnContexts, enforceContextBody, writeContextsBack, reconcileManaged,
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
async function refreshCache() {
  cfgCache = withDefaults(await readJson(paths.config, null));
  stateCache = (await readJson(paths.state, null)) ?? {};
}

// The host only watches the gateway entry's timestamp, not its dependencies.
// Publish switches even when learning is off or usage is unavailable.
let lastSource = null;
async function publishSnapshot(state) {
  const policy = contextPolicy({ ...cfgCache.contexts, enabled: cfgCache.enabled === true && cfgCache.contexts.enabled !== false });
  const limits = Object.create(null);
  for (const [pid, models] of Object.entries(state?.contexts ?? {})) {
    for (const [model, info] of Object.entries(models ?? {})) {
      if (info?.limit > 0) { (limits[pid] ??= Object.create(null))[model] = info.limit; }
    }
  }
  const src = `export const LIMITS = ${JSON.stringify(limits)};\nexport const POLICY = ${JSON.stringify(policy)};\n`;
  if (src === lastSource) return;
  const tmp = `${limitsPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, src, { mode: 0o600 });
    await rename(tmp, limitsPath);
    const now = new Date();
    await utimes(gatewayPath, now, now);
    lastSource = src;
  } catch (err) {
    await unlink(tmp).catch(() => {});
    log(`limits 模块写失败: ${err?.message ?? err}`);
  }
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
    if (cfgCache?.enabled !== true) { await publishSnapshot(stateCache); return; }
    if (cfgCache.dryRun === true) {
      const state = (await readJson(paths.state, null)) ?? {};
      await runOnce(paths, state);
      stateCache = state;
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
    await publishSnapshot(stateCache);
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
  .then(() => publishSnapshot(stateCache))
  .then(startTimer)
  .catch(() => startTimer());

// ---------------------------------------------------------------------------
// onRequest：gateway hooks 入口钩子。供应商直连请求路由前压顶；组请求/直连路由
// 的目标 provider 要到 onProvider（middleware）才知道，这里跳过。
// ---------------------------------------------------------------------------
export function onRequest(body, ctx) {
  try {
    const cfg = cfgCache;
    if (cfg?.enabled !== true || cfg?.contexts?.enabled === false || cfg?.contexts?.enforce === false) return;
    const model = body?.model;
    if (typeof model !== "string") return;
    const slash = model.indexOf("/");
    if (slash <= 0 || slash === model.length - 1) return;
    const pid = model.slice(0, slash);
    const sub = model.slice(slash + 1);
    if (!stateCache?.contexts?.[pid]) return;
    const out = enforceContextBody(body, pid, sub, stateCache, cfg);
    if (out !== body) {
      log(`context: ${pid}/${sub} 输出上限压到 ${out.max_tokens ?? out.max_completion_tokens ?? out.max_output_tokens}（onRequest）`);
      return out;
    }
  } catch { /* 尽力而为 */ }
}
