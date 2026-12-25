// Run against either tree: node benchmark-tick.mjs <source-dir> [ticks]
// Uses only a generated log and a local CLI fixture; run in a network namespace.
import assert from "node:assert/strict";
import { copyFile, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";

const source = resolve(process.argv[2] ?? ".");
const iterations = Number(process.argv[3] ?? 12);
const root = await mkdtemp(join(tmpdir(), "rt-bench-"));
try {
  const install = join(root, "install"), config = join(root, "config");
  await mkdir(install);
  await mkdir(join(config, "route-tuner"), { recursive: true });
  await mkdir(join(config, "routing"));
  for (const file of await readdir(source)) {
    if (file === "package.json" || (/\.(?:js|mjs)$/.test(file) && !/\.test\.|^benchmark-/.test(file))) await copyFile(join(source, file), join(install, file));
  }
  const now = Date.parse("2026-12-25T12:00:00Z");
  const iso = offset => new Date(now - offset).toISOString();
  Date.now = () => now;
  const groups = Array.from({ length: 43 }, (_, i) => `auto/stable-${i}`);
  const summaries = groups.map(id => `Stable  ${id}  weight · stays turn a/m · b/m`);
  const manual = Array.from({ length: 46 }, (_, i) => `Manual  group/hand-${i}  manual a/m · b/m${i >= 13 ? ' · c/m' : ''}`);
  const all = [...summaries, ...manual];
  assert.equal(all.reduce((n, line) => n + line.match(/ [a-c]\/m/g).length, 0), 211);
  await writeFile(join(root, "groups"), all.join("\n"));
  const bin = join(root, "magpie");
  await writeFile(bin, `#!/bin/sh
cd "$(dirname "$0")" || exit 1
printf '%s\n' "$*" >> calls
case "$1 $2" in
  'groups ') exec /bin/cat groups ;;
  'group auto/stable-'*) printf 'routing weight\nstays turn\nmodels 1 a/m  A · weight 8\n       2 b/m  B · weight 8\n' ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  process.env.MAGPIE_CONFIG_DIR = config;
  process.env.MAGPIE_BIN = bin;
  await writeFile(join(config, "route-tuner/config.json"), JSON.stringify({ enabled: true, pruneStale: false, addMissing: false, feedback: { enabled: false }, contexts: { writeBack: false } }));
  const stateFile = join(config, "route-tuner/state.json");
  await writeFile(stateFile, JSON.stringify({ rates: Object.fromEntries(["a", "b", "c"].map(id => [id, { at: iso(0), rate: 1 }])),
    applied: Object.fromEntries(groups.map(id => [id, { routing: "weight", stays: "turn", weights: { "a/m": 8, "b/m": 8 } }])) }));
  const log = (file, n, row) => writeFile(file, Array.from({ length: n }, (_, i) => JSON.stringify(row(i))).join("\n") + "\n");
  const usageFile = join(config, "usage.jsonl"), traceFile = join(config, "routing/2026-12-25.jsonl");
  await log(usageFile, 25_977, i => ({ t: iso(i < 22_109 ? 90_000_000 + i : 300_000 + i), route_id: i + 1, provider: i % 2 ? "a" : "b", model: "m", status: 200, in: 12000, out: 120, ms: 890, ttft_ms: 150, kind: "provider_test", extra: "x".repeat(690) }));
  await log(traceFile, 4_500, i => ({ time: iso(300_000 + i), id: 22_110 + i, group: { ref: groups[i % 43] }, affinity: { mode: "turn", why: "first" }, tries: [{ id: i % 2 ? "a" : "b", model: "m", status: 200, ms: 870, ttft: 140 }], extra: "x".repeat(5700) }));
  const timers = { setTimeout, setInterval };
  const logOutput = console.log;
  console.log = () => {};
  let tick;
  try {
    const ready = new Promise(resolve => {
      globalThis.setInterval = () => ({});
      globalThis.setTimeout = (fn, delay, ...args) => {
        if (delay !== 45000) return timers.setTimeout(fn, delay, ...args);
        resolve(fn);
        return {};
      };
    });
    await import(pathToFileURL(join(install, "tuner.hooks.js")).href);
    tick = await ready;
  } finally { Object.assign(globalThis, timers); }
  const samples = [];
  for (let i = 0; i < iterations + 1; i++) {
    await writeFile(join(root, "calls"), "");
    const cpu = process.cpuUsage(), start = performance.now();
    await tick();
    const wall = performance.now() - start;
    const { user, system } = process.cpuUsage(cpu);
    const calls = (await readFile(join(root, "calls"), "utf8")).trim().split("\n");
    const { lastReport } = JSON.parse(await readFile(stateFile, "utf8"));
    assert.equal(lastReport.unchanged, 43);
    assert.equal(lastReport.skipped, 46);
    assert.equal(lastReport.tuned, 0);
    assert.equal(calls.length, 44);
    assert.ok(!calls.some(cmd => cmd.startsWith("group set ")));
    if (i) samples.push({ wall, cpu: (user + system) / 1000 });
  }
  const q = (key, pct) => samples.map(s => s[key]).sort((a,b) => a-b)[Math.ceil(samples.length * pct) - 1];
  logOutput(JSON.stringify({ source, samples: samples.length, wallP50: q("wall", .5), wallP95: q("wall", .95),
    cpuP50: q("cpu", .5), cpuP95: q("cpu", .95), maxRSSKiB: process.resourceUsage().maxRSS,
    usageBytes: (await readFile(usageFile)).length, traceBytes: (await readFile(traceFile)).length, groupReads: 44, groupWrites: 0 }));
} finally { await rm(root, { recursive: true, force: true }); }
