// Shared by Bun and the synchronous gateway sandbox. No filesystem or host APIs.
const RATE_LIMIT_REFUSAL_RE = /rate[-_.]?limit|retry[- ]after|try again later|(?:tokens?|requests?)\s*(?:per|a)\s*[- ]?\s*(?:second|minute|hour|day|week|month)|per[- ]?\s*(?:second|minute|hour|day|week|month)|\b(?:TPM|RPM)\b/i;
const CONTEXT_REFUSAL_RE = /context_length_exceeded|prompt is too long|input is too long|(exceeds?|exceeded|over|beyond)( the)?( model'?s?)?( maximum)? context|context (length|limit|window) (exceeded|is exceeded)|context (?:length|window) limit (?:is|exceeded)|context window (?:is )?exceeded|maximum context length|too many (input |prompt )?tokens|上下文(长度)?(超|过长)|上下文[^。\n]{0,20}(?:接近|达到|已达)[^。\n]{0,20}(?:上限|limit)|(?:超|过)(?:了)?(?:模型)?(?:最大)?上下文|input token count.*exceeds the maximum|maximum prompt length is \d|reduce the length of the messages|maximum allowed input length|longer than the model'?s context length|available context size|greater than the context length|prompt token count of [\d,]+ exceeds the limit|context window exceeds limit|exceeded model token limit|configured context size|prompt too long|prompt exceeds max length|context_window_exceeded|exceeded (max |maximum )?context length|range of input length should be|token limit exceeded|input tokens? (count )?(exceeds?|exceeded) (the )?(max(imum)? )?limit/i;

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
  return /(?:会话|session|conversation)[^。\n]{0,55}(?:上下文|context)[^。\n]{0,24}(?:接近|达到|已达|near|reached)/i.test(text)
    || /(?:\b(?:start|open|create) (?:a )?new (?:session|conversation)\b|新开.{0,5}会话|开始新会话)/i.test(text)
      && /\b\d+\s+(?:model\s+)?turns\b|\d+\s*轮|context|上下文/i.test(text);
}

// Unrecognized 429s remain reliability observations.
export function classifyRefusal(msg, status) {
  const text = String(msg ?? '');
  if (/\b(?:concurrent|concurrency|simultaneous)\b|并发/i.test(text) && status === 429) return 'concurrency';
  if (/\b(?:quota|credit|balance)\b.{0,48}\b(?:exhausted|insufficient|exceeded|depleted)\b|\binsufficient[_ ](?:quota|credits?|balance)\b|额度(?:不足|已耗尽)/i.test(text)) return 'quota';
  if (RATE_LIMIT_REFUSAL_RE.test(text)) return status === 429 ? 'rate' : 'unknown';
  if (sessionHint(text)) return 'session';
  if (CONTEXT_REFUSAL_RE.test(text)) return 'context';
  return 'unknown';
}

export function isContextRefusal(msg) {
  const text = String(msg ?? '');
  return !RATE_LIMIT_REFUSAL_RE.test(text) && CONTEXT_REFUSAL_RE.test(text);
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
