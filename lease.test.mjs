import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, readdir, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { acquireLease, releaseLease, pathsOf } from './tuner-core.mjs';

test('acquireLease/releaseLease: 释放后不留 released-* 目录，可立即再获取', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rt-'));
  const paths = pathsOf(dir);
  const a = await acquireLease(paths);
  assert.ok(a, '首次应拿到锁');
  const b = await acquireLease(paths);
  assert.equal(b, null, '持有期间第二个进程拿不到');
  await releaseLease(a);
  const entries = await readdir(paths.base);
  assert.deepEqual(entries.filter((n) => n.startsWith('scheduler.lock')), [], '释放后锁目录不应残留');
  const c = await acquireLease(paths);
  assert.ok(c, '释放后可再次获取');
  await releaseLease(c);
});

test('acquireLease: owner 缺失的旧锁目录可回收，新鲜的先等待', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rt-'));
  const paths = pathsOf(dir);
  await mkdir(join(paths.base, 'scheduler.lock.d'), { recursive: true });
  const fresh = await acquireLease(paths);
  assert.equal(fresh, null, '刚创建、可能正在写 owner 的锁不当场抢走');
  const old = new Date(Date.now() - 120_000);
  await utimes(join(paths.base, 'scheduler.lock.d'), old, old);
  const got = await acquireLease(paths);
  assert.ok(got, 'owner 缺失且超过 1 分钟的锁目录应被回收');
  await releaseLease(got);
});

test('acquireLease: 持有进程已退出的锁可回收', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rt-'));
  const paths = pathsOf(dir);
  const child = spawn(process.execPath, ['-e', '']);
  const deadPid = child.pid;
  await once(child, 'exit');
  await mkdir(join(paths.base, 'scheduler.lock.d'), { recursive: true });
  await writeFile(join(paths.base, 'scheduler.lock.d', 'owner.json'), JSON.stringify({ pid: deadPid, token: 'x' }));
  const got = await acquireLease(paths);
  assert.ok(got, 'pid 已不存在的锁应被回收');
  await releaseLease(got);
});
