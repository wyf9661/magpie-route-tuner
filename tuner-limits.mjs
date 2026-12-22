// 学到的上下文极限（moejs 无 fs，tuner.gateway.js 在编译期 import 这份做 onProvider 压顶）。
//
// 仓库里提交的是**空 stub**：`magpie plugin update` 抓的是 GitHub tarball，而 gitignore 的
// tuner-limits.mjs 不在 tarball 里——一旦解压前清了插件目录，下次 middleware 编译期解析动态
// import 就会因它缺失而 "didn't load"（2026-12-22 15:19 那次即是）。空 stub 保证文件总在、
// 编译不挂；onProvider 首轮拿到空 BASE 不压顶，hooks 写回真值 + bump mtime 后下次重编译即生效。
//
// 沙箱里由 tuner.hooks.js 每轮回写真实数据覆盖本文件：数据留本地（stub 不携带快照），update
// 抹掉后下一轮即恢复。形如 { "<provider>": { "<model>": <contextLimit> } }。
export const LIMITS = {};