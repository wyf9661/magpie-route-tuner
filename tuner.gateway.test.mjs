import assert from 'node:assert/strict';
import test from 'node:test';
import { onProvider, onUsage } from './tuner.gateway.js';

// 用户那条真实 CAIC-Metapi 400
const ERR = "This model's maximum context length is 524288 tokens. However, you requested 383999 output tokens and your prompt contains at least 140290 input tokens, for a total of at least 524289 tokens.";
const CTX = { provider: { ID: 'caic-metapi', Name: 'CAIC-Metapi', Model: 'deepseek-v4.1-flash' } };

test('onUsage 学上限 → onProvider 发送前压顶', () => {
  onUsage({ status: 400, provider: 'caic-metapi', model: 'deepseek-v4.1-flash', err: ERR });
  const body = { model: 'deepseek-v4.1-flash', max_tokens: 383999, messages: [{ role: 'user', content: 'x'.repeat(140290 * 4) }] };
  const out = onProvider(body, CTX);
  assert.notEqual(out, undefined, '应返回压过的 body');
  assert.ok(out.max_tokens < 383999, `clamped got ${out.max_tokens}`);
  // 压后 input + margin + max_tokens 不超过学到的上限（估算误差留 64 余量）
  assert.ok(out.max_tokens + 140290 + 2048 <= 524288 + 64, `room overflow: ${out.max_tokens + 140290 + 2048}`);
});

test('onProvider 装得下不压（返回 undefined）', () => {
  const small = { model: 'deepseek-v4.1-flash', max_tokens: 1000, messages: [{ role: 'user', content: 'hi' }] };
  assert.equal(onProvider(small, CTX), undefined);
});

test('onProvider 未知 provider 不压', () => {
  const ctx = { provider: { ID: 'nobody', Model: 'deepseek-v4.1-flash' } };
  const body = { model: 'deepseek-v4.1-flash', max_tokens: 383999, messages: [{ role: 'user', content: 'x'.repeat(400) }] };
  assert.equal(onProvider(body, ctx), undefined);
});

test('onUsage k/m 后缀（jarvisai 270k）+ group/ 跳过', () => {
  onUsage({ status: 400, provider: 'jarvisai', model: 'gpt-6.1-sol', err: 'This conversation exceeds the context window (270k tokens per conversation).' });
  const ctx = { provider: { ID: 'jarvisai', Model: 'gpt-6.1-sol' } };
  const body = { model: 'gpt-6.1-sol', max_tokens: 300000, messages: [{ role: 'user', content: 'x'.repeat(1000) }] };
  const out = onProvider(body, ctx);
  assert.ok(out && out.max_tokens < 300000, `270k 应压顶，got ${out && out.max_tokens}`);
  // group/ 前缀不学
  onUsage({ status: 400, provider: 'x', model: 'group/abc', err: ERR });
  assert.equal(onProvider({ model: 'group/abc', max_tokens: 383999, messages: [{ role: 'user', content: 'x'.repeat(400) }] }, { provider: { ID: 'x', Model: 'group/abc' } }), undefined);
});

test('onProvider ctx.provider 是字符串也能接（兜底）', () => {
  onUsage({ status: 400, provider: 'strpid', model: 'm1', err: ERR });
  const out = onProvider({ model: 'm1', max_tokens: 383999, messages: [{ role: 'user', content: 'x'.repeat(140290 * 4) }] }, { provider: 'strpid' });
  assert.ok(out && out.max_tokens < 383999);
});