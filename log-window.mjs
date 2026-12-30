import { open, readdir, stat } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createGunzip } from "node:zlib";
import { join } from "node:path";

const MiB = 1024 * 1024;
const MAX_BYTES = 256 * MiB;
const MAX_DECOMPRESSED_BYTES = 256 * MiB;
const MAX_RECORD = 4 * MiB;
const MAX_ROWS = 100_000;
const MAX_FILES = 32;
const USAGE_FIELDS = "t provider host model served kind status route_id rid err error message in out cache_read cache_write ms ttft_ms first_text_ms flow_ms effort credits observedProvider handed_on tries sent_ms err_type".split(" ");
const TRACE_FIELDS = "id time group tries affinity ms ttft status error provider model sent".split(" ");

function project(row, fields) {
  const out = {};
  for (const key of fields) if (Object.hasOwn(row, key)) out[key] = row[key];
  return out;
}

// Read only the length observed at open: a live appender cannot keep the pass
// running. Do not seek by time: the logs can contain out-of-order events.
async function readWindow(path, label, rows, timeKey, fields, window, budget, gzip = false) {
  let file;
  try { file = await open(path, "r"); }
  catch (err) { if (err.code === "ENOENT" && label === "usage") return; throw err; }
  let closed = false;
  try {
    const before = await file.stat();
    if (!before.isFile() || before.size > budget.bytes) throw new Error(`${label}: log byte budget or file type`);
    budget.bytes -= before.size;
    const push = (line, final = false) => {
      if (!line.trim()) return;
      let row;
      try { row = JSON.parse(line); } catch {
        if (final) return;
        throw new Error(`${label}: invalid log record`);
      }
      const at = Date.parse(row?.[timeKey]);
      if (!Number.isFinite(at)) throw new Error(`${label}: invalid log record time`);
      if (at < window.cutoff || at > window.now) return;
      if (--budget.rows < 0) throw new Error(`${label}: log row budget`);
      rows.push(project(row, fields));
    };
    let pending = Buffer.alloc(0);
    const feed = (bytes) => {
      let from = 0, end;
      while ((end = bytes.indexOf(10, from)) !== -1) {
        const part = bytes.subarray(from, end);
        if (pending.length + part.length > MAX_RECORD) throw new Error(`${label}: log record budget`);
        push(pending.length ? Buffer.concat([pending, part]).toString() : part.toString());
        pending = Buffer.alloc(0);
        from = end + 1;
      }
      if (pending.length + bytes.length - from > MAX_RECORD) throw new Error(`${label}: log record budget`);
      if (from < bytes.length) pending = Buffer.concat([pending, bytes.subarray(from)]);
    };
    if (gzip) {
      await file.close();
      closed = true;
      if (!before.size) throw new Error(`${label}: invalid gzip log`);
      const source = createReadStream(path, { start: 0, end: before.size - 1 });
      const gunzip = createGunzip();
      source.on("error", (err) => gunzip.destroy(err));
      try {
        for await (const chunk of source.pipe(gunzip)) {
          budget.decompressed -= chunk.length;
          if (budget.decompressed < 0) throw new Error(`${label}: log byte budget`);
          feed(chunk);
        }
      } catch (err) {
        if (err && typeof err.message === "string" && err.message.startsWith(`${label}:`)) throw err;
        throw new Error(`${label}: invalid gzip log`);
      } finally {
        source.destroy();
        gunzip.destroy();
      }
    } else {
      const chunk = Buffer.allocUnsafe(256 * 1024);
      let position = 0;
      while (position < before.size) {
        const { bytesRead } = await file.read(chunk, 0, Math.min(chunk.length, before.size - position), position);
        if (!bytesRead) throw new Error(`${label}: log truncated`);
        position += bytesRead;
        budget.decompressed -= bytesRead;
        if (budget.decompressed < 0) throw new Error(`${label}: log byte budget`);
        feed(chunk.subarray(0, bytesRead));
      }
    }
    if (pending.length) push(pending.toString(), true);
    const after = await stat(path);
    if (before.dev !== after.dev || before.ino !== after.ino || before.size > after.size
      || (before.size === after.size && before.mtimeMs !== after.mtimeMs)) {
      throw new Error(`${label}: log changed while reading`);
    }
  } finally { if (!closed) await file.close(); }
}

export async function collectLogWindow(paths, windowHours, now = Date.now()) {
  const hours = Number(windowHours);
  if (!Number.isFinite(hours) || hours <= 0 || hours > 24 * (MAX_FILES - 2)) throw new Error("invalid log window size");
  const window = { now, cutoff: now - hours * 3600_000 };
  const budget = { bytes: MAX_BYTES, decompressed: MAX_DECOMPRESSED_BYTES, rows: MAX_ROWS };
  const usageRows = [], routeRows = [];
  const day = ms => new Date(ms).toISOString().slice(0, 10);
  // Day names are in the host timezone; include adjoining UTC days.
  const first = day(window.cutoff - 86400_000), last = day(now + 86400_000);
  const names = await readdir(paths.routing).catch(err => { if (err.code === "ENOENT") return []; throw err; });
  const files = names
    .filter(n => /^\d{4}-\d{2}-\d{2}\.jsonl(?:\.gz)?$/.test(n) && n.slice(0, 10) >= first && n.slice(0, 10) <= last)
    .sort();
  if (files.length > MAX_FILES) throw new Error("routing: log file budget");
  await readWindow(paths.usage, "usage", usageRows, "t", USAGE_FIELDS, window, budget, false);
  for (const file of files) {
    await readWindow(join(paths.routing, file), "routing", routeRows, "time", TRACE_FIELDS, window, budget, file.endsWith(".gz"));
  }
  return { now, usageRows, routeRows };
}
