// tuner-limits.mjs：学到的上下文极限，由 tuner.hooks.js（Bun 侧）每轮回写，
// tuner.gateway.js（moejs 侧）import 它做 onProvider 压顶。moejs 没有 fs，
// 只能靠 import 在编译期拿到这份数据；站点上下文窗口稳定，插件重载即刷新。
// 形如 { "caic-metapi": { "deepseek-v4.1-flash": 524288 } }。
export const LIMITS = {};