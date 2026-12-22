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
const learned = new Map();    // onUsage 实时学到的，"pid/model" -> limit
let saidFirst = false;        // 每进程只报一次首调，便于确认 onProvider 真被调了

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

function estimateInputTokens(body) {
  let cjk = 0, other = 0;
  const count = (s) => {
    if (typeof s !== "string") return;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if ((c >= 0x2e80 && c <= 0x9fff) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xff00 && c <= 0xffef)
        || (c >= 0x3000 && c <= 0x303f) || (c >= 0x3040 && c <= 0x30ff) || (c >= 0xac00 && c <= 0xd7af)) cjk++;
      else other++;
    }
  };
  const msgs = Array.isArray(body && body.messages) ? body.messages : [];
  for (const m of msgs) {
    const c = m && m.content;
    if (typeof c === "string") count(c);
    else if (Array.isArray(c)) for (const part of c) {
      if (typeof part === "string") count(part);
      else if (part && typeof part === "object") { count(part.text); if (part.type === "image" || part.type === "image_url") other += 4800; }
    }
    other += 16;
  }
  if (typeof (body && body.system) === "string") count(body.system);
  if (Array.isArray(body && body.system)) for (const s of body.system) count(s && s.text);
  if (body && body.input !== undefined) other += JSON.stringify(body.input).length;
  return Math.ceil(cjk + other / 4);
}

const MARGIN = 2048, FLOOR = 1024;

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
  // 估算会低估：余量取 max(2048, 输入×5%)——140k 输入留 ~7k，才真能拦住
  // “估算说装得下、实际总数仍超 524288”的 400。
  const margin = Math.max(MARGIN, Math.ceil(input * 0.05));
  const room = Math.floor(limit - input - margin);
  if (room < FLOOR) return body; // 输入自己就吃满窗口，压了也没意义
  let changed = false;
  const out = { ...body };
  for (const field of ["max_tokens", "max_completion_tokens"]) {
    const asked = Number(out[field]);
    if (Number.isFinite(asked) && asked > room) { out[field] = Math.max(FLOOR, room); changed = true; }
  }
  return changed ? out : body;
}

export function onProvider(body, ctx) {
  try {
    const prov = ctx && ctx.provider;
    const pid = prov && (prov.ID ?? prov.id ?? prov);
    const model = (prov && (prov.Model ?? prov.model)) || (body && body.model);
    if (!saidFirst) {
      saidFirst = true;
      const n = Object.values(BASE).reduce((k, m) => k + Object.keys(m || {}).length, 0);
      console.log(`[route-tuner] onProvider 首调 ${pid}/${model} limits=${Object.keys(BASE).length} provider/${n} model`);
    }
    if (!pid || !model) return;
    const limit = limitFor(String(pid), String(model));
    if (!(limit > 0)) return;
    const out = clampBody(body, limit);
    if (out !== body) {
      console.log(`[route-tuner] onProvider 压顶 ${pid}/${model} max_tokens → ${out.max_tokens ?? out.max_completion_tokens}（limit ${limit}）`);
      return out;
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