// tuner.gateway.js：moejs middleware（magpie.gateway）。两件事：
//   onProvider —— 请求去往某 provider 前，估输入，max_tokens + 输入超过学到的
//                 上下文上限就压到装得下，400 在发送前防住
//   onUsage    —— 请求落账时从 400/413/422 的拒绝报文实时学上限，并进内存表，
//                 本实例内即时生效（durable 学习在 tuner.hooks.js 的 tick 回填）
//
// moejs 没有定时器、没有 fs/child_process：后台 tick、文件 I/O、magpie CLI 都在
// tuner.hooks.js（Bun 宿主）那边。这里只能 import 纯 JS 模块。
//
// limits 用**静态** import：tuner-limits.mjs 现在随包提交一个空 stub（tuner.hooks.js
// 每轮回写真值 + bump 本文件 mtime 触发重编译），所以文件永远存在、编译不会挂。
// 2026-12-22 实测：动态 `import()` 在 moejs 运行时不可靠（1.6.0 起 onProvider 再没压过顶，
// 而 1.4.0 静态 import 时代是正常压的），且抛错会被 catch 静默吞掉 → 永不压顶、零日志。
// ctx.provider 是对象 {ID, Name, Account, Model}（run.go Tried 注入），不是字符串。
import { clampContext, parseContextRefusal } from "./context-policy.mjs";
import { LIMITS as BASE_RAW, POLICY } from "./tuner-limits.mjs";

const BASE = BASE_RAW ?? {};  // { provider: { model: limit } }
const learned = new Map();    // onUsage 实时学到的，"pid/model" -> limit（注意：moejs 模块状态按请求隔离，不跨请求存活；持久学习在 hooks 写回的 tuner-limits.mjs）

function limitFor(pid, model) {
  const live = learned.get(pid + "/" + model);
  if (live) return live;
  const byModel = BASE[pid];
  if (byModel && byModel[model]) return byModel[model];
  const slash = String(model).lastIndexOf("/");
  if (slash >= 0) {
    const tail = String(model).slice(slash + 1);
    const t = learned.get(pid + "/" + tail);
    if (t) return t;
    if (byModel && byModel[tail]) return byModel[tail];
  }
  return 0;
}

export function onProvider(body, ctx) {
  try {
    const prov = ctx && ctx.provider;
    const pid = prov && (prov.ID ?? prov.id ?? prov);
    const model = (prov && (prov.Model ?? prov.model)) || (body && body.model);
    if (!pid || !model) return;
    const limit = limitFor(String(pid), String(model));
    if (!(limit > 0)) return;
    const result = clampContext(body, limit, POLICY);
    if (!result) return;
    const { out, field, est, asked, room } = result;
    if (out !== body) {
      console.log(`[route-tuner] onProvider 压顶 ${pid}/${model} ${field} → ${out[field]}（limit ${limit}, est ${est}, asked ${asked}）`);
      return out;
    }
    if (asked > limit * 0.4) {
      console.log(`[route-tuner] onProvider 未压 ${pid}/${model} ${field} asked=${asked} est=${est} room=${room} limit=${limit}`);
    }
  } catch { /* 尽力而为 */ }
}

export function onUsage(row) {
  try {
    if (row?.kind || POLICY.enabled === false || POLICY.learn === false) return;
    const status = Number(row && row.status);
    if (status !== 400 && status !== 413 && status !== 422 && status !== 429) return;
    const parsed = parseContextRefusal((row && (row.err ?? row.error ?? row.message)) ?? "");
    if (!parsed || !(parsed.window > 0)) return;
    const pid = String((row && row.provider) ?? "");
    const model = String((row && (row.served ?? row.model)) ?? "");
    if (!pid || !model || /^(group|auto)\//.test(model)) return;
    learned.set(pid + "/" + model, parsed.window);
  } catch { /* 尽力而为 */ }
}
