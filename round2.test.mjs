import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathsOf, reconcileManaged, runOnce } from './tuner-core.mjs';

// Only the host CLI is replaced. The real tick, census parser, state writes
// and managed-group reconcile code are exercised.
async function fixture(t, script, cfg = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'rt-round2-'));
  const paths = pathsOf(dir);
  const bin = join(dir, 'magpie');
  const previous = process.env.MAGPIE_BIN;
  t.after(async () => {
    if (previous === undefined) delete process.env.MAGPIE_BIN;
    else process.env.MAGPIE_BIN = previous;
    await rm(dir, { recursive: true, force: true });
  });
  await mkdir(paths.base, { recursive: true });
  await mkdir(paths.routing, { recursive: true });
  await writeFile(paths.config, JSON.stringify({
    enabled: true, pruneStale: false, addMissing: false,
    contexts: { writeBack: false }, ...cfg,
  }));
  await writeFile(paths.providers, JSON.stringify({ providers: [] }));
  await writeFile(bin, `#!/bin/sh
cd "$(dirname "$0")" || exit 1
printf '%s\\n' "$*" >> calls
${script}
`, { mode: 0o700 });
  process.env.MAGPIE_BIN = bin;
  return {
    dir, paths,
    calls: async () => {
      try { return (await readFile(join(dir, 'calls'), 'utf8')).trim().split('\n').filter(Boolean); }
      catch { return []; }
    },
  };
}

test('empty census aborts before pause ownership or managed writes', async t => {
  const { dir, paths, calls } = await fixture(t, `
case "$1" in
  groups) exit 0 ;;
  *) echo "unexpected $*" >&2; exit 1 ;;
esac`);
  const paused = {
    p: { at: new Date().toISOString(), available: 0, stopUsd: 0.3, saved: {}, edited: null },
  };
  const state = { tempQuotaPaused: structuredClone(paused) };
  assert.equal(await runOnce(paths, state), 'no-groups');
  assert.deepEqual(state.tempQuotaPaused, paused);
  assert.deepEqual(await calls(), ['groups']);
  await assert.rejects(readFile(paths.state), { code: 'ENOENT' });
});

function patternScript(id, routingLine, marker) {
  const shown = `Manual\\n  ${routingLine}\\n  stays     auto\\n  models    1 a/m  A\\n            2 b/m  B\\n`;
  return `
case "$1 $2" in
  'group ${id}')
    if test -f ${marker}; then
      printf '${shown}  patterns  b/*  1 model\\n'
    else
      printf '${shown}  patterns  a/*  1 model\\n'
    fi ;;
  'group set')
    case "$3" in
      ${id}) : > ${marker} ;;
      *) exit 1 ;;
    esac ;;
  *) exit 1 ;;
esac`;
}

test('manage.patterns still reconciles patterns on a manual group', async t => {
  const { dir, paths, calls } = await fixture(t,
    patternScript('auto/manualpat', 'routing   manual  every request to a/m; magpie group pick auto/manualpat <model> picks another', 'patched'));
  const report = await reconcileManaged(paths, {
    manage: { patterns: { 'auto/manualpat': ['b/*'] } },
  }, () => {});
  assert.deepEqual(report.failures, []);
  assert.equal(report.patterns, 2);
  assert.ok((await calls()).some(line => line.startsWith('group set auto/manualpat ')));
  assert.equal((await calls()).filter(line => line.startsWith('group set ')).length, 1);
  await readFile(join(dir, 'patched'));
});

test('manage.patterns still reconciles patterns on a plugin-routed group', async t => {
  const { dir, paths, calls } = await fixture(t,
    patternScript('auto/plugpat', 'routing   myplug/custom', 'plugged'));
  const report = await reconcileManaged(paths, {
    manage: { patterns: { 'auto/plugpat': ['b/*'] } },
  }, () => {});
  assert.deepEqual(report.failures, []);
  assert.equal(report.patterns, 2);
  assert.ok((await calls()).some(line => line.startsWith('group set auto/plugpat ')));
  assert.equal((await calls()).filter(line => line.startsWith('group set ')).length, 1);
  await readFile(join(dir, 'plugged'));
});
