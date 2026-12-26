import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import * as core from "./tuner-core.mjs";

test("log snapshot retains out-of-order recent rows and ignores an unfinished final record", async t => {
  const root = await mkdtemp(join(tmpdir(), "rt-window-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const paths = core.pathsOf(root);
  await mkdir(paths.routing);
  const now = Date.parse("2026-12-25T00:00:00Z");
  const row = (offset, id) => ({ t: new Date(now + offset).toISOString(), provider: "a", route_id: id, model: "m", status: 200, unused: "不保留" });
  await writeFile(paths.usage, [row(-1, 1), row(-90000000, 2), row(-2, 3), row(1, 4)].map(x => JSON.stringify(x)).join("\n") + "\n{\"t\":");
  await writeFile(join(paths.routing, "2026-12-24.jsonl"), `{"time":"2026-12-24T23:00:00Z","id":1,"tries":[]}\n`);
  const snapshot = await core.collectLogWindow(paths, 24, now);
  assert.deepEqual(snapshot.usageRows.map(x => x.route_id), [1, 3]);
  assert.equal(snapshot.usageRows[0].unused, undefined);
  assert.equal(snapshot.routeRows[0].id, 1);
  assert.equal(snapshot.now, now);
});

test("invalid complete records are not mistaken for an empty evidence window", async t => {
  const root = await mkdtemp(join(tmpdir(), "rt-window-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const paths = core.pathsOf(root);
  await writeFile(paths.usage, "{broken}\n");
  await assert.rejects(() => core.collectLogWindow(paths, 24), /invalid log record/);
});

test("log snapshot retains first_text_ms for scoring latency evidence", async t => {
  const root = await mkdtemp(join(tmpdir(), "rt-window-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const paths = core.pathsOf(root);
  const now = Date.parse("2026-12-25T00:00:00Z");
  await writeFile(paths.usage, JSON.stringify({
    t: new Date(now - 1000).toISOString(),
    provider: "a", model: "m", status: 200, first_text_ms: 321, unused: "drop",
  }) + "\n");
  const snapshot = await core.collectLogWindow(paths, 24, now);
  assert.equal(snapshot.usageRows.length, 1);
  assert.equal(snapshot.usageRows[0].first_text_ms, 321);
  assert.equal(snapshot.usageRows[0].unused, undefined);
});
