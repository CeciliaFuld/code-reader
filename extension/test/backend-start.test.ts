import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import test from 'node:test';
import { Backend } from '../src/backend';

test('后台启动失败后，自动读取不再启动进程，手动重连只再尝试一次', { skip: process.platform !== 'win32' }, async t => {
  const fixtures = await mkdtemp(join(tmpdir(), 'code-reader-backend-start-'));
  const localAppData = process.env.LOCALAPPDATA;
  delete process.env.LOCALAPPDATA;
  t.after(async () => {
    if (localAppData !== undefined) process.env.LOCALAPPDATA = localAppData;
    assert.ok(resolve(fixtures).startsWith(resolve(tmpdir()) + sep));
    await rm(fixtures, { recursive: true, force: true });
  });

  const childProcess = createRequire(__filename)('node:child_process') as typeof import('node:child_process');
  const spawn = t.mock.method(childProcess, 'spawn', () => {
    const child = Object.assign(new EventEmitter(), { stdout: null, stderr: null, unref() {} });
    queueMicrotask(() => child.emit('error', Object.assign(new Error('spawn failed'), { code: 'EACCES' })));
    return child as unknown as import('node:child_process').ChildProcess;
  });
  const backend = new Backend(fixtures, () => join(fixtures, 'code-reader-backend.exe'));
  const error = /无法启动本地后台.*EACCES/;

  await Promise.all([
    assert.rejects(backend.call('settings.get'), error),
    assert.rejects(backend.call('conversation.open', { root: fixtures, path: 'a.ts', ensure: false }), error),
  ]);
  assert.match(backend.connectionIssue ?? '', error);
  await assert.rejects(backend.call('conversation.open', { root: fixtures, path: 'b.ts', ensure: false }), error);
  await assert.rejects(backend.session(), error);
  assert.equal(spawn.mock.callCount(), 1);

  await assert.rejects(backend.reconnect(), error);
  await assert.rejects(backend.call('settings.get'), error);
  assert.equal(spawn.mock.callCount(), 2);
  await backend.stop();
});

test('显式配置优先：损坏的 bootstrap 不影响启动，缺失显式值时才报 bootstrap 错误', { skip: process.platform !== 'win32' }, async t => {
  const fixtures = await mkdtemp(join(tmpdir(), 'code-reader-backend-bootstrap-'));
  const localAppData = process.env.LOCALAPPDATA;
  const storage = join(fixtures, 'local');
  await mkdir(join(storage, 'CodeReader'), { recursive: true });
  await writeFile(join(storage, 'CodeReader', 'bootstrap.json'), '{broken');
  process.env.LOCALAPPDATA = storage;
  t.after(async () => {
    if (localAppData !== undefined) process.env.LOCALAPPDATA = localAppData;
    else delete process.env.LOCALAPPDATA;
    assert.ok(resolve(fixtures).startsWith(resolve(tmpdir()) + sep));
    await rm(fixtures, { recursive: true, force: true });
  });

  const childProcess = createRequire(__filename)('node:child_process') as typeof import('node:child_process');
  const spawn = t.mock.method(childProcess, 'spawn', () => {
    const child = Object.assign(new EventEmitter(), { stdout: null, stderr: null, unref() {} });
    queueMicrotask(() => child.emit('error', Object.assign(new Error('spawn failed'), { code: 'EACCES' })));
    return child as unknown as import('node:child_process').ChildProcess;
  });
  const dataDir = join(fixtures, 'data');
  const backendPath = join(fixtures, 'explicit-backend.exe');
  const explicit = new Backend(fixtures, () => join(fixtures, 'bundled.exe'), () => dataDir, () => backendPath);
  await assert.rejects(explicit.session(), /无法启动本地后台.*EACCES/);
  assert.equal(spawn.mock.callCount(), 1, '显式配置完整时照常尝试启动');
  const [command, args] = spawn.mock.calls[0].arguments as unknown as [string, readonly string[]];
  assert.equal(command, backendPath);
  assert.deepEqual(args, ['--shared', '--data-dir', dataDir]);

  const missing = new Backend(fixtures, () => join(fixtures, 'bundled.exe'));
  await assert.rejects(missing.session(), /bootstrap\.json.*codeReader\.dataDir/s);
  assert.equal(spawn.mock.callCount(), 1, 'bootstrap 损坏且缺少显式值时不应启动进程');
});
