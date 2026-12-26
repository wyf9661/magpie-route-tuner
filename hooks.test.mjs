import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Use an isolated install: hooks publish a module next to their entry point.
const copy = (root, name) => copyFile(new URL(name, import.meta.url), join(root, name));
async function install(t, config) {
  const root = await mkdtemp(join(tmpdir(), 'rt-hooks-'));
  const dir = join(root, 'route-tuner');
  await mkdir(dir);
  const previous = { ...process.env };
  t.after(async () => {
    for (const key of ['MAGPIE_BIN', 'MAGPIE_CONFIG_DIR']) {
      if (previous[key] == null) delete process.env[key]; else process.env[key] = previous[key];
    }
    await rm(root, { recursive: true, force: true });
  });
  process.env.MAGPIE_CONFIG_DIR = root;
  process.env.MAGPIE_BIN = '/bin/true';
  const save = cfg => writeFile(join(dir, 'config.json'), JSON.stringify(cfg));
  await save(config);
  const stateFile = join(dir, 'state.json');
  const state = { contexts: { a: { m: { limit: 8192, updatedAt: Date.now() } } } };
  await writeFile(stateFile, JSON.stringify(state));
  for (const name of ['package.json', 'tuner.hooks.js', 'tuner-core.mjs', 'scoring.mjs', 'log-window.mjs',
    'tuner.gateway.js', 'context-policy.mjs', 'tuner-limits.mjs']) await copy(root, name);
  const original = { setInterval, setTimeout };
  let hooks, tick;
  try {
    const ready = new Promise(resolve => {
      globalThis.setInterval = () => ({});
      globalThis.setTimeout = (fn, delay, ...args) => {
        if (delay !== 45000) return original.setTimeout(fn, delay, ...args);
        resolve(fn);
        return {};
      };
    });
    hooks = await import(pathToFileURL(join(root, 'tuner.hooks.js')).href);
    tick = await ready;
  } finally { Object.assign(globalThis, original); }
  let generation = 0;
  const reload = async () => {
    const dest = join(root, String(++generation));
    await mkdir(dest);
    for (const name of ['tuner.gateway.js', 'context-policy.mjs', 'tuner-limits.mjs']) {
      await copyFile(join(root, name), join(dest, name));
    }
    return import(pathToFileURL(join(dest, 'tuner.gateway.js')).href);
  };
  return { root, stateFile, hooks, tick, reload, save };
}

const body = { model: 'a/m', input: 'text', max_output_tokens: 9000 };
const ctx = { provider: { ID: 'a', Model: 'm' } };
const refusal = { provider: 'a', served: 'm', status: 400, err: 'maximum context length is 32768 tokens' };

test('context switches propagate to the compiled middleware, even without usage or learning', async t => {
  const { save, hooks, tick, reload } = await install(t, { enabled: true, contexts: { enforce: false } });
  const off = await reload();
  assert.equal(hooks.onRequest(body), undefined);
  off.onUsage(refusal);
  assert.equal(off.onProvider({ ...body, max_output_tokens: 50000 }, ctx), undefined);
  await save({ enabled: true, contexts: { learn: false, marginTokens: 4000 } });
  await tick();
  const on = await reload();
  on.onUsage(refusal);
  const direct = hooks.onRequest(body);
  assert.ok(direct.max_output_tokens <= 4192);
  assert.deepEqual(on.onProvider(body, ctx), direct);
  await save({ enabled: true, contexts: { enabled: false } });
  await tick();
  assert.equal(hooks.onRequest(body), undefined);
  assert.equal((await reload()).onProvider(body, ctx), undefined);
});

test('replaying usage counts distinct requests per model, ages evidence and preserves retry state', async t => {
  const { root, tick, stateFile, reload } = await install(t, { enabled: true });
  const now = Date.now();
  const iso = delta => new Date(now - delta).toISOString();
  const usage = join(root, 'usage.jsonl');
  const saveRows = rows => writeFile(usage, rows.map(r => JSON.stringify(r)).join('\n'));
  const state = async () => JSON.parse(await readFile(stateFile, 'utf8'));
  const failure = { limit: 32768, at: now };
  const initial = await state();
  Object.assign(initial.contexts.a.m, { limit: 32768, samples: 47928, writeFailed: failure });
  await writeFile(stateFile, JSON.stringify(initial));
  const latest = { ...refusal, t: iso(10000), route_id: 42 };
  await saveRows([latest, { ...latest, t: iso(20000), rid: 'another-attempt' },
    { ...refusal, t: iso(30000), route_id: 41, err: 'maximum context length is 8192 tokens' },
    { ...latest, served: 'other' }, { ...latest, served: 'side', kind: 'provider_test' }]);
  await tick();
  const first = (await state()).contexts.a;
  assert.equal(first.m.samples, 2);
  assert.equal(first.m.limit, 32768);
  assert.equal(first.m.updatedAt, Date.parse(latest.t));
  assert.deepEqual(first.m.writeFailed, failure);
  assert.equal(first.other.samples, 1);
  assert.equal(first.side, undefined);
  assert.ok(first.other.written === 32768);
  assert.ok((await reload()).onProvider({ ...body, max_output_tokens: 40000 }, ctx).max_output_tokens < 32768);
  await tick();
  assert.deepEqual((await state()).contexts.a, first);
  await saveRows([]);
  await tick();
  const after = (await state()).contexts.a;
  assert.equal(after.m.samples, 0);
  assert.equal(after.m.updatedAt, first.m.updatedAt);
  assert.equal(after.m.limit, 32768);
});

test('unchanged limits and policy do not replace the module or invalidate the gateway', async t => {
  const { root, tick } = await install(t, { enabled: true, contexts: { learn: false } });
  const st = async () => (await Promise.all(['tuner-limits.mjs', 'tuner.gateway.js'].map(file => stat(join(root, file)))))
    .map(s => [s.ino, s.mtimeMs]);
  const before = await st();
  await tick();
  assert.deepEqual(await st(), before);
});

test('a broken log window skips scoring but keeps pause, managed and context safety', async t => {
  const { root, stateFile, tick } = await install(t, {
    enabled: true, pruneStale: false, addMissing: false,
    contexts: { writeBack: false },
    manage: { patterns: { 'auto/pat': ['b/*'] } },
  });
  const now = Date.now();
  const iso = ms => new Date(ms).toISOString();
  await writeFile(join(root, 'usage.jsonl'), '{broken}\n');
  await writeFile(join(root, 'providers.json'), JSON.stringify({ providers: [{ id: 'p', noModels: true, edited: 'x' }] }));
  await writeFile(join(root, 'providers.after'), JSON.stringify({ providers: [{ id: 'p', noModels: false, edited: 'y' }] }));
  await writeFile(join(root, 'quotas.json'), JSON.stringify({
    p: { at: iso(now), quota: { provider: 'p', windows: [{ name: '临时额度', display: '临时额度 $5.00', resetsAt: iso(now + 3600000) }] } },
  }));
  await writeFile(stateFile, JSON.stringify({
    rates: { a: { rate: 1, at: iso(now) }, b: { rate: 1, at: iso(now) } },
    contexts: { a: { m: { limit: 8192, samples: 5, updatedAt: now } } },
    tempQuotaPaused: { p: { at: iso(now - 60000), available: 0, stopUsd: 0.3, saved: {}, edited: 'x' } },
  }));
  const bin = join(root, 'magpie');
  await writeFile(bin, `#!/bin/sh
cd "$(dirname "$0")" || exit 1
printf '%s\\n' "$*" >> calls
case "$1 $2" in
  'groups ') printf 'Pat  auto/pat  weight · stays turn a/m · b/m\\n' ;;
  'group auto/pat')
    if test -f patched; then
      printf 'routing weight\\nstays turn\\nmodels 1 a/m  A\\n       2 b/m  B\\n  patterns  b/*  1 model\\n'
    else
      printf 'routing weight\\nstays turn\\nmodels 1 a/m  A\\n       2 b/m  B\\n  patterns  a/*  1 model\\n'
    fi ;;
  'group set')
    case "$3" in
      auto/pat) : > patched ;;
      *) exit 1 ;;
    esac ;;
  'provider models')
    if test "$3" = p && test "$4" = all; then cp providers.after providers.json; fi ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  process.env.MAGPIE_BIN = bin;
  await tick();
  const calls = (await readFile(join(root, 'calls'), 'utf8')).trim().split('\n');
  assert.ok(calls.includes('provider models p all'));
  assert.ok(calls.some(line => line.startsWith('group set auto/pat models+=b/* models-=a/*')));
  assert.ok(!calls.some(line => line.startsWith('group set auto/pat routing=weight')));
  const saved = JSON.parse(await readFile(stateFile, 'utf8'));
  assert.deepEqual(saved.tempQuotaPaused, {});
  assert.equal(saved.contexts.a.m.samples, 5);
  assert.equal(saved.lastReport.skipReasons.incomplete, 1);
});

test('a weight conflict does not block manage.patterns in the same tick', async t => {
  const { root, stateFile, tick } = await install(t, {
    enabled: true, pruneStale: false, addMissing: false,
    contexts: { writeBack: false },
    manage: { patterns: { 'auto/g': ['b/*'] } },
  });
  const now = Date.now();
  const iso = ms => new Date(ms).toISOString();
  await writeFile(join(root, 'providers.json'), JSON.stringify({ providers: [] }));
  await writeFile(stateFile, JSON.stringify({
    rates: { a: { rate: 1, at: iso(now) }, b: { rate: 1, at: iso(now) } },
    applied: { 'auto/g': { routing: 'weight', stays: 'turn', weights: { 'a/m': 8, 'b/m': 8 } } },
  }));
  const bin = join(root, 'magpie');
  await writeFile(bin, `#!/bin/sh
cd "$(dirname "$0")" || exit 1
printf '%s\\n' "$*" >> calls
case "$1 $2" in
  'groups ') printf 'G  auto/g  weight · stays turn a/m · b/m · a/* (1)\\n' ;;
  'group auto/g')
    if test -f patched; then
      printf 'routing weight\\nstays turn\\nmodels 1 a/m  A · weight 1\\n       2 b/m  B · weight 1\\n  patterns  b/*  1 model\\n'
    else
      printf 'routing weight\\nstays turn\\nmodels 1 a/m  A · weight 1\\n       2 b/m  B · weight 1\\n  patterns  a/*  1 model\\n'
    fi ;;
  'group set')
    case "$3" in
      auto/g) : > patched ;;
      *) exit 1 ;;
    esac ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  process.env.MAGPIE_BIN = bin;
  await tick();
  const calls = (await readFile(join(root, 'calls'), 'utf8')).trim().split('\n');
  assert.ok(calls.some(line => line.startsWith('group set auto/g models+=b/* models-=a/*')));
  assert.ok(!calls.some(line => line.startsWith('group set auto/g routing=weight')));
  const saved = JSON.parse(await readFile(stateFile, 'utf8'));
  assert.deepEqual(saved.lastReport.failures, [{ group: 'auto/g', phase: 'weight-conflict' }]);
  assert.deepEqual(saved.applied['auto/g'].weights, { 'a/m': 1, 'b/m': 1 });
});
