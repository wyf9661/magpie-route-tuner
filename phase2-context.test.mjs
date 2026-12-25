import { test } from "node:test";
import assert from "node:assert/strict";
import { buildProviderIndex, learnContexts, parseContextRefusal } from "./tuner-core.mjs";

import { classifyRefusal } from "./context-policy.mjs";
import { __test } from "./tuner-core.mjs";

const t = "2026-12-25T00:00:00.123Z";
const row = { t, provider: "site", model: "model", status: 400, err: "maximum context length is 128,000 tokens", route_id: "a" };

test("R1 learns the full comma-delimited context window", () => {
  const state = {};
  learnContexts([row], buildProviderIndex(null, [row], []), state);
  assert.equal(state.contexts.site.model.limit, 128000);
});

test("R2 counts distinct attempts at the same timestamp but not repeated reads", () => {
  const other = { ...row, route_id: "b" };
  const rows = [row, row, other];
  const index = buildProviderIndex(null, rows, []);
  const state = {};
  for (let tick = 0; tick < 3; tick++) learnContexts(rows, index, state);
  assert.equal(state.contexts.site.model.samples, 2);
  assert.equal(state.contexts.site.model.updatedAt, Date.parse(t));
});

test("R1 does not learn session hints, rate limits or used counts", () => {
  for (const err of ["当前会话上下文接近 250K 上限，请开始新会话", "maximum context length is 128,000 tokens per minute", "context window exceeded by 12,000 tokens (used 140,000)", "prompt is too long: 140,000 tokens; maximum output tokens is 12,000"]) {
    assert.equal(parseContextRefusal(err), null, err);
  }
  assert.deepEqual(parseContextRefusal("input length and max_tokens exceed context limit: 120,000 + 9,000 > 128,000"), { window: 128000, prompt: 120000 });
});

test("session reset, hard quota, concurrency and rate are not generic site failures", () => {
  const cases = [
    ["Current session reached 105 model turns. Start a new conversation to continue.", "session"],
    ["Too many concurrent requests", "concurrency"],
    ["insufficient_quota: account credits exhausted", "quota"],
    ["limit is 105 turns per minute; start a new conversation", "rate"],
    ["Too many requests", "unknown"],
  ];
  for (const [err, kind] of cases) assert.equal(classifyRefusal(err, 429), kind, err);
  const rows = cases.map(([err]) => ({ ...row, status: 429, err }));
  const stats = __test.usageStats(rows, buildProviderIndex(null, rows), 24, Date.parse(t));
  assert.equal(stats.get("site/model").failures, 1);
});
