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
import { LIMITS as BASE_RAW } from "./tuner-limits.mjs";

const BASE = BASE_RAW ?? {};  // { provider: { model: limit } }
const learned = new Map();    // onUsage 实时学到的，"pid/model" -> limit（注意：moejs 模块状态按请求隔离，不跨请求存活；持久学习在 hooks 写回的 tuner-limits.mjs）

const CONTEXT_REFUSAL_RE = /context_length_exceeded|prompt is too long|input is too long|(exceeds?|exceeded|over|beyond)( the)?( model'?s?)?( maximum)? context|context (length|limit|window) (exceeded|is exceeded)|maximum context length|too many (input |prompt )?tokens|上下文(长度)?(超|过长)|超(过|出)(了)?(模型)?(的)?(最大)?上下文|input token count.*exceeds the maximum|maximum prompt length is \d|reduce the length of the messages|maximum allowed input length|longer than the model'?s context length|available context size|greater than the context length|prompt token count of [\d,]+ exceeds the limit|context window exceeds limit|exceeded model token limit|configured context size|prompt too long|prompt exceeds max length|context_window_exceeded|exceeded (max |maximum )?context length|range of input length should be|token limit exceeded|input tokens? (count )?(exceeds?|exceeded) (the )?(max(imum)? )?limit/i;

function num(s, suffix) {
  let n = Number(String(s ?? "").replace(/,/g, ""));
  if (!Number.isFinite(n)) return 0;
  if (/k/i.test(suffix ?? "")) n *= 1000;
  else if (/m/i.test(suffix ?? "")) n *= 1_000_000;
  return Math.round(n);
}

function parseContextRefusal(msg) {
  const text = String(msg ?? "");
  if (!text || !CONTEXT_REFUSAL_RE.test(text)) return null;
  const anthro = text.match(/input length and .{0,3}max_tokens.{0,3} exceed context limit:\s*(\d+)\s*\+\s*\d+\s*>\s*(\d+)/i);
  if (anthro) return { window: num(anthro[2]), prompt: num(anthro[1]) };
  let window = 0;
  const w = text.match(/maximum context length is[^\d]{0,12}(\d+(?:\.\d+)?)\s*([kKmM](?![a-zA-Z]))?/i)
    || text.match(/maximum (?:allowed )?(?:input |prompt )?(?:length|context|tokens?)[^\d]{0,12}(\d+(?:\.\d+)?)\s*([kKmM](?![a-zA-Z]))?/i)
    || text.match(/context (?:window|length)[^\d]{0,12}(\d+(?:\.\d+)?)\s*([kKmM](?![a-zA-Z]))?/i)
    || text.match(/prompt is too long:\s*[\d,]+\s*tokens?\s*>\s*(\d+(?:\.\d+)?)\s*([kKmM](?![a-zA-Z]))?/i)
    || text.match(/(\d+(?:\.\d+)?)\s*(?:tokens)?\s*maximum/i);
  if (w) window = num(w[1], w[2]);
  return window > 0 ? { window } : null;
}

// 递归数整个 body 的文本：messages.content 之外，**tools 定义、tool_calls 参数、
// tool_use 的 input、tool_result 的 content、system/instructions** 都算输入——上游
// 计的就是这些。2026-12-22 实测：pi 的请求带 ~40KB tools（≈10k tokens），漏掉它们
// 使 140k 输入估成 133k，判“装得下”不压顶 → 上游照旧 400。图片（data URL / base64）
// 按一张 4800 tokens 算，不把几 MB 的 base64 当文本。
function estimateInputTokens(body) {
  let cjk = 0, other = 0;
  const count = (s) => {
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if ((c >= 0x2e80 && c <= 0x9fff) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xff00 && c <= 0xffef)
        || (c >= 0x3000 && c <= 0x303f) || (c >= 0x3040 && c <= 0x30ff) || (c >= 0xac00 && c <= 0xd7af)) cjk++;
      else other++;
    }
  };
  const walk = (v, depth) => {
    if (v === null || v === undefined || depth > 14) return;
    if (typeof v === "string") {
      if (v.startsWith("data:")) other += 4800 * 4; // 内联图片不按文本算
      else count(v);
      return;
    }
    if (typeof v === "number" || typeof v === "boolean") { other += 1; return; }
    if (Array.isArray(v)) { other += 1; for (const x of v) walk(x, depth + 1); return; }
    if (typeof v === "object") {
      const t = v.type;
      if (t === "image" || t === "image_url" || t === "input_image" || t === "image_url_delta") { other += 4800 * 4; return; }
      if (typeof v.url === "string" && v.url.startsWith("data:")) { other += 4800 * 4; return; }
      for (const k of Object.keys(v)) { other += 1; walk(v[k], depth + 1); }
    }
  };
  walk(body, 0);
  // 3.6 字符/token，不是 4：2026-12-23 四条 400 反推 est 系统性低估 5%（实际 = 1.05×est），
  // pi 的 JSON/代码密集请求实测 ~3.8 字符/token。低估会让压顶压不够 → 照旧 400。
  return Math.ceil(cjk + other / 3.6);
}

const MARGIN = 2048, FLOOR = 1024;

// 余量：max(2048, 估算输入×8%)。5% 被系统性低估吃光（实际 1.05×est）→ 8% 才有真余量。
function marginFor(est) { return Math.max(MARGIN, Math.ceil(est * 0.08)); }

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

function clampBody(body, limit) {
  if (!body || typeof body !== "object" || !(limit > 0)) return body;
  const input = estimateInputTokens(body);
  const room = Math.floor(limit - input - marginFor(input));
  // 输入快吃满窗口（room < FLOOR）也要压：压到 FLOOR 是唯一还行的做法，
  // 原样返回等于直接让上游 400（09:31:07 那条 476k 输入就是这样）。
  const cap = room < FLOOR ? FLOOR : room;
  let changed = false;
  const out = { ...body };
  for (const field of ["max_tokens", "max_completion_tokens"]) {
    const asked = Number(out[field]);
    if (Number.isFinite(asked) && asked > cap) { out[field] = cap; changed = true; }
  }
  return changed ? out : body;
}

export function onProvider(body, ctx) {
  try {
    const prov = ctx && ctx.provider;
    const pid = prov && (prov.ID ?? prov.id ?? prov);
    const model = (prov && (prov.Model ?? prov.model)) || (body && body.model);
    if (!pid || !model) return;
    const limit = limitFor(String(pid), String(model));
    if (!(limit > 0)) return;
    const asked = Number(body && (body.max_tokens ?? body.max_completion_tokens));
    const est = estimateInputTokens(body);
    const out = clampBody(body, limit);
    if (out !== body) {
      console.log(`[route-tuner] onProvider 压顶 ${pid}/${model} max_tokens → ${out.max_tokens ?? out.max_completion_tokens}（limit ${limit}, est ${est}, asked ${Number.isFinite(asked) ? asked : "-"}）`);
      return out;
    }
    // 决定级诊断：客户端要的 max_tokens 很大（> limit 40%）却没压顶时记一笔，
    // 直接看到 est / room 才能区分“估少了”和“根本没走到这里”。
    if (Number.isFinite(asked) && asked > limit * 0.4) {
      const room = Math.floor(limit - est - marginFor(est));
      console.log(`[route-tuner] onProvider 未压 ${pid}/${model} asked=${asked} est=${est} room=${room} limit=${limit}`);
    }
  } catch { /* 尽力而为 */ }
}

export function onUsage(row) {
  try {
    const status = Number(row && row.status);
    if (status !== 400 && status !== 413 && status !== 422) return;
    const parsed = parseContextRefusal((row && (row.err ?? row.error ?? row.message)) ?? "");
    if (!parsed || !(parsed.window > 0)) return;
    const pid = String((row && row.provider) ?? "");
    const model = String((row && (row.served ?? row.model)) ?? "");
    if (!pid || !model || /^(group|auto)\//.test(model)) return;
    learned.set(pid + "/" + model, parsed.window);
  } catch { /* 尽力而为 */ }
}