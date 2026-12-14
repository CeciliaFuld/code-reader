import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, mkdir, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import WebSocket from 'ws';
import { parseReply, parseStartup, type Reply, type Startup } from './protocol';

const disconnected = '本地后台连接已结束。可以重新连接后台，再发起请求。';

export type Bootstrap = { dataDir?: string; backendPath?: string; managerPath?: string };
export type BootstrapKey = keyof Bootstrap;

function storageRoot(): string | undefined {
  const local = process.env.LOCALAPPDATA;
  return local && isAbsolute(local) ? join(local, 'CodeReader') : undefined;
}

function bootstrapOverrideHint(keys: BootstrapKey[]): string {
  const setting = (key: BootstrapKey) => key === 'dataDir' ? 'codeReader.dataDir' :
    key === 'backendPath' ? 'codeReader.backendPath' : 'codeReader.managerPath';
  return keys.map(setting).join(' 和 ');
}

function bootstrapError(file: string, keys: BootstrapKey[], detail: string): Error {
  const hint = bootstrapOverrideHint(keys);
  return new Error(`${detail}（${file}）。可在 VS Code 设置中填写 ${hint} 显式指定路径，或修复该文件后重试。`);
}

// 只校验调用方需要的字段：bootstrap 中与本场景无关的字段（例如启动后台时用不到的 managerPath）不应阻断启动。
export async function readBootstrap(root: string | undefined, keys: BootstrapKey[]): Promise<Bootstrap> {
  if (!root) return {};
  const file = join(root, 'bootstrap.json');
  let paths: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(await readFile(join(root, 'bootstrap.json'), 'utf8'));
    if (typeof value !== 'object' || !value || Array.isArray(value)) throw new Error();
    paths = value as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw bootstrapError(file, keys, '无法读取 Code Reader 的 bootstrap.json');
  }
  const result: Bootstrap = {};
  for (const key of keys) {
    const value = paths[key];
    if (value === null || value === undefined || value === '') continue;
    if (typeof value !== 'string' || !isAbsolute(value)) {
      throw bootstrapError(file, keys, `Code Reader 的 bootstrap.json 中 ${key} 不是有效的绝对路径`);
    }
    result[key] = value;
  }
  return result;
}

// 启动路径解析：显式设置优先；只有显式缺失的项才读 bootstrap，两项都显式给出时完全不读。
export async function resolveBackendLaunch(input: {
  root: string | undefined;
  legacyDir: string;
  explicitDataDir?: string;
  explicitBackend?: string;
  bundledExecutable: string;
  bootstrap: (keys: BootstrapKey[]) => Promise<Bootstrap>;
}): Promise<{ dataDir: string; executable: string }> {
  const explicitDataDir = input.explicitDataDir?.trim() || undefined;
  const explicitBackend = input.explicitBackend?.trim() || undefined;
  const missing: BootstrapKey[] = [];
  if (!explicitDataDir) missing.push('dataDir');
  if (!explicitBackend) missing.push('backendPath');
  const config = missing.length ? await input.bootstrap(missing) : {};
  const dataDir = explicitDataDir || config.dataDir || (input.root ? join(input.root, 'data') : input.legacyDir);
  const executable = explicitBackend || config.backendPath || input.bundledExecutable;
  if (!isAbsolute(dataDir)) throw new Error('codeReader.dataDir 需要绝对路径。');
  if (!isAbsolute(executable)) throw new Error('codeReader.backendPath 需要绝对路径。');
  return { dataDir, executable };
}

function startupLine(child: ChildProcess): Promise<Startup> {
  return new Promise((resolve, reject) => {
    let line = '';
    let stderr = '';
    const timer = setTimeout(() => finish(new Error('等候本地后台启动超时。')), 8000);
    const onStderr = (chunk: string) => { stderr = (stderr + chunk).slice(-2048); };
    const onClose = (code: number | null) => {
      const exitCode = code === null ? '' : '（退出码 0x' + (code >>> 0).toString(16) + '）';
      finish(new Error(stderr.includes('后台已在另一个VSCode窗口运行') ?
        'Code Reader 后台已在另一个 VS Code 窗口运行，请在原窗口使用或关闭原窗口后重试。' :
        '本地后台在启动时退出' + exitCode + '，请检查后台文件及数据目录。'));
    };
    const onError = (error: NodeJS.ErrnoException) => {
      const detail = error.code ? '（' + error.code + '）' : '';
      finish(new Error(error.code === 'ENOENT' ?
        '找不到后台。请安装含有后台的扩展，或设置 codeReader.backendPath。' :
        '无法启动本地后台，请检查可执行文件和权限' + detail + '。'));
    };
    function finish(error?: Error, startup?: Startup) {
      clearTimeout(timer);
      child.stdout?.off('data', onData);
      child.stdout?.resume();
      child.stderr?.off('data', onStderr);
      child.stderr?.resume();
      child.off('close', onClose);
      child.off('error', onError);
      if (error) reject(error);
      else if (startup) resolve(startup);
    }
    function onData(chunk: Buffer) {
      line += chunk.toString('utf8');
      const end = line.indexOf('\n');
      if ((end < 0 ? line.length : end) > 4096) {
        finish(new Error('后台启动响应过长。'));
      } else if (end >= 0) {
        try {
          const json = line.slice(0, end);
          const startup = parseStartup(json);
          if (JSON.parse(json).shared !== true) {
            throw new Error('本地后台版本不支持共享连接，请更新 Code Reader 后台。');
          }
          finish(undefined, startup);
        }
        catch (error) { finish(error as Error); }
      }
    }
    child.once('close', onClose);
    child.once('error', onError);
    child.stdout?.on('data', onData);
    child.stderr?.setEncoding('utf8').on('data', onStderr);
  });
}

async function openSocket(startup: Startup): Promise<WebSocket> {
  const address = `127.0.0.1:${startup.port}`;
  const response = await fetch(`http://${address}/pair`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${startup.token}` },
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error('本地后台配对失败。');
  const pair = await response.json() as { sessionToken?: unknown };
  if (typeof pair.sessionToken !== 'string' || !/^[A-Za-z0-9_.~-]{16,256}$/.test(pair.sessionToken)) {
    throw new Error('本地后台配对响应无效。');
  }
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://${address}/ws`, {
      headers: { Authorization: `Bearer ${pair.sessionToken}` },
      handshakeTimeout: 5000,
      maxPayload: 8 * 1024 * 1024,
      perMessageDeflate: false,
    });
    socket.on('error', () => reject(new Error('无法连接本地后台。')));
    socket.once('open', () => resolve(socket));
  });
}

type Pending = {
  resolve: (data: unknown) => void;
  reject: (error: Error) => void;
  event?: (event: Reply) => void;
};

export class Connection {
  private readonly pending = new Map<string, Pending>();

  constructor(private readonly socket: WebSocket) {
    socket.on('message', raw => {
      try {
        const reply = parseReply(raw.toString());
        if (reply) this.receive(reply);
      } catch {
        this.close('本地后台发送了无效协议消息。');
      }
    });
    socket.once('close', () => this.failAll(disconnected));
    socket.on('error', () => this.close(disconnected));
  }

  get open() { return this.socket.readyState === WebSocket.OPEN; }

  call<T>(method: string, params: object, event?: Pending['event'], id: string = randomUUID()): Promise<T> {
    if (!this.open) return Promise.reject(new Error(disconnected));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: value => resolve(value as T), reject, event });
      this.socket.send(JSON.stringify({ id, method, params }), error => {
        if (error && this.pending.delete(id)) reject(new Error(disconnected));
      });
    });
  }

  close(message: string) {
    this.failAll(message);
    this.socket.terminate();
  }

  private failAll(message: string) {
    for (const request of this.pending.values()) request.reject(new Error(message));
    this.pending.clear();
  }

  private receive(reply: Reply) {
    const request = this.pending.get(reply.id);
    if (!request) return;
    if (reply.type === 'error') {
      this.pending.delete(reply.id);
      const data = reply.data as { message?: string } | null;
      request.reject(new Error(data?.message ?? '后台请求失败。'));
    } else if (reply.type === 'result' || reply.type === 'done') {
      this.pending.delete(reply.id);
      request.resolve(reply.data);
    } else {
      request.event?.(reply);
    }
  }
}

export class Backend {
  private connection?: Connection;
  private starting?: Promise<Connection>;
  private startupFailure?: Error;
  private disposing = false;
  private readonly migrated = new Set<string>();

  constructor(
    private readonly legacyDir: string,
    private readonly executable: () => string,
    private readonly dataDirectory?: () => string | undefined,
    private readonly configuredExecutable?: () => string | undefined,
  ) {}

  async managerPath() { return (await readBootstrap(storageRoot(), ['managerPath'])).managerPath; }

  get running() { return this.connection?.open ?? false; }

  get connectionIssue(): string | undefined {
    return this.startupFailure?.message || (this.connection && !this.connection.open ? disconnected : undefined);
  }

  clearStartupFailure() {
    this.startupFailure = undefined;
    if (this.connection && !this.connection.open) this.connection = undefined;
  }

  reconnect() {
    this.clearStartupFailure();
    return this.ensureConnection(true);
  }

  async call<T>(method: string, params: object = {}, event?: Pending['event'], id?: string): Promise<T> {
    const connection = await this.ensureConnection();
    return connection.call<T>(method, params, event, id);
  }

  session() { return this.ensureConnection(true); }

  // 审批和取消只能打到发出报价的连接，防止断线后复用上一轮请求。
  async callRunning<T>(method: string, params: object): Promise<T> {
    if (!this.connection?.open) throw new Error(disconnected);
    return this.connection.call<T>(method, params);
  }

  private ensureConnection(explicit = false): Promise<Connection> {
    if (this.disposing) return Promise.reject(new Error(disconnected));
    if (this.connection?.open) return Promise.resolve(this.connection);
    if (this.starting) return this.starting;
    if (this.startupFailure) return Promise.reject(this.startupFailure);
    // 文件切换等后台读取在共享服务断线后等待下一次显式连接。
    if (this.connection && !explicit) return Promise.reject(new Error(disconnected));
    return this.starting = this.start().catch((error: unknown) => {
      const failure = error instanceof Error ? error : new Error(String(error));
      if (!this.disposing) this.startupFailure = failure;
      throw failure;
    }).finally(() => { this.starting = undefined; });
  }

  private async start(): Promise<Connection> {
    if (process.platform !== 'win32') throw new Error('共享本地后台目前支持 Windows。');
    const root = storageRoot();
    const { dataDir, executable } = await resolveBackendLaunch({
      root,
      legacyDir: this.legacyDir,
      explicitDataDir: this.dataDirectory?.(),
      explicitBackend: this.configuredExecutable?.(),
      bundledExecutable: this.executable(),
      bootstrap: keys => readBootstrap(root, keys),
    });
    await mkdir(dataDir, { recursive: true });
    if (this.disposing) throw new Error(disconnected);

    const child = spawn(executable, ['--shared', '--data-dir', dataDir], {
      detached: true, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.on('error', () => undefined);
    let startup: Startup;
    try {
      startup = await startupLine(child);
    } finally {
      // 首次启动的进程可能是后台，也可能只是取得配对票据后立即退出。
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
    }
    if (this.disposing) throw new Error(disconnected);
    const connection = new Connection(await openSocket(startup));
    try {
      await this.migrateLegacy(connection, dataDir);
      if (this.disposing) throw new Error(disconnected);
      return this.connection = connection;
    } catch (error) {
      connection.close(disconnected);
      throw error;
    }
  }

  private async migrateLegacy(connection: Connection, dataDir: string) {
    const target = (await realpath(dataDir)).toLowerCase();
    if (this.migrated.has(target)) return;
    try {
      await access(join(this.legacyDir, 'sessions.sqlite'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.migrated.add(target);
        return;
      }
      throw error;
    }
    const source = await realpath(this.legacyDir);
    if (source.toLowerCase() !== target) await connection.call('manager.migrateLegacy', { source });
    this.migrated.add(target);
  }

  async stop() {
    this.disposing = true;
    this.connection?.close(disconnected);
  }
}
