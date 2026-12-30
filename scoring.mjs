// Pure scoring: no network, no CLI, no timer. All times are milliseconds.
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const rampWeight = (base, top, steps, denom) => {
  const span = Math.max(0, top - base);
  return clamp(Math.round(base + span * clamp(steps / Math.max(1, denom), 0, 1)), 1, 1000);
};

export function quantile(samples, field, q) {
  const a = samples.filter(s => Number.isFinite(s[field]) && s[field] > 0 && s.w > 0).sort((a,b) => a[field]-b[field]);
  if (!a.length) return null;
  const total = a.reduce((n,s) => n+s.w,0);
  let sum = 0;
  for (const s of a) { sum += s.w; if (sum >= total*q) return s[field]; }
  return a.at(-1)[field];
}

function metricFactor(row, pool, field, minSamples, largerBetter = false) {
  const by = ['duration', 'endToEnd'].includes(field) ? 'completionProfile' : 'profile';
  let sum = 0, mass = 0, count = 0;
  const details = [];
  const profiles = new Set(pool.flatMap(r => r.samples.map(s => s[by])));
  for (const profile of profiles) {
    const groups = pool.map(r => ({r, samples:r.samples.filter(s => s[by] === profile && Number.isFinite(s[field]) && s[field] > 0)}));
    const comparable = groups.filter(g => g.samples.length >= minSamples);
    const own = groups.find(g => g.r === row);
    if (!own || own.samples.length < minSamples || comparable.length < 2) continue;
    const p50 = quantile(own.samples,field,0.5), tail = quantile(own.samples,field,largerBetter ? 0.1 : 0.9);
    const best50 = (largerBetter ? Math.max : Math.min)(...comparable.map(g => quantile(g.samples,field,0.5)));
    const bestTail = (largerBetter ? Math.max : Math.min)(...comparable.map(g => quantile(g.samples,field,largerBetter ? 0.1 : 0.9)));
    const factor = Math.sqrt(clamp(largerBetter ? p50/best50 : best50/p50,0.1,1) * clamp(largerBetter ? tail/bestTail : bestTail/tail,0.1,1));
    // Weight profiles by the group's workload, not the site's favorite easy requests.
    const w = groups.reduce((n,g)=>n+g.samples.reduce((n,s)=>n+s.w,0),0);
    sum += Math.log(factor)*w; mass += w; count += own.samples.length;
    details.push({profile,n:own.samples.length,p50,tail});
  }
  // Unknown speed is neutral-ish, never mislabeled as zero latency.
  return {factor:mass ? Math.exp(sum/mass) : 1, count, profiles:details};
}

export function actualShares(rows, group, index, samples) {
  const members = new Set(group.members), seen = new Set(), hits = [];
  for (const r of rows) {
    if (r.groupId !== group.cliId || r.initialChoice !== true || !r.initialMember) continue;
    const routeKey = r.route_id ?? `${r.t}|${r.provider}|${r.served}`;
    if (seen.has(routeKey)) continue;
    seen.add(routeKey);
    if (members.has(r.initialMember)) hits.push({ member: r.initialMember, t: r.t });
  }
  const last = hits.slice(-samples), counts = new Map();
  for (const hit of last) counts.set(hit.member, (counts.get(hit.member) ?? 0) + 1);
  return { total: last.length, counts, eligible: true };
}

function resolvePidLocal(name, index) {
  if (!name) return name;
  const raw = String(name);
  const base = raw.split("#", 1)[0];
  if (index.ids.has(raw)) return raw;
  if (index.ids.has(base)) return base;
  const mapped = index.alias.get(raw) ?? index.alias.get(base);
  if (mapped) return mapped;
  const hits = [...index.ids].filter(id => id.startsWith(base) && id !== base);
  return hits.length === 1 ? hits[0] : base;
}

const modelNameMatches = (attempt, row) => {
  const asked = String(attempt?.model ?? "");
  if (!asked) return true;
  const tail = (v) => String(v ?? "").split("/").pop();
  const wanted = [row?.served, row?.model].map(tail).filter(Boolean);
  return wanted.length === 0 || wanted.includes(tail(asked));
};

export function attachRouteSignals(rows, traces, index = { ids: new Set(), alias: new Map() }, weightedRefs = null) {
  const byId = new Map(traces.filter(r => r?.id !== undefined).map(r => [String(r.id), r]));
  return rows.map(r => {
    const trace = byId.get(String(r.route_id));
    if (!trace) return r;
    const result = { ...r };
    const attempts = Array.isArray(trace.tries) ? trace.tries : [];
    result.groupId = trace.group?.ref ?? (trace.group?.id ? `auto/${trace.group.id}` : null);
    const actualPid = resolvePidLocal(r.provider, index);
    const pidMatches = attempts.filter(t => resolvePidLocal(t.id, index) === actualPid);
    const statusMatches = pidMatches.filter(t => Number(t.status) === Number(r.status) && t.done !== false);
    const attempt = statusMatches.find(t => modelNameMatches(t, r))
      ?? statusMatches[0]
      ?? pidMatches.at(-1);
    if (attempt) {
      result.attempt_ms = attempt.ms ?? attempt.millis;
      result.attempt_ttft_ms = attempt.ttft;
      if (attempt.firstText !== undefined) result.first_text_ms = attempt.firstText;
      result.attempt_first_text_ms = attempt.firstText;
      result.attempt_sent = attempt.sent === true;
      result.attempt_net = attempt.net ?? null;
      result.attempt_slow_canceled = attempt.slowCanceled === true;
      result.attempt_status = Number(attempt.status);
      result.attempt_fail = attempt.fail ?? null;
      result.attempt_error = attempt.error ?? null;
      result.traceAttempts = attempts.length;
      result.routeChosenProvider = attempt.id;
      result.observedProvider = resolvePidLocal(attempt.id, index);
      result.traceTryMatched = Boolean(statusMatches.length && resolvePidLocal(attempt.id, index) === actualPid && modelNameMatches(attempt, r));
    } else {
      result.traceTryMatched = false;
    }
    if (attempts.length) {
      result.traceTries = attempts.map(t => ({
        id: t.id, model: t.model, status: t.status, ms: t.ms ?? t.millis,
        ttft: t.ttft, firstText: t.firstText, sent: t.sent === true,
        slowCanceled: t.slowCanceled === true, net: t.net ?? null,
        fail: t.fail, error: t.error, done: t.done, start: t.start,
      }));
    }
    // One route is one independent group choice. Later failovers and sticky
    // follow-up requests must not turn into extra feedback samples.
    const first = attempts[0];
    if (first) result.initialMember = `${resolvePidLocal(first.id, index)}/${first.model ?? r.model}`;
    const affinityMode = trace.affinity?.mode ?? trace.group?.affinity;
    const why = trace.affinity?.why;
    const keptWhy = why === "session" || why === "turn" || why === "cache" || why === "strict" || why === "member-turn";
    const sticky = trace.affinity === true
      || keptWhy
      || (trace.affinity?.kept === true && why !== "new-turn" && why !== "first" && why !== "off")
      || (why == null && trace.affinity?.within === true)
      || (why == null && affinityMode && affinityMode !== "off" && trace.affinity?.why !== "first");
    result.initialChoice = Boolean(result.groupId && (!weightedRefs || weightedRefs.has(result.groupId)) && result.initialMember && !sticky);
    result.routeEndToEndMs = trace.ms;
    result.routeEndToEndTtft = trace.ttft;
    return result;
  });
}

const tailStreak = (events, since, ok = true) => {
  if (!Array.isArray(events)) return 0;
  let streak = 0;
  for (const e of events) {
    if (since != null && Number(e?.t) < since) continue;
    if (Boolean(e?.ok) === ok) streak++;
    else streak = 0;
  }
  return streak;
};
const independentTailStreak = (events, since = null) => {
  if (!Array.isArray(events)) return 0;
  let streak = 0;
  for (const event of events) {
    if (since != null && Number(event?.t) < since) continue;
    if (event?.ok === false) streak = 0;
    else if (event?.ok === true && event?.independent !== false) streak++;
  }
  return streak;
};
const recentFailureBurst = (events, now, windowMs, threshold) => {
  if (!Array.isArray(events)) return false;
  let streak = 0;
  for (const event of events) {
    const at = Number(event?.t);
    if (event?.ok === false && Number.isFinite(at) && at <= now && now - at <= windowMs) {
      if (++streak >= threshold) return true;
    } else streak = 0;
  }
  return false;
};
const positiveInteger = (value, fallback) => {
  const number = typeof value === 'number' ? value
    : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  return Number.isFinite(number) && number > 0 ? Math.max(1, Math.floor(number)) : fallback;
};

export function scoreGroup(group, {usage, balances, credits, rates, expiring, cfg, shares, now = Date.now(), recoverySince = null, availability = null}) {
  const minSamples = cfg.metrics?.minSamples ?? 5;
  const health = {minSamples:5,minSuccessRate:0.75,failureStreak:2,streakWindowMinutes:60,recoverySuccesses:3,slowTtftMs:60000,slowTtftMinSamples:5,slowTtftStreak:2,slowCancelMs:60000,...cfg.health};
  const exploration = {
    enabled: cfg.exploration?.enabled !== false,
    minShare: clamp(finiteHealth(cfg.exploration?.minShare, 0.1), 0, 0.5),
    minChoices: positiveInteger(cfg.exploration?.minChoices, Number(cfg.warmupSuccesses ?? 3) || 3),
  };
  const failureStreak = positiveInteger(health.failureStreak, 2);
  const slowTtftMs = Math.max(1, finiteHealth(health.slowTtftMs, 60000));
  const slowTtftMinSamples = Math.max(1, Math.floor(finiteHealth(health.slowTtftMinSamples, 5)));
  const slowTtftStreakNeeded = Math.max(1, Math.floor(finiteHealth(health.slowTtftStreak, 2)));
  const recoverySuccesses = Math.max(1, Math.floor(Number(health.recoverySuccesses ?? 3)));
  const warmupSuccesses = Math.max(1, Math.floor(Number(cfg.warmupSuccesses ?? 3)));
  const streakWindowMs = Math.max(1, Number(health.streakWindowMinutes ?? 60)) * 60_000;
  const priorSamples = clamp(Number(cfg.priorSamples ?? 4), 0, 32);
  const balanceEpsilon = Math.max(0.0001, Number(cfg.balanceEpsilonUsd ?? 0.01));
  const usableBalanceFloor = Number.isFinite(Number(cfg.lowBalanceUsd)) ? Math.max(0, Number(cfg.lowBalanceUsd)) : 1;
  const minWeight = Math.max(1, Math.round(Number(cfg.minWeight ?? 8)));
  const probeWeight = clamp(Math.round(Number.isFinite(Number(cfg.probeWeight)) ? Number(cfg.probeWeight) : 2), 1, minWeight);
  const restingWeight = clamp(Math.round(Number.isFinite(Number(cfg.restingWeight)) ? Number(cfg.restingWeight) : 4), 1, minWeight);
  const rows = group.members.map(member => {
    const pid = member.split('/')[0];
    const s = usage.get(member) ?? {n:0,ok:0,calls:0,okCount:0,samples:[],failures:0};
    const availInfo = availability instanceof Map ? availability.get(member) : availability?.[member];
    const available = availInfo && typeof availInfo.available === 'boolean'
      ? availInfo.available : !group.unavailable?.has(member);
    const successStreak = Math.max(0, Number(s.successStreak ?? 0));
    const lastFailureAt = Number.isFinite(Number(s.lastFailureAt)) && Number(s.lastFailureAt) > 0 ? Number(s.lastFailureAt) : null;
    // Recovery/probing evidence is deliberately narrower than reliability:
    // sticky follow-up turns and failover hand-offs are real health evidence,
    // but they are not independent opportunities to promote a new member.
    const calls = Math.max(0, Number(s.calls ?? 0));
    const okCount = Math.max(0, Number(s.okCount ?? 0));
    const independentEvents = Array.isArray(s.independentEvents)
      ? s.independentEvents
      : (Array.isArray(s.events) ? s.events : []);
    const independentCalls = Math.max(0, Number.isFinite(Number(s.independentCalls))
      ? Number(s.independentCalls) : calls);
    const independentOkCount = Math.max(0, Number.isFinite(Number(s.independentOkCount))
      ? Number(s.independentOkCount) : okCount);
    const independentSuccessStreak = Math.max(0, Number.isFinite(Number(s.independentSuccessStreak))
      ? Number(s.independentSuccessStreak) : successStreak);
    const independentFailures = Math.max(0, Number.isFinite(Number(s.independentFailures))
      ? Number(s.independentFailures) : Number(s.failures ?? 0));
    // Recovery cutoff: only independent observations after this moment count
    // towards the consecutive successes needed after a restore.
    const recRaw = recoverySince instanceof Map ? recoverySince.get(member) : recoverySince?.[member];
    const rec = recRaw && typeof recRaw === 'object' ? recRaw : { since: recRaw, kind: 'recovered' };
    const sinceMs = Number.isFinite(Number(rec.since)) ? Number(rec.since) : null;
    const events = Array.isArray(s.events) ? s.events : null;
    const recoveryIndependentEvents = sinceMs != null
      ? independentEvents.filter(e => Number(e?.t) >= sinceMs)
      : independentEvents;
    const recoveryCalls = recoveryIndependentEvents.length;
    const recoveryIndependentSuccesses = recoveryIndependentEvents.filter(e => e?.ok === true).length;
    const recoverySuccessStreak = sinceMs != null
      ? independentTailStreak(events ?? recoveryIndependentEvents, sinceMs)
      : independentSuccessStreak;
    const recoveryFailing = sinceMs != null && events
      && tailStreak(events, sinceMs, false) >= failureStreak;
    // A failure burst older than streakWindowMinutes is stale evidence: the
    // windowed success rate still covers an ongoing problem, but one bad
    // minute (an egress blip) must not hold a recovered site at probe weight
    // for the whole window.
    const streakFresh = lastFailureAt === null || now - lastFailureAt <= streakWindowMs;
    // A fresh consecutive failure streak is actionable before the normal
    // sample floor; waiting for minSamples leaves new/returning sites at a
    // materially higher probe weight while they are already failing.
    const failingRate = (s.calls >= health.minSamples
      && s.ok/Math.max(s.n,1e-9) < health.minSuccessRate)
      || (s.failures >= failureStreak && streakFresh);
    const failing = sinceMs != null ? recoveryFailing : failingRate;
    // Consecutive successes prove the site is back without waiting for the
    // old failures to age out; after an availability restore only post-restore
    // successes can prove it.
    const recovered = recoverySuccessStreak >= recoverySuccesses;
    const pendingRecoverySuccess = sinceMs == null && !recovered
      && recentFailureBurst(events, now, streakWindowMs, failureStreak);
    const degradedByRate = (failing || pendingRecoverySuccess) && !recovered;
    const samples = s.samples ?? [];
    let ttftSamples = 0, slowTtftStreak = 0;
    for (const sample of samples) {
      if (sinceMs != null && Number.isFinite(sample?.t) && sample.t < sinceMs) continue;
      if (!(Number.isFinite(sample?.ttft) && sample.ttft > 0)) continue;
      ttftSamples++;
      if (sample.ttft >= slowTtftMs) slowTtftStreak++;
      else slowTtftStreak = 0;
    }
    const slowCanceled = Math.max(0, Number(s.slowCanceled ?? 0));
    const slowEvidence = slowTtftStreak + (slowCanceled > 0 ? 1 : 0);
    const slowTtft = ttftSamples >= slowTtftMinSamples && slowEvidence >= slowTtftStreakNeeded;
    const credit = credits?.get(pid) ?? null;
    const failureKind = s.lastFailureKind ?? null;
    let state;
    let reason;
    if (!available) {
      state = 'unavailable';
      reason = `unavailable:${availInfo?.reason || 'not-served'}`;
    } else if (slowTtft) {
      state = 'degraded'; reason = 'degraded:slow-ttft';
    } else if (sinceMs != null && rec.kind === 'new') {
      if (recoverySuccessStreak >= warmupSuccesses && !degradedByRate) { state = 'healthy'; reason = 'healthy'; }
      else if (degradedByRate) { state = 'degraded'; reason = failureKind ? `degraded:${failureKind}` : 'degraded:recovery-failure'; }
      else { state = 'probing'; reason = recoverySuccessStreak === 0 ? 'probing:new-member' : 'probing:ramp'; }
    } else if (sinceMs != null && recoverySuccessStreak < recoverySuccesses) {
      if (degradedByRate) { state = 'degraded'; reason = failureKind ? `degraded:${failureKind}` : 'degraded:recovery-failure'; }
      else { state = 'recovering'; reason = 'recovering:availability'; }
    } else if (degradedByRate) {
      if (recoverySuccessStreak > 0) { state = 'recovering'; reason = 'recovering:success-streak'; }
      else { state = 'degraded'; reason = failureKind ? `degraded:${failureKind}` : (failingRate && s.calls > 0 ? 'degraded:health' : 'degraded:failure-streak'); }
    } else if (failingRate) {
      // Recovered by success streak and healthy again.
      state = 'healthy'; reason = 'healthy';
    } else if (independentOkCount < warmupSuccesses) {
      if (independentCalls > independentOkCount) { state = 'recovering'; reason = 'recovering:low-success'; }
      else { state = 'probing'; reason = independentCalls === 0 ? 'probing:no-calls' : 'probing:ramp'; }
    } else {
      state = 'healthy'; reason = 'healthy';
    }
    const degraded = state === 'degraded';
    const evidence = {
      calls,
      successes: okCount,
      independentCalls,
      independentSuccesses: independentOkCount,
      independentFailures,
      independentSuccessStreak,
      recoveryCalls,
      recoverySuccesses: recoveryIndependentSuccesses,
      recoverySuccessStreak,
      failures: Math.max(0, Number(s.failures ?? 0)),
      lastFailureAt,
      recoverySince: sinceMs,
      recoveryKind: sinceMs != null ? rec.kind : null,
      availableReason: availInfo?.reason ?? null,
      lastFailureKind: failureKind,
      ttftSamples,
      slowTtftStreak,
      slowCanceled,
      slowTtftMs,
      slowTtft,
    };
    return {member,pid,n:s.n,ok:s.ok,calls,okCount,independentCalls,independentOkCount,independentFailures,
      independentSuccessStreak,recoveryCalls,recoveryIndependentSuccesses,samples,available,state,reason,evidence,
      degraded,degradedByRate,slowTtft,successStreak,recoverySuccessStreak,lastFailureAt,
      failures:Math.max(0,Number(s.failures??0)),balance:balances.get(pid)??null,credit,rate:rates.get(pid)??1};
  });
  // A small group prior keeps one lucky first success from jumping over mature members.
  const priorN = rows.reduce((n, r) => n + Math.max(0, Number(r.n) || 0), 0);
  const priorOK = rows.reduce((n, r) => n + Math.max(0, Number(r.ok) || 0), 0);
  const groupPrior = priorN > 0 ? clamp(priorOK / priorN, 0.05, 0.95) : 0.5;
  for (const r of rows) {
    r.succ = r.n + priorSamples > 0
      ? (r.ok + priorSamples * groupPrior) / (r.n + priorSamples)
      : groupPrior;
  }
  const usable = rows.filter(r => r.available);
  const healthy = usable.filter(r => r.state === 'healthy');
  const pool = healthy.length ? healthy : usable.filter(r => r.state !== 'degraded');
  const normal = new Set(healthy);
  // Only currently usable comparison members define the balance scale. Off or
  // failed sites must not distort it; several model aliases share one balance.
  const knownBalances = [...new Map(pool.filter(r => Number.isFinite(r.balance) && r.balance >= 0)
    .map(r => [r.pid, r])).values()];
  const balanceScale = clamp(Number(cfg.balanceScale ?? 0.25), 0, 1);
  const balanceMinFactor = clamp(Number(cfg.balanceMinFactor ?? 0.6), 0.1, 1);
  const balanceMaxFactor = Math.max(1, Number(cfg.balanceMaxFactor ?? 1.4));
  let balanceLogMean = null;
  if (knownBalances.length > 1) {
    balanceLogMean = knownBalances.reduce((sum, r) => sum + Math.log(Math.max(balanceEpsilon, r.balance)), 0) / knownBalances.length;
  }
  // USD 和 credits 是两套账本，不能在同一个对数均值里比较。只在“没有 USD 余额”的
  // 成员之间按 credits 相对比较，量纲统一后折算成等价的余额因子。
  const creditPool = pool.filter(r => r.balance === null && r.credit && Number.isFinite(r.credit.remaining));
  const knownCredits = [...new Map(creditPool.map(r => [r.pid, r])).values()];
  let creditLogMean = null;
  if (knownCredits.length > 1) {
    creditLogMean = knownCredits.reduce((sum, r) => sum + Math.log(Math.max(cfg.creditFloor ?? 0, r.credit.remaining - (cfg.creditFloor ?? 0)) + balanceEpsilon), 0) / knownCredits.length;
  }
  const runwayFloor = Math.max(0, Number(cfg.lowBalanceRunwayDays ?? 2));
  for (const r of rows) {
    const metrics = {};
    for (const f of ['ttft','firstText','duration','endToEnd','speed']) metrics[f] = metricFactor(r,pool,f,minSamples,f==='speed');
    const coefficients = {ttft:0.35,firstText:0.15,duration:0.2,endToEnd:0.15,speed:0.15,...cfg.metrics?.weights};
    const factors = Object.entries(metrics).filter(([f,m]) => m.count > 0 && coefficients[f] > 0);
    const denom = factors.reduce((n,[f])=>n+coefficients[f],0);
    const speedFactor = denom ? Math.exp(factors.reduce((n,[f,m])=>n+Math.log(m.factor)*coefficients[f],0)/denom) : 1;
    r.metrics = metrics;
    r.latFactor = speedFactor;
    r.p50 = quantile(r.samples,'ttft',0.5);
    r.p90 = quantile(r.samples,'ttft',0.9);
    r.durationP50 = quantile(r.samples,'duration',0.5);
    r.endToEndP50 = quantile(r.samples,'endToEnd',0.5);
    r.speedP50 = quantile(r.samples,'speed',0.5);
    // Success and measured response quality dominate; funds cannot rescue a bad site.
    r.qualityScore = Math.pow(succFinite(r.succ),cfg.exponents?.quality ?? 2)*speedFactor;
    r.balanceKnown = Number.isFinite(r.balance) && r.balance >= 0;
    r.creditRemaining = r.credit?.remaining ?? null;
    r.creditBurnPerDay = r.credit?.burnPerDay ?? null;
    r.creditRunwayDays = Number.isFinite(r.credit?.runwayDays) ? r.credit.runwayDays : null;
    // USD 不足或 credits runway 过短都要封顶：两套账本独立判断，不能互相覆盖。
    const usdLow = r.balanceKnown && r.balance < usableBalanceFloor;
    const creditLow = r.creditRemaining !== null && (
      (r.creditBurnPerDay > 0 && r.creditRunwayDays < runwayFloor)
      || r.creditRemaining <= (cfg.creditFloor ?? 0)
    );
    r.lowBalance = usdLow || creditLow;
    if (r.balanceKnown && balanceLogMean !== null) {
      r.balFactor = clamp(Math.exp((Math.log(Math.max(balanceEpsilon, r.balance)) - balanceLogMean) * balanceScale), balanceMinFactor, balanceMaxFactor);
    } else if (r.creditRemaining !== null && creditLogMean !== null) {
      const value = Math.max(cfg.creditFloor ?? 0, r.creditRemaining - (cfg.creditFloor ?? 0)) + balanceEpsilon;
      r.balFactor = clamp(Math.exp((Math.log(value) - creditLogMean) * balanceScale), balanceMinFactor, balanceMaxFactor);
      // runway 低于阈值直接压到低余额档，避免“同组都是高余额 credits 站”时相对因子救它。
      if (creditLow) r.balFactor = Math.min(r.balFactor, balanceMinFactor);
    } else {
      r.balFactor = 1;
    }
    r.priceFactor = r.rate >= 0 && Number.isFinite(r.rate) ? 1+0.15*clamp(1-r.rate,-1,1) : 1;
    const credit = (expiring ?? []).filter(e => e.providerId === r.pid && e.expiresAt > now && e.usd >= cfg.expiring.minUsd).sort((a,b)=>a.expiresAt-b.expiresAt)[0];
    r.boost = credit && (credit.expiresAt-now)/3600000 <= cfg.expiring.boostHours ? clamp(cfg.expiring.boost,1,1.2) : 1;
    const secondaryCap = clamp(Number(cfg.secondaryMax ?? 1.25), 1, 1.25);
    const financial = Math.pow(r.balFactor,cfg.exponents?.balance ?? 0.7);
    const secondary = clamp(financial*Math.pow(r.priceFactor,cfg.exponents?.price ?? 1)*r.boost,0.6,secondaryCap);
    r.score = r.qualityScore*secondary;
  }
  const best = Math.max(...pool.map(r=>r.score),1e-12);
  const high = clamp(Math.round(minWeight*cfg.maxRatio),1,1000);
  const warmupMaxRatio = Math.max(1, Number(cfg.warmupMaxRatio ?? 2));
  // 临时额度快用完（available < 该条目阈值 stopUsd 且未过期）→ 成员压到 minWeight。
  // 阈值优先用条目自带的 stopUsd（runOnce 按单次调用成本算的），回落到全局 stopUsd。
  // stopRouting: false 表示整个停调功能关闭（不暂停路由，也不再压权重）；stopUsd: 0 同。
  const stopUsd = cfg.expiring?.stopRouting === false ? 0 : Number(cfg.expiring?.stopUsd ?? 0);
  const depletedTemp = stopUsd > 0
    ? new Set((expiring ?? []).filter((e) => Number.isFinite(e.available) && e.available < (e.stopUsd ?? stopUsd) && e.expiresAt > now).map((e) => e.providerId))
    : null;
  for (const r of rows) {
    if (r.state === 'unavailable') r.weight = 1;
    else if (r.state === 'probing') {
      r.resting = true;
      const steps = r.evidence.recoverySince != null
        ? Math.min(r.recoverySuccessStreak ?? 0, warmupSuccesses)
        : Math.min(r.independentOkCount ?? 0, warmupSuccesses);
      r.weight = rampWeight(probeWeight, minWeight, steps, warmupSuccesses);
    } else if (r.state === 'recovering') {
      r.resting = true;
      const availabilityRecovery = r.evidence.recoverySince != null;
      const base = availabilityRecovery ? probeWeight : restingWeight;
      const steps = availabilityRecovery
        ? Math.min(r.recoverySuccessStreak ?? 0, recoverySuccesses)
        : Math.min(r.independentSuccessStreak ?? 0, recoverySuccesses);
      r.weight = rampWeight(base, minWeight, steps, recoverySuccesses);
    } else if (r.state === 'degraded') {
      r.resting = true;
      if (r.slowTtft && !r.degradedByRate) {
        r.weight = restingWeight;
      } else {
        const steps = Math.min(r.independentSuccessStreak ?? 0, recoverySuccesses);
        r.weight = rampWeight(restingWeight, minWeight, steps, recoverySuccesses);
        // Mirror magpie's own rest (1min, longer on repeats): a degraded site
        // with no success since its last failure only gets weight 1 until an
        // exponential probe interval (5,10,20,... capped) has elapsed, so an
        // unstable upstream is probed occasionally instead of retried at
        // restingWeight all day. Any success clears the backoff via steps>0.
        if (steps === 0 && r.lastFailureAt) {
          const baseMin=Math.max(0,Number(health.probeBackoffBaseMinutes ?? 5));
          const capMin=Math.max(baseMin,Number(health.probeBackoffCapMinutes ?? 60));
          const over=Math.max(0,(r.failures??0)-failureStreak);
          r.probeBackoffMinutes=Math.min(capMin,baseMin*Math.pow(2,over));
          if (now-r.lastFailureAt < r.probeBackoffMinutes*60_000) r.weight=1;
        }
      }
    } else {
      r.weight=clamp(Math.round(high*Math.pow(r.score/best,cfg.gamma)),minWeight,high);
      if (r.okCount < warmupSuccesses) r.weight=Math.min(r.weight,Math.round(minWeight*warmupMaxRatio));
    }
    // Low balance is a ceiling, never a promotion: a failed/untested member
    // keeps its probe weight while a healthy member is capped at minWeight.
    r.quotaCapped = r.lowBalance || Boolean(depletedTemp?.has(r.pid));
    if (r.quotaCapped) r.weight = Math.min(r.weight, minWeight);
    r.baseWeight = r.weight;
  }
  // Only independent, attributed initial selections can drive feedback. Count
  // only healthy members so resting probes do not inflate the denominator.
  const fb = cfg.feedback ?? {};
  const feedbackPool = healthy.filter(r => !r.quotaCapped);
  const feedbackTotal = feedbackPool.reduce((n,r)=>n+(shares?.counts?.get(r.member)??0),0);
  if (fb.enabled !== false && shares?.eligible && feedbackTotal >= (fb.minSamples??40) && feedbackPool.length > 1) {
    const totalW = feedbackPool.reduce((n,r)=>n+r.weight,0);
    for (const r of feedbackPool) {
      const actual=(shares.counts.get(r.member)??0)+0.5;
      const observed=actual/(feedbackTotal+0.5*feedbackPool.length);
      const target=r.weight/totalW;
      r.feedback=clamp(Math.pow(target/observed,fb.strength??0.4),0.8,1.25);
      r.weight=clamp(Math.round(r.weight*r.feedback),minWeight,high);
    }
    // Track the composite quality-and-balance target. Do not re-promote by
    // quality alone here: that would silently undo the balance protection.
  }
  // Reassert the evidence ceiling after feedback; correction is never allowed
  // to convert one lucky success into a fully warmed member.
  for (const r of rows) {
    if (r.quotaCapped) r.weight = Math.min(r.weight, r.baseWeight);
    if (r.independentOkCount > 0 && r.independentOkCount < warmupSuccesses) {
      r.weight = Math.min(r.weight, Math.round(minWeight * warmupMaxRatio));
    }
  }

  // Give new/recovered members a bounded share of natural independent
  // selections, and healthy expiring-quota members a bounded share before
  // expiry. Both are weight caps only: they never promote an unhealthy member
  // and never lower another healthy member below minWeight.
  const capHealthyCompetition = (targets, competitors, minShare, marker) => {
    if (!targets.length || !competitors.length || minShare <= 0) return;
    const targetSet = new Set(targets), competitorSet = new Set(competitors);
    const targetMass = targets.reduce((sum, r) => sum + Math.max(1, r.weight), 0);
    // Include every other routed member: unavailable weight=1 is not a hard
    // exclusion in Magpie and must remain in the denominator.
    const fixedMass = rows.filter(r => !targetSet.has(r) && !competitorSet.has(r))
      .reduce((sum, r) => sum + Math.max(1, r.weight), 0);
    const floorMass = competitors.length * minWeight;
    const maxCompetitorMass = targetMass * (1 - minShare) / minShare - fixedMass;
    if (maxCompetitorMass < floorMass) {
      for (const r of targets) r[`${marker}Limited`] = true;
      return;
    }
    const current = competitors.reduce((sum, r) => sum + Math.max(1, r.weight), 0);
    if (current <= maxCompetitorMass) return;
    const extra = Math.max(0, current - floorMass);
    const keepExtra = Math.max(0, maxCompetitorMass - floorMass);
    const scale = extra > 0 ? keepExtra / extra : 0;
    for (const r of competitors) {
      const extraWeight = Math.max(0, r.weight - minWeight);
      r.weight = clamp(Math.floor(minWeight + extraWeight * scale), minWeight, r.weight);
      r[`${marker}Capped`] = true;
    }
  };
  if (exploration.enabled && exploration.minShare > 0) {
    const pending = rows.filter(r => r.available
      && (r.state === 'probing' || r.state === 'recovering')
      && !r.quotaCapped
      && (r.evidence.recoverySince != null ? r.recoveryCalls : r.independentCalls) < exploration.minChoices);
    const healthyRows = rows.filter(r => r.available && r.state === 'healthy' && !r.quotaCapped);
    capHealthyCompetition(pending, healthyRows, exploration.minShare, 'exploration');
  }
  const priorityShare = clamp(finiteHealth(cfg.expiring?.priorityShare, 0), 0, 0.5);
  const expiringRows = rows.filter(r => r.available && r.state === 'healthy' && !r.quotaCapped
    && (expiring ?? []).some(e => e.providerId === r.pid && e.costKnown !== false && !e.depleted
      && e.expiresAt > now && e.usd >= cfg.expiring.minUsd
      && e.expiresAt - now <= Number(cfg.expiring.hardHours ?? 2) * 3600000));
  const otherHealthy = rows.filter(r => r.available && r.state === 'healthy' && !r.quotaCapped && !expiringRows.includes(r));
  capHealthyCompetition(expiringRows, otherHealthy, priorityShare, 'expiring');
  for (const r of rows) r.expiringPriority = expiringRows.includes(r);
  return rows;
}
const succFinite = x => Number.isFinite(x) ? clamp(x,0.005,1) : 0.5;
const finiteHealth = (value, fallback) => Number.isFinite(Number(value)) ? Number(value) : fallback;
