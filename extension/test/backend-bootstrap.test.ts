import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import test from 'node:test';
import { readBootstrap, resolveBackendLaunch } from '../src/backend';

async function fixture(t: { after(fn: () => unknown): void }): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'code-reader-bootstrap-'));
  t.after(() => {
    assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep));
    return rm(root, { recursive: true, force: true });
  });
  return root;
}

test('显式 dataDir/backendPath 完整时完全不读取 bootstrap.json', async t => {
  const root = await fixture(t);
  await writeFile(join(root, 'bootstrap.json'), '{不是有效的 JSON');
  const dataDir = join(root, 'data');
  const backendPath = join(root, 'backend.exe');
  let read = 0;
  const result = await resolveBackendLaunch({
    root, legacyDir: join(root, 'legacy'), explicitDataDir: dataDir, explicitBackend: backendPath,
    bundledExecutable: join(root, 'bundled.exe'),
    bootstrap: async () => { read++; throw new Error('不应读取 bootstrap'); },
  });
  assert.deepEqual(result, { dataDir, executable: backendPath });
  assert.equal(read, 0);
});

test('bootstrap 损坏且缺少显式值时报错说明文件位置与显式覆盖方式', async t => {
  const root = await fixture(t);
  const file = join(root, 'bootstrap.json');
  await writeFile(file, '{不是有效的 JSON');
  const bootstrap = (keys: Array<'dataDir' | 'backendPath' | 'managerPath'>) => readBootstrap(root, keys);
  await assert.rejects(resolveBackendLaunch({
    root, legacyDir: join(root, 'legacy'), bundledExecutable: join(root, 'bundled.exe'), bootstrap,
  }), (error: unknown) => {
    const message = (error as Error).message;
    assert.ok(message.includes(file), '错误应包含 bootstrap.json 路径');
    assert.match(message, /codeReader\.dataDir/);
    assert.match(message, /codeReader\.backendPath/);
    return true;
  });
  await assert.rejects(resolveBackendLaunch({
    root, legacyDir: join(root, 'legacy'), explicitDataDir: join(root, 'data'),
    bundledExecutable: join(root, 'bundled.exe'), bootstrap,
  }), (error: unknown) => {
    const message = (error as Error).message;
    assert.ok(message.includes(file));
    assert.match(message, /codeReader\.backendPath/, '应说明缺失项可显式覆盖');
    return true;
  });
});

test('只对显式缺失的项读取 bootstrap，无关的 managerPath 非法不阻断启动', async t => {
  const root = await fixture(t);
  const dataDir = join(root, 'data');
  const backendPath = join(root, 'backend.exe');
  const bundled = join(root, 'bundled.exe');
  await writeFile(join(root, 'bootstrap.json'), JSON.stringify({ dataDir: 'relative/bad', backendPath, managerPath: 42 }));
  const requested: string[][] = [];
  const result = await resolveBackendLaunch({
    root, legacyDir: join(root, 'legacy'), explicitDataDir: dataDir, bundledExecutable: bundled,
    bootstrap: async keys => { requested.push(keys); return readBootstrap(root, keys); },
  });
  assert.deepEqual(requested, [['backendPath']], '显式给了 dataDir 就只读 backendPath');
  assert.deepEqual(result, { dataDir, executable: backendPath }, 'bootstrap 中无效的 dataDir/managerPath 不应阻断');
  assert.deepEqual(await readBootstrap(root, ['backendPath']), { backendPath });
  await assert.rejects(readBootstrap(root, ['managerPath']), /codeReader\.managerPath/);
});

test('bootstrap 缺少字段时回退默认数据目录与随扩展附带的后台', async t => {
  const root = await fixture(t);
  const bundled = join(root, 'bundled.exe');
  const bootstrap = (keys: Array<'dataDir' | 'backendPath' | 'managerPath'>) => readBootstrap(root, keys);
  assert.deepEqual(await resolveBackendLaunch({
    root, legacyDir: join(root, 'legacy'), bundledExecutable: bundled, bootstrap,
  }), { dataDir: join(root, 'data'), executable: bundled });
  const dataDir = join(root, 'explicit-data');
  assert.deepEqual(await resolveBackendLaunch({
    root, legacyDir: join(root, 'legacy'), explicitDataDir: dataDir, bundledExecutable: bundled, bootstrap,
  }), { dataDir, executable: bundled });
  await writeFile(join(root, 'bootstrap.json'), JSON.stringify({ dataDir: 'not-absolute', backendPath: join(root, 'b.exe') }));
  await assert.rejects(resolveBackendLaunch({
    root, legacyDir: join(root, 'legacy'), bundledExecutable: bundled, bootstrap,
  }), /不是有效的绝对路径.*codeReader\.dataDir/s);
});

test('未显式配置时从 bootstrap 读取后台与数据目录', async t => {
  const root = await fixture(t);
  const dataDir = join(root, 'shared-data');
  const backendPath = join(root, 'backend.exe');
  await writeFile(join(root, 'bootstrap.json'), JSON.stringify({ dataDir, backendPath, managerPath: join(root, 'manager.exe') }));
  const bootstrap = (keys: Array<'dataDir' | 'backendPath' | 'managerPath'>) => readBootstrap(root, keys);
  assert.deepEqual(await resolveBackendLaunch({
    root, legacyDir: join(root, 'legacy'), bundledExecutable: join(root, 'bundled.exe'), bootstrap,
  }), { dataDir, executable: backendPath });
  assert.deepEqual(await readBootstrap(root, ['managerPath']), { managerPath: join(root, 'manager.exe') });
});

test('没有 LOCALAPPDATA 时使用旧数据目录与附带后台', async () => {
  const legacyDir = join(tmpdir(), 'code-reader-legacy');
  const bundled = join(tmpdir(), 'code-reader-bundled.exe');
  const result = await resolveBackendLaunch({
    root: undefined, legacyDir, bundledExecutable: bundled,
    bootstrap: keys => readBootstrap(undefined, keys),
  });
  assert.deepEqual(result, { dataDir: legacyDir, executable: bundled });
});
