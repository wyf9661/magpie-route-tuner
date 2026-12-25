import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseContextRefusal, isContextRefusal, estimateInputTokens,
  learnContextRow, learnContexts, enforceContextBody, writeContextsBack, withDefaults,
} from './tuner-core.mjs';

// 用户那条真实报错（CAIC-Metapi / deepseek-v4.1-flash）
const USER_ERR = "CAIC-Metapi: [upstream:/v1/chat/completions] Upstream returned HTTP 400: This model's maximum context length is 524288 tokens. However, you requested 383999 output tokens and your prompt contains at least 140290 input tokens, for a total of at least 524289 tokens. Please reduce the length of the input prompt or the number of requested output tokens. (parameter=input_tokens, value=140290)";
const IDX = { ids: new Set(['caic-metapi', 'igrok']), alias: new Map() };

test('parseContextRefusal: 用户那条 CAIC-Metapi 报错', () => {
  const r = parseContextRefusal(USER_ERR);
  assert.equal(r.window, 524288);
  assert.equal(r.prompt, 140290);
});

test('parseContextRefusal: Anthropic 形态', () => {
  const r = parseContextRefusal('input length and `max_tokens` exceed context limit: 197202 + 21333 > 200000');
  assert.equal(r.window, 200000);
  assert.equal(r.prompt, 197202);
});

test('parseContextRefusal: maximum context length is N tokens', () => {
  const r = parseContextRefusal("This model's maximum context length is 131072 tokens. However, your messages resulted in 150000 tokens.");
  assert.equal(r.window, 131072);
});

test('parseContextRefusal: prompt is too long N > M', () => {
  const r = parseContextRefusal('This prompt is too long: 150000 tokens > 131072 maximum');
  assert.equal(r.window, 131072);
});

test('parseContextRefusal: k/m 后缀（jarvisai 270k → 270000）', () => {
  const r = parseContextRefusal('This conversation exceeds the context window (270k tokens per conversation). Type /compact or /new.');
  assert.equal(r.window, 270000);
  const m = parseContextRefusal('maximum context length is 1m tokens');
  assert.equal(m.window, 1000000);
});

test('parseContextRefusal: Pirten 当前会话接近 250K 上限', () => {
  const msg = 'Pirten开发者计划: 当前会话上下文已接近 250K 上限，请直接新开一个会话继续（此前已完成的轮次会自动保留计入通过率）';
  assert.deepEqual(parseContextRefusal(msg), { window: 250000, prompt: null });
});

test('parseContextRefusal: Pirten 100 轮是会话限制，不是上下文窗口', () => {
  const msg = 'Pirten开发者计划: 当前会话已达 100 轮上限，请新开会话继续（前面已完成对话不受影响）';
  assert.equal(parseContextRefusal(msg), null);
  assert.equal(isContextRefusal(msg), false);
});

test('parseContextRefusal: Pirten 已达到和千分位格式', () => {
  assert.deepEqual(parseContextRefusal('当前会话上下文已达到 250,000 上限'), { window: 250000, prompt: null });
});

test('parseContextRefusal: token rate limit 不污染模型窗口', () => {
  const msg = 'Too many input tokens; 10000 tokens maximum per minute. Retry after 30 seconds.';
  assert.equal(parseContextRefusal(msg), null);
  assert.equal(isContextRefusal(msg), false);
});

test('parseContextRefusal: reviewer edge cases stay safely negative', () => {
  assert.equal(parseContextRefusal('429 Too many input tokens 10000 tokens maximum per-minute. Retry-After: 30'), null);
  assert.equal(parseContextRefusal('prompt too long; exceeded max context length by 100 tokens'), null);
  assert.equal(parseContextRefusal('当前会话上下文已达到 100 轮上限，请新开会话继续'), null);
});

test('parseContextRefusal: generic messages accept thousands separators', () => {
  for (const msg of [
    'This model\'s maximum context length is 250,000 tokens.',
    'context window limit is 250,000 tokens',
    'This prompt is too long: 150,000 tokens > 131,072 maximum',
    'maximum prompt length is 250,000',
  ]) {
    assert.equal(parseContextRefusal(msg)?.window, msg.includes('131,072') ? 131072 : 250000, msg);
  }
});

test('parseContextRefusal: 非上下文错误 → null', () => {
  assert.equal(parseContextRefusal('Some random 400: bad request'), null);
  assert.equal(parseContextRefusal(''), null);
  assert.equal(isContextRefusal('bad request, no context mention'), false);
  assert.equal(isContextRefusal(USER_ERR), true);
});

test('estimateInputTokens: CJK 与英文', () => {
  const cjk = estimateInputTokens({ messages: [{ role: 'user', content: '你好世界你好世界' }] });
  assert.ok(cjk >= 6 && cjk <= 20, `cjk got ${cjk}`);
  const en = estimateInputTokens({ messages: [{ role: 'user', content: 'x'.repeat(400) }] });
  assert.ok(en >= 95 && en <= 115, `en got ${en}`);
});

test('learnContextRow: Pirten 250K 会话上下文回写为模型窗口', () => {
  const state = {};
  const row = {
    provider: 'pirten', model: 'gpt-plan', status: 400,
    err: 'Pirten开发者计划: 当前会话上下文已接近 250K 上限，请直接新开一个会话继续',
  };
  assert.equal(learnContextRow(row, IDX, state), true);
  assert.equal(state.contexts.pirten['gpt-plan'].limit, 250000);
});

test('learnContextRow: 429 上下文错误也学习窗口', () => {
  const state = {};
  const row = {
    provider: 'pirten', model: 'gpt-plan', status: 429,
    err: 'Pirten开发者计划: 当前会话上下文已接近 250K 上限，请直接新开一个会话继续',
  };
  assert.equal(learnContextRow(row, IDX, state), true);
  assert.equal(state.contexts.pirten['gpt-plan'].limit, 250000);
});

test('learnContextRow: Pirten 100 轮不当作模型上下文窗口', () => {
  const state = {};
  const row = {
    provider: 'pirten', model: 'gpt-plan', status: 400,
    err: 'Pirten开发者计划: 当前会话已达 100 轮上限，请新开会话继续',
  };
  assert.equal(learnContextRow(row, IDX, state), false);
  assert.equal(state.contexts, undefined);
});

test('learnContextRow: 400 上下文错误学到上限', () => {
  const state = {};
  const row = { provider: 'caic-metapi', model: 'deepseek-v4.1-flash', status: 400, err: USER_ERR };
  assert.equal(learnContextRow(row, IDX, state), true);
  assert.equal(state.contexts['caic-metapi']['deepseek-v4.1-flash'].limit, 524288);
  assert.equal(state.contexts['caic-metapi']['deepseek-v4.1-flash'].prompt, 140290);
});

test('learnContextRow: 200 / 非上下文 400 不学', () => {
  const state = {};
  assert.equal(learnContextRow({ provider: 'caic-metapi', model: 'm', status: 200, err: '' }, IDX, state), false);
  assert.equal(learnContextRow({ provider: 'caic-metapi', model: 'm', status: 400, err: 'bad request' }, IDX, state), false);
  assert.equal(state.contexts, undefined);
});

test('learnContextRow: served 优先于 model，group/ 跳过', () => {
  const state = {};
  learnContextRow({ provider: 'caic-metapi', model: 'auto/x', served: 'deepseek-v4.1-flash', status: 400, err: USER_ERR }, IDX, state);
  assert.ok(state.contexts['caic-metapi']['deepseek-v4.1-flash']);
  const s2 = {};
  learnContextRow({ provider: 'caic-metapi', model: 'group/glm-5.4', status: 400, err: USER_ERR }, IDX, s2);
  assert.equal(s2.contexts, undefined); // group/ 前缀是组引用，不学（auto/ 可能是真模型如 anyrouter/auto/claude-*）
});

test('learnContexts: 多行累计', () => {
  const state = {};
  const n = learnContexts([
    { provider: 'caic-metapi', model: 'a', status: 400, err: USER_ERR },
    { provider: 'igrok', model: 'b', status: 400, err: USER_ERR },
    { provider: 'caic-metapi', model: 'a', status: 200, err: '' },
  ], IDX, state);
  assert.equal(n, 2);
});

test('enforceContextBody: 超限压顶，装得下不动', () => {
  const state = { contexts: { 'caic-metapi': { 'deepseek-v4.1-flash': { limit: 524288 } } } };
  const cfg = { contexts: { marginTokens: 2048, minReplyTokens: 1024 } };
  const big = { model: 'deepseek-v4.1-flash', max_tokens: 383999, messages: [{ role: 'user', content: 'x'.repeat(140290 * 4) }] };
  const out = enforceContextBody(big, 'caic-metapi', 'deepseek-v4.1-flash', state, cfg);
  assert.notEqual(out, big, '应返回新对象');
  assert.ok(out.max_tokens < 383999, `clamped got ${out.max_tokens}`);
  assert.ok(out.max_tokens >= 1024);
  const small = { model: 'deepseek-v4.1-flash', max_tokens: 1000, messages: [{ role: 'user', content: 'hi' }] };
  assert.equal(enforceContextBody(small, 'caic-metapi', 'deepseek-v4.1-flash', state, cfg), small);
});

test('enforceContextBody: 无 max_tokens / 未知 provider 不动', () => {
  const state = { contexts: { 'caic-metapi': { 'deepseek-v4.1-flash': { limit: 524288 } } } };
  const cfg = { contexts: {} };
  const none = { model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }] };
  assert.equal(enforceContextBody(none, 'caic-metapi', 'deepseek-v4.1-flash', state, cfg), none);
  const body = { model: 'deepseek-v4.1-flash', max_tokens: 383999, messages: [{ role: 'user', content: 'x'.repeat(400) }] };
  assert.equal(enforceContextBody(body, 'other-provider', 'deepseek-v4.1-flash', state, cfg), body);
});

test('enforceContextBody: max_completion_tokens 也压', () => {
  const state = { contexts: { 'caic-metapi': { 'deepseek-v4.1-flash': { limit: 524288 } } } };
  const cfg = { contexts: { marginTokens: 2048, minReplyTokens: 1024 } };
  const body = { model: 'deepseek-v4.1-flash', max_completion_tokens: 383999, messages: [{ role: 'user', content: 'x'.repeat(140290 * 4) }] };
  const out = enforceContextBody(body, 'caic-metapi', 'deepseek-v4.1-flash', state, cfg);
  assert.ok(out.max_completion_tokens < 383999);
});
test('writeContextsBack: 写失败记冷却，同一 limit 下一轮不重复打 CLI；新 limit 立刻重试', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rt-'));
  const calls = join(dir, 'calls.log');
  const fake = join(dir, 'fake-magpie.sh');
  await writeFile(fake, '#!/bin/sh\necho "$@" >> "' + calls + '"\nexit 1\n', { mode: 0o700 });
  const prevBin = process.env.MAGPIE_BIN;
  process.env.MAGPIE_BIN = fake;
  try {
    const st = { contexts: { jarvisai: { 'gpt-6.1-sol': { limit: 270000 } } } };
    const cfg = withDefaults(null);
    const logs = [];
    const log = (...a) => logs.push(a.join(' '));
    await writeContextsBack(st, cfg, log);
    const info = st.contexts.jarvisai['gpt-6.1-sol'];
    assert.equal(info.written, undefined);
    assert.equal(info.writeFailed?.limit, 270000);
    await writeContextsBack(st, cfg, log);
    let lines = (await readFile(calls, 'utf8')).trim().split('\n');
    assert.equal(lines.length, 1, '同一 limit 在冷却期内不应再打 CLI');
    assert.ok(logs.length === 1, '失败日志只记一次');
    info.limit = 300000;
    await writeContextsBack(st, cfg, log);
    lines = (await readFile(calls, 'utf8')).trim().split('\n');
    assert.equal(lines.length, 2, 'limit 变了应立即重试');
    assert.equal(info.writeFailed.limit, 300000);
  } finally {
    if (prevBin === undefined) delete process.env.MAGPIE_BIN;
    else process.env.MAGPIE_BIN = prevBin;
  }
});

test('usage without route ids falls back to rid or full timestamps, never to rescan time', () => {
  const row = { provider: 'igrok', model: 'm', status: 400, err: USER_ERR };
  const earlier = '2026-01-01T00:00:00.100200300Z';
  const latest = '2026-01-01T00:01:00.100200300Z';
  const rows = [{ ...row, t: latest, rid: 'r' }, { ...row, t: earlier, rid: 'r' },
    { ...row, t: earlier }, { ...row, t: earlier }, { ...row, t: earlier.replace('300Z', '301Z') }];
  const state = {};
  assert.equal(learnContexts(rows, IDX, state), 1);
  assert.equal(state.contexts.igrok.m.samples, 3);
  const saved = JSON.stringify(state);
  assert.equal(learnContexts(rows, IDX, state), 0);
  assert.equal(JSON.stringify(state), saved);
  learnContexts([{ ...row, t: earlier, err: 'maximum context length is 8192 tokens' }], IDX, state);
  assert.equal(state.contexts.igrok.m.limit, 524288);
  assert.equal(state.contexts.igrok.m.updatedAt, Date.parse(latest));
});
