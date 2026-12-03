import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { isAbsolute, join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import WebSocket from '../../extension/node_modules/ws/wrapper.mjs';

const executable = process.argv[2];
assert(executable && isAbsolute(executable), '请指定本轮 Windows 后台的绝对路径');
const testRoot=resolve(dirname(fileURLToPath(import.meta.url)),'../../.tools/shared-tests');
await mkdir(testRoot,{recursive:true});
const data = await mkdtemp(join(testRoot, 'run-'));
const children = [];
const sockets = [];

function bootstrap() {
  const child = spawn(executable, ['--shared', '--data-dir', data], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let diagnostic='';child.stderr.on('data',chunk=>diagnostic=(diagnostic+chunk.toString()).slice(-3000));
  children.push(child);
  return new Promise((resolve, reject) => {
    const input = createInterface({ input: child.stdout });
    const timer = setTimeout(() => {
      input.close();
      reject(new Error('共享后台启动超时'));
    }, 9000);
    input.once('line', line => {
      clearTimeout(timer);
      input.close();
      try {
        const parsed = JSON.parse(line);
        if (parsed.protocol !== 1 || parsed.shared !== true || !Number.isInteger(parsed.port) || typeof parsed.token !== 'string') {
          throw new Error();
        }
        resolve(parsed);
      } catch { reject(new Error('共享启动响应格式无效')); }
    });
    child.once('error', reject);
    child.once('close', code => {
      clearTimeout(timer);
      reject(new Error('后台未返回启动响应，退出码 ' + code + '；' + diagnostic));
    });
  });
}

function pair(startup, origin) {
  return fetch('http://127.0.0.1:' + startup.port + '/pair', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + startup.token, ...(origin ? { Origin: origin } : {}) },
    signal: AbortSignal.timeout(5000),
  });
}

async function connect(startup) {
  assert.equal((await pair(startup, 'https://example.invalid')).status, 401);
  const paired = await pair(startup);
  assert.equal(paired.status, 200);
  assert.equal((await pair(startup)).status, 401);
  const { sessionToken } = await paired.json();
  const socket = new WebSocket('ws://127.0.0.1:' + startup.port + '/ws', {
    headers: { Authorization: 'Bearer ' + sessionToken },
    handshakeTimeout: 5000,
  });
  sockets.push(socket);
  await once(socket, 'open', { signal: AbortSignal.timeout(6000) });
  return socket;
}

async function call(socket, id) {
  const receive = once(socket, 'message', { signal: AbortSignal.timeout(5000) });
  socket.send(JSON.stringify({ id, method: 'manager.overview', params: {} }));
  const [response] = await receive;
  const reply = JSON.parse(response.toString());
  assert.equal(reply.id, id);
  assert.equal(reply.type, 'result');
  return reply.data;
}

try {
  // 同时启动考查首实例竞争。未赢得所有权的进程必须连接到同一个监听端口。
  const [a, b] = await Promise.all([bootstrap(), bootstrap()]);
  assert.equal(a.port, b.port);
  assert(a.token !== b.token, '每组连接使用独立配对令牌');
  const [first, second] = await Promise.all([connect(a), connect(b)]);
  const [one, two] = await Promise.all([call(first, 'same-id'), call(second, 'same-id')]);
  assert.equal(one.dataDir, two.dataDir);
  const firstClosed = once(first, 'close');
  first.close();
  await firstClosed;
  await call(second, 'after-first-detaches');
  const c = await bootstrap();
  assert.equal(c.port, b.port);
  const third = await connect(c);
  await call(third, 'attached-again');
  for (const socket of [second, third]) {
    const closed = once(socket, 'close');
    socket.close();
    await closed;
  }
  if (process.argv.includes('--check-idle')) {
    const active = children.find(child => child.exitCode === null);
    assert(active, '需要观察共享后台进入闲置退出');
    const [code, signal] = await once(active, 'exit', { signal: AbortSignal.timeout(38_000) });
    assert.deepEqual([code, signal], [0, null]);
  }
  console.log('共享启动、配对、请求隔离及客户端脱离通过。数据目录 ' + data);
} finally {
  for (const socket of sockets) socket.terminate();
  // 此测试只启动临时数据目录的进程，发生断言错误也能清理。
  for (const child of children) if (child.exitCode === null) child.kill();
}
