import assert from 'node:assert/strict';
import test from 'node:test';
import { onProvider, onUsage } from './tuner.gateway.js';

// 用户那条真实 CAIC-Metapi 400
const ERR = "This model's maximum context length is 524288 tokens. However, you requested 383999 output tokens and your prompt contains at least 140290 input tokens, for a total of at least 524289 tokens.";
const CTX = { provider: { ID: 'caic-metapi', Name: 'CAIC-Metapi', Model: 'deepseek-v4.1-flash' } };

test.beforeEach(() => {
  onUsage({ status: 400, provider: 'caic-metapi', model: 'deepseek-v4.1-flash', err: ERR });
});

test('onUsage 学上限 → onProvider 发送前压顶', async () => {
  const body = { model: 'deepseek-v4.1-flash', max_tokens: 383999, messages: [{ role: 'user', content: 'x'.repeat(140290 * 4) }] };
  const out = await onProvider(body, CTX);
  assert.notEqual(out, undefined, '应返回压过的 body');
  assert.ok(out.max_tokens < 383999, `clamped got ${out.max_tokens}`);
  // 压后 input + margin + max_tokens 不超过学到的上限（估算误差留 64 余量）
  assert.ok(out.max_tokens + 140290 + 2048 <= 524288 + 64, `room overflow: ${out.max_tokens + 140290 + 2048}`);
});

test('onProvider 装得下不压（返回 undefined）', async () => {
  const small = { model: 'deepseek-v4.1-flash', max_tokens: 1000, messages: [{ role: 'user', content: 'hi' }] };
  assert.equal(await onProvider(small, CTX), undefined);
});

test('onProvider 未知 provider 不压', async () => {
  const ctx = { provider: { ID: 'nobody', Model: 'deepseek-v4.1-flash' } };
  const body = { model: 'deepseek-v4.1-flash', max_tokens: 383999, messages: [{ role: 'user', content: 'x'.repeat(400) }] };
  assert.equal(await onProvider(body, ctx), undefined);
});

test('大输入按比例留余量（8%），以防估算低估', async () => {
  const body = { model: 'deepseek-v4.1-flash', max_tokens: 384000, messages: [{ role: 'user', content: 'x'.repeat(140000 * 4) }] };
  const ctx = { provider: { ID: 'caic-metapi', Model: 'deepseek-v4.1-flash' } };
  const out = await onProvider(body, ctx);
  assert.ok(out && out.max_tokens < 384000, 'should clamp');
  assert.ok(out.max_tokens <= 524288 - 140000 - 7000 + 2, `8% margin, got ${out.max_tokens}`);
});

test('09:26 真实 400 回归：est 314590 对实际 330321，压完必须留够余量', async () => {
  // 实测：4 字符/token 估出 314590，上游实际 330321（1.05×）；5% 余量被吃光，
  // 压到 193968 后 330321+193968=524289 超 1 token → 400。
  // 现在：除数 3.6 + 余量 8% → est ≈ 349544，room ≈ 524288-349544-27964 = 146780，
  // 实际 330321 + 146780 = 477101 < 524288 ✓（留 47k 安全边）。
  const tools = Array.from({ length: 20 }, (_, i) => ({
    type: 'function', function: { name: `t${i}`, description: 'd'.repeat(1000), parameters: { type: 'object', properties: { a: { type: 'string', description: 'x'.repeat(500) } } } },
  }));
  // 构造一个真实规模的请求：旧估算器会得出 ≈314590 输入
  const body = { model: 'deepseek-v4.1-flash', max_tokens: 384000, tools,
    messages: [{ role: 'user', content: 'x'.repeat(1_132_000) }] };
  const ctx = { provider: { ID: 'caic-metapi', Model: 'deepseek-v4.1-flash' } };
  const out = await onProvider(body, ctx);
  assert.ok(out && out.max_tokens < 384000, 'should clamp');
  const actualInput = 330321; // 上游报的真实值
  assert.ok(actualInput + out.max_tokens <= 524288, `压后总和 ${actualInput + out.max_tokens} 必须 <= 524288`);
});

test('tools 定义与 tool_calls 参数计入输入估算（2026-12-22 漏数致 400）', async () => {
  // pi 的请求带 ~40KB tools（≈10k tokens）+ 大 tool 参数；旧估算器只数
  // messages.content，140k 输入估成 133k → 判“装得下”不压顶 → 上游 400
  const tools = Array.from({ length: 20 }, (_, i) => ({
    type: 'function',
    function: { name: `tool_${i}`, description: 'd'.repeat(1000), parameters: { type: 'object', properties: { a: { type: 'string', description: 'x'.repeat(500) } } } },
  }));
  const body = {
    model: 'deepseek-v4.1-flash',
    max_tokens: 383999,
    messages: [
      { role: 'user', content: 'x'.repeat(200000) },
      { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command: 'y'.repeat(160000) }) } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'z'.repeat(160000) },
    ],
    tools,
  };
  const ctx = { provider: { ID: 'caic-metapi', Model: 'deepseek-v4.1-flash' } };
  const out = await onProvider(body, ctx);
  assert.ok(out && out.max_tokens < 383999, `tools/tool_calls 必须计入估算，got ${out && out.max_tokens}`);
  // 旧估算器会得出 （200k+160k+160k+40k)/4 ≈ 140k → room ≈ 377k < 383999 也会压… 用真漏洞场景：
  // 只靠 messages.content 估算时，tools 的 40k 字不计 → 少 ~10k tokens
  const withTools = {
    model: 'deepseek-v4.1-flash', max_tokens: 383999,
    messages: [{ role: 'user', content: 'x'.repeat(4 * 130000) }],
    tools,
  };
  const out2 = await onProvider(withTools, ctx);
  assert.ok(out2 && out2.max_tokens < 383999, `只有 tools 是大头时也必须压，got ${out2 && out2.max_tokens}`);
});

test('onUsage k/m 后缀（jarvisai 270k）+ group/ 跳过', async () => {
  onUsage({ status: 400, provider: 'jarvisai', model: 'gpt-6.1-sol', err: 'This conversation exceeds the context window (270k tokens per conversation).' });
  const ctx = { provider: { ID: 'jarvisai', Model: 'gpt-6.1-sol' } };
  const body = { model: 'gpt-6.1-sol', max_tokens: 300000, messages: [{ role: 'user', content: 'x'.repeat(1000) }] };
  const out = await onProvider(body, ctx);
  assert.ok(out && out.max_tokens < 300000, `270k 应压顶，got ${out && out.max_tokens}`);
  // group/ 前缀不学
  onUsage({ status: 400, provider: 'x', model: 'group/abc', err: ERR });
  assert.equal(await onProvider({ model: 'group/abc', max_tokens: 383999, messages: [{ role: 'user', content: 'x'.repeat(400) }] }, { provider: { ID: 'x', Model: 'group/abc' } }), undefined);
});

test('onProvider ctx.provider 是字符串也能接（兜底）', async () => {
  onUsage({ status: 400, provider: 'strpid', model: 'm1', err: ERR });
  const out = await onProvider({ model: 'm1', max_tokens: 383999, messages: [{ role: 'user', content: 'x'.repeat(140290 * 4) }] }, { provider: 'strpid' });
  assert.ok(out && out.max_tokens < 383999);
});

test('the shipped limits stub is usable without a generated snapshot', async () => {
  const { onProvider: fresh } = await import('./tuner.gateway.js?fresh');
  assert.equal(fresh({ model: 'm', max_output_tokens: 999999 }, { provider: 'unknown' }), undefined);
});

test('Responses and Chat use the same output budget in both hooks', async () => {
  const { enforceContextBody } = await import('./tuner-core.mjs');
  const ctx = { provider: { ID: 'site', Model: 'm' } };
  const state = { contexts: { site: { m: { limit: 524288 } } } };
  onUsage({ status: 400, provider: 'site', served: 'm', err: ERR });
  for (const field of ['max_output_tokens', 'max_tokens', 'max_completion_tokens']) {
    const body = { model: 'm', input: 'x'.repeat(300000), tools: [{ description: 'd'.repeat(200000) }], [field]: 400000 };
    const direct = enforceContextBody(body, 'site', 'm', state, {});
    const attempt = onProvider(body, ctx);
    assert.ok(attempt && attempt[field] < 400000, field);
    assert.deepEqual(direct, attempt);
    assert.equal(body[field], 400000);
    assert.equal(onProvider(attempt, ctx), undefined);
    assert.deepEqual(Object.keys(attempt), Object.keys(body));
  }
});
