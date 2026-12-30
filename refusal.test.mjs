import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyRefusal, parseContextRefusal, isContextRefusal } from './context-policy.mjs';
import { __test } from './tuner-core.mjs';

const index = { ids: new Set(['a']), alias: new Map() };
const at = () => new Date(Date.now() - 1000).toISOString();
const failure = (err, status = 400) => ({ t: at(), provider: 'a', model: 'm', status, err });
const statsFor = rows => __test.usageStats(rows, index, 24, Date.now()).get('a/m');

test('Keyruo 105 turns and Pirten 100 turns are session limits, never context windows', () => {
  const errors = [
    'Keyruo: Current session reached 105 model turns. Start a new conversation to continue.',
    'This conversation has reached 100 model turns. Please start a new session.',
    '当前会话已回复 100 轮，达到上限，请开始新会话',
    'Current session reached 105 model turns (context window 250K). Start a new conversation.',
  ];
  for (const err of errors) {
    assert.equal(classifyRefusal(err, 400), 'session', err);
    assert.equal(parseContextRefusal(err), null, err);
    assert.equal(isContextRefusal(err), false, err);
  }
});

test('per-minute and daily windows are negative cases for session/context classification', () => {
  const cases = [
    ['Rate limit reached: 105 turns per minute', 'rate'],
    ['You have exceeded the 250,000 tokens per minute limit', 'rate'],
    ['requests per day (RPD): limit 10000 reached', 'rate'],
    ['Daily quota exceeded; resets at 00:00 UTC', 'quota'],
    ['insufficient_quota: account credits exhausted', 'quota'],
  ];
  for (const [err, kind] of cases) {
    assert.equal(classifyRefusal(err, kind === 'quota' ? 400 : 429), kind, err);
    assert.equal(parseContextRefusal(err), null, err);
    assert.equal(isContextRefusal(err), false, err);
  }
  // Used count alone is not a declared quota/limit window.
  assert.notEqual(classifyRefusal('今日消费 100 次', 400), 'quota');
  assert.notEqual(classifyRefusal('今日消费 100 次', 400), 'session');
  assert.equal(classifyRefusal('今日消费 100 次', 400), 'unknown');
});

test('broader session/quota/rate wording stays scoped without catching unknown 400s', () => {
  const cases = [
    ['Maximum 105 model turns reached for this conversation', 'session'],
    ['当前会话已回复 100 轮', 'session'],
    ['You exceeded your current quota, please check your plan and billing details.', 'quota'],
    ['账户余额不足，请充值后重试', 'quota'],
    ['Rate limit exceeded; retry after 5s', 'rate'],
    ['请求过于频繁，请稍后再试', 'rate'],
  ];
  for (const [err, kind] of cases) {
    assert.equal(classifyRefusal(err, kind === 'rate' ? 429 : 400), kind, err);
    assert.equal(parseContextRefusal(err), null, err);
    assert.equal(isContextRefusal(err), false, err);
  }
  assert.equal(classifyRefusal('Maximum 105 model turns per minute', 429), 'rate');
  assert.equal(classifyRefusal('Too many requests', 429), 'unknown');
  assert.equal(classifyRefusal('Something changed upstream but no diagnostics', 400), 'unknown');
});

test('shape, protocol and policy 400s are explicit non-site refusals', () => {
  assert.equal(classifyRefusal('invalid_request_error: messages[0].content must be a string', 400), 'shape');
  assert.equal(classifyRefusal('Unsupported protocol: /v1/responses is not supported by this endpoint', 400), 'protocol');
  assert.equal(classifyRefusal('The response was filtered by content policy', 400), 'policy');
  assert.equal(classifyRefusal('Blocked by safety policy', 400), 'policy');
});

test('generic, model-paused and no-model 400s are attributed but remain reliability failures', () => {
  const generic = 'Bad request: some unexpected upstream condition';
  assert.equal(classifyRefusal(generic, 400), 'unknown');
  assert.equal(classifyRefusal('The model deepseek-v4.1-flash is currently paused for this provider', 400), 'model-paused');
  assert.equal(classifyRefusal('No available channel for model deepseek-v4.1-flash', 400), 'no-model');
  const s = statsFor([
    failure(generic),
    failure('The model deepseek-v4.1-flash is currently paused for this provider'),
    failure('No available channel for model deepseek-v4.1-flash'),
  ]);
  assert.equal(s.calls, 3);
  assert.equal(s.failures, 3);
  assert.equal(s.lastFailureKind, 'no-model');
});

test('session, context, quota, rate, shape, protocol and policy refusals do not degrade site reliability', () => {
  const ignored = [
    failure('Current session reached 105 model turns. Start a new conversation to continue.'),
    failure('This model\'s maximum context length is 128000 tokens'),
    failure('Daily quota exceeded; resets at 00:00 UTC'),
    failure('Rate limit reached: 105 turns per minute', 429),
    failure('invalid_request_error: messages[0].content must be a string'),
    failure('Unsupported protocol: /v1/responses is not supported by this endpoint'),
    failure('The response was filtered by content policy'),
  ];
  assert.equal(statsFor(ignored), undefined);
});

test('OmniAi-style missing model attribution is explicit while unknown 400 stays an error', () => {
  const noModel = failure('OmniAi: no available channel for this model');
  assert.equal(classifyRefusal(noModel.err, 400), 'no-model');
  const s = statsFor([noModel]);
  assert.equal(s.calls, 1);
  assert.equal(s.failures, 1);
  assert.equal(s.lastFailureKind, 'no-model');
});
