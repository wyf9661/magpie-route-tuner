// Shared by Bun and the synchronous gateway sandbox. No filesystem or host APIs.
const RATE_LIMIT_REFUSAL_RE = /rate[-_.]?limit|retry[- ]after|try again later|(?:tokens?|requests?)\s*(?:per|a)\s*[- ]?\s*(?:second|minute|hour|day|week|month)|per[- ]?\s*(?:second|minute|hour|day|week|month)|\b(?:TPM|RPM|RPH|RPD)\b|请求过于频繁|请求太多|请稍后再试/i;
const CONTEXT_REFUSAL_RE = /context_length_exceeded|prompt is too long|input is too long|(exceeds?|exceeded|over|beyond)( the)?( model'?s?)?( maximum)? context|context (length|limit|window) (exceeded|is exceeded)|context (?:length|window) limit (?:is|exceeded)|context window (?:is )?exceeded|maximum context length|too many (input |prompt )?tokens|上下文(长度)?(超|过长)|上下文[^。\n]{0,20}(?:接近|达到|已达)[^。\n]{0,20}(?:上限|limit)|(?:超|过)(?:了)?(?:模型)?(?:最大)?上下文|input token count.*exceeds the maximum|maximum prompt length is \d|reduce the length of the messages|maximum allowed input length|longer than the model'?s context length|available context size|greater than the context length|prompt token count of [\d,]+ exceeds the limit|context window exceeds limit|exceeded model token limit|configured context size|prompt too long|prompt exceeds max length|context_window_exceeded|exceeded (max |maximum )?context length|range of input length should be|token limit exceeded|input tokens? (count )?(exceeds?|exceeded) (the )?(max(imum)? )?limit/i;
const QUOTA_REFUSAL_RE = /\b(?:quota|credit|balance)\b.{0,48}\b(?:exhausted|insufficient|exceeded|depleted|reached)\b|\binsufficient[_ ](?:quota|credits?|balance)\b|\b(?:exceeded|reached|used up|out of)\b.{0,40}\b(?:quota|credits?|balance)\b|\bdaily (?:quota|limit)\b.{0,40}\b(?:exceeded|reached|exhausted)\b|\b(?:exceeded|reached).{0,24}\bdaily (?:quota|limit)\b|\bbalance\b.{0,16}\b(?:is )?too low\b|额度(?:不足|已耗尽|用完)|余额(?:不足|已耗尽|用完)|每日额度.{0,10}(?:用完|耗尽|不足)/i;
const MODEL_PAUSED_RE = /\bmodel[_ ]?paused\b|\bmodel\b[^\n]{0,80}\b(?:is |are )?(?:currently )?(?:paused|suspended|deactivated|temporarily unavailable)\b|\b(?:paused|suspended|deactivated) model\b|模型[^\n]{0,24}(?:已)?(?:暂停|停用|下线)/i;
const NO_MODEL_RE = /\bno (?:available )?(?:models?|channels?|endpoints?)\b|\bno (?:model|channel|endpoint)\b[^\n]{0,40}\b(?:available|found|configured)\b|\bmodel\b[^\n]{0,48}\b(?:not found|does not exist|not available|unavailable|unsupported)\b|\b(?:unknown|missing|unsupported) model\b|无可用渠道|没有可用(?:模型|渠道)|模型(?:不存在|不可用|未找到|不支持)/i;
const PROTOCOL_REFUSAL_RE = /\b(?:unsupported|invalid|unknown|bad) (?:protocol|endpoint|api (?:format|version)|content[- ]type|wire format)\b|\bprotocol (?:error|mismatch|not supported)\b|\bnot supported (?:for|by) (?:this )?(?:endpoint|protocol|api)\b|\bresponse_format\b[^\n]{0,30}\bnot supported\b|协议[^\n]{0,12}(?:错误|不支持)|端点[^\n]{0,12}不支持/i;
const POLICY_REFUSAL_RE = /\b(?:content[_ ]?policy|usage[_ ]?policy|policy violation|violates? (?:the )?policy|safety (?:filter|policy|system)|moderation|content[_ ]?filter|filtered (?:by|due to)|response was filtered|blocked by (?:safety|policy)|sensitive content|refused by (?:safety|policy))\b|内容(?:政策|审核|过滤|违规)|敏感内容|拒绝回答/i;
const SHAPE_REFUSAL_RE = /\binvalid[_ ]request(?:_error)?\b|\binvalid (?:parameter|parameter value|argument|field|type|value|schema)\b|\bmissing required\b|\brequired (?:field|parameter)\b|\b(?:schema|validation) (?:error|failed|failure)\b|\bmalformed (?:request|json|body)\b|\bjson (?:parse|decode|syntax)\b|\bunexpected (?:field|parameter|property)\b|\bunknown (?:field|parameter)\b|\bunsupported (?:parameter|field)\b|\bmust be (?:a|an|one of)\b|\brequest (?:body|shape|payload)\b[^\n]{0,24}\b(?:invalid|malformed|missing|required)\b|参数[^\n]{0,12}(?:错误|无效|缺失)|请求(?:体|格式)[^\n]{0,12}(?:错误|无效|缺少)/i;

function scaledNumber(raw, suffix) {
  const cleaned = String(raw ?? '').replace(/,/g, '');
  if (!/^\d+(?:\.\d+)?$/.test(cleaned)) return 0;
  let n = Number(cleaned);
  if (!Number.isFinite(n)) return 0;
  const unit = String(suffix ?? '').toLowerCase();
  if (unit === 'k') n *= 1000;
  else if (unit === 'm') n *= 1_000_000;
  return Math.round(n);
}

const NUMBER = '(\\d[\\d,]*(?:\\.\\d+)?)';

function boundWindow(text) {
  const promptTooLong = text.match(new RegExp(`prompt is too long:\\s*[\\d,]+\\s*tokens?\\s*>\\s*${NUMBER}\\s*([kKmM](?![a-zA-Z]))?(?:\\s*maximum)?`, 'i'));
  const patterns = [
    new RegExp(`maximum context length is\\s*${NUMBER}\\s*([kKmM](?![a-zA-Z]))?(?![a-zA-Z])`, 'i'),
    new RegExp(`maximum (?:allowed )?(?:input|prompt)?\\s*(?:context )?length (?:is\\s*)?${NUMBER}\\s*([kKmM](?![a-zA-Z]))?(?![a-zA-Z])`, 'i'),
    new RegExp(`context (?:length|window) (?:is|limit(?: is)?)\\s*${NUMBER}\\s*([kKmM](?![a-zA-Z]))?(?![a-zA-Z])`, 'i'),
    new RegExp(`context window\\s*\\(\\s*${NUMBER}\\s*([kKmM](?![a-zA-Z]))?\\s*tokens?`, 'i'),
    new RegExp(`maximum (?:input |prompt )?tokens?\\s*(?:is|:|of)?\\s*${NUMBER}\\s*([kKmM](?![a-zA-Z]))?(?![a-zA-Z])`, 'i'),
  ];
  const m = promptTooLong || patterns.map((re) => text.match(re)).find(Boolean);
  return m ? scaledNumber(m[1], m[2]) : 0;
}

export function parseContextRefusal(msg) {
  const text = String(msg ?? '');
  if (!text || RATE_LIMIT_REFUSAL_RE.test(text) || !CONTEXT_REFUSAL_RE.test(text)) return null;
  if (sessionHint(text)) return null;
  const anthro = text.match(new RegExp(`input length and .{0,3}max_tokens.{0,3} exceed context limit:\\s*${NUMBER}\\s*\\+\\s*${NUMBER}\\s*>\\s*${NUMBER}`, 'i'));
  if (anthro) return { window: scaledNumber(anthro[3]), prompt: scaledNumber(anthro[1]) };
  // A refusal that says how far the prompt went past the window reports the
  // delta and the used count, not the model's capacity. Never learn those.
  if (/\bexceed(?:s|ed)?\b[^.\n]{0,80}\bby\s+[\d,]+\s*(?:tokens?)?\b/i.test(text)) return null;
  let window = boundWindow(text);
  if (!window && !/\b(?:output|completion)\s+tokens?\b/i.test(text)) {
    const tokensMaximum = text.match(new RegExp(`\\b${NUMBER}\\s*\\s*([kKmM](?![a-zA-Z]))?\\s*tokens?\\s*maximum\\b`, 'i'));
    if (tokensMaximum) window = scaledNumber(tokensMaximum[1], tokensMaximum[2]);
  }
  let prompt = null;
  const p = text.match(/(?:your prompt contains at least|prompt token count of)\s*([\d,]+)/i)
    || text.match(/prompt is too long:\s*([\d,]+)/i)
    || text.match(/\((\d+) in the messages,/i);
  if (p) prompt = scaledNumber(p[1], '');
  return window > 0 ? { window, prompt } : null;
}

function sessionHint(text) {
  const turnLimit = /(?:\b(?:session|conversation|dialogue)\b[^\n]{0,60}\b(?:model\s+)?(?:turn|message|round)s?\b[^\n]{0,40}\b(?:limit|reached|exceeded|maximum|max|cap)\b|\b(?:reached|exceeded|maximum|max(?:imum)?)\b[^\n]{0,40}\b(?:model\s+)?(?:turn|round)s?\b|\b\d+\s+(?:model\s+)?turns?\b[^\n]{0,30}\b(?:limit|reached|exceeded|maximum|max|cap)\b|(?:会话|对话|轮次|轮数)[^。\n]{0,24}(?:上限|达到|超过|已达|限制)|(?:达到|超过|已回复|上限)[^。\n]{0,16}(?:\d+\s*轮|轮数|轮次))/i;
  return /(?:会话|session|conversation)[^。\n]{0,55}(?:上下文|context)[^。\n]{0,24}(?:接近|达到|已达|near|reached)/i.test(text)
    || turnLimit.test(text)
    || /(?:\b(?:start|open|create) (?:a )?new (?:session|conversation)\b|新开.{0,5}会话|开始新会话)/i.test(text)
      && /\b\d+\s+(?:model\s+)?turns\b|\d+\s*轮|context|上下文/i.test(text);
}

// Unrecognized 400/429s remain reliability observations. Only refusals with a
// clearly non-site scope are classified away from site reliability.
export function classifyRefusal(msg, status) {
  const text = String(msg ?? '');
  if (/\b(?:concurrent|concurrency|simultaneous)\b|并发/i.test(text) && status === 429) return 'concurrency';
  if (QUOTA_REFUSAL_RE.test(text)) return 'quota';
  if (RATE_LIMIT_REFUSAL_RE.test(text)) return 'rate';
  if (sessionHint(text)) return 'session';
  if (CONTEXT_REFUSAL_RE.test(text)) return 'context';
  if (MODEL_PAUSED_RE.test(text)) return 'model-paused';
  if (NO_MODEL_RE.test(text)) return 'no-model';
  if (PROTOCOL_REFUSAL_RE.test(text)) return 'protocol';
  if (POLICY_REFUSAL_RE.test(text)) return 'policy';
  if (SHAPE_REFUSAL_RE.test(text)) return 'shape';
  return 'unknown';
}

export function isContextRefusal(msg) {
  const text = String(msg ?? '');
  return !RATE_LIMIT_REFUSAL_RE.test(text) && !sessionHint(text) && CONTEXT_REFUSAL_RE.test(text);
}

// Include tools, calls and instructions. Charge images once, not by base64 size.
export function estimateInputTokens(body) {
  let cjk = 0, other = 0;
  const count = (s) => {
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if ((c >= 0x2e80 && c <= 0x9fff) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xff00 && c <= 0xffef)
        || (c >= 0x3000 && c <= 0x303f) || (c >= 0x3040 && c <= 0x30ff) || (c >= 0xac00 && c <= 0xd7af)) cjk++;
      else other++;
    }
  };
  const walk = (v, depth) => {
    if (v === null || v === undefined || depth > 14) return;
    if (typeof v === 'string') {
      if (v.startsWith('data:')) other += 4800 * 4;
      else count(v);
      return;
    }
    if (typeof v === 'number' || typeof v === 'boolean') { other += 1; return; }
    if (Array.isArray(v)) { other += 1; for (const x of v) walk(x, depth + 1); return; }
    if (typeof v === 'object') {
      const t = v.type;
      if (t === 'image' || t === 'image_url' || t === 'input_image' || t === 'image_url_delta') { other += 4800 * 4; return; }
      if (typeof v.url === 'string' && v.url.startsWith('data:')) { other += 4800 * 4; return; }
      for (const k of Object.keys(v)) { other += 1; walk(v[k], depth + 1); }
    }
  };
  walk(body, 0);
  return Math.ceil(cjk + other / 3.6);
}

export function contextPolicy(options = {}) {
  const integer = (n, min, fallback) => Number.isSafeInteger(n) && n >= min ? n : fallback;
  return {
    enabled: options.enabled !== false,
    learn: options.learn !== false,
    enforce: options.enforce !== false,
    marginTokens: integer(options.marginTokens, 0, 2048),
    minReplyTokens: integer(options.minReplyTokens, 1, 1024),
  };
}

const OUTPUT_FIELDS = ['max_tokens', 'max_completion_tokens', 'max_output_tokens'];

// Never invent an output field or increase a client's budget. Estimate once per attempt.
export function clampContext(body, limit, policy = {}) {
  if (!body || typeof body !== 'object' || !(limit > 0)) return null;
  const { enabled, enforce, marginTokens, minReplyTokens } = contextPolicy(policy);
  if (!enabled || !enforce) return null;
  const fields = OUTPUT_FIELDS.filter((k) => Number.isFinite(Number(body[k])) && Number(body[k]) > 0);
  if (!fields.length) return null;
  const est = estimateInputTokens(body);
  const margin = Math.max(marginTokens, Math.ceil(est * 0.08));
  const room = Math.floor(limit - est - margin);
  const cap = Math.max(minReplyTokens, room);
  const field = fields.reduce((a, b) => Number(body[a]) > Number(body[b]) ? a : b);
  const asked = Number(body[field]);
  const out = asked > cap ? { ...body } : body;
  for (const k of fields) if (Number(body[k]) > cap) out[k] = cap;
  return { out, field, asked, est, room };
}
