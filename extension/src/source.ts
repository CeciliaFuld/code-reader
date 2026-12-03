import { createHash } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export const maxSnapshotBytes = 512 * 1024;

export function snapshotHash(snapshot: string): string {
  return createHash('sha256').update(snapshot, 'utf8').digest('hex');
}

export function insideRoot(root: string, file: string): string | undefined {
  const path = relative(root, file);
  if (!path || path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path)) return;
  return path.split(sep).join('/');
}

export async function sourceFile(root: string, path: string): Promise<string> {
  if (!path || /[\\:\u0000-\u001f]/.test(path) || path.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error('引用路径无效。');
  }
  const file = resolve(root, path);
  if (!insideRoot(root, file)) throw new Error('引用超出当前项目范围。');
  const [realRoot, realFile] = await Promise.all([realpath(root), realpath(file)]).catch(() => {
    throw new Error('找不到引用文件，路径可能已变更。');
  });
  if (!insideRoot(realRoot, realFile)) throw new Error('引用超出当前项目范围。');
  if (!(await stat(realFile)).isFile()) throw new Error('引用必须指向文件。');
  return file;
}

const ignored = new Set([
  '.git', 'node_modules', 'dist', 'build', 'target', 'vendor', '.venv', 'venv', '__pycache__',
  'data', 'datasets', 'models', 'videos', '.cache', '.ssh', '.aws', '.gnupg', '.tools', '.codex', '.vscode-test',
]);

export function trackable(path: string): boolean {
  return !path.toLowerCase().split('/').some(part => ignored.has(part) || part.startsWith('.env')) &&
    !/\.(?:pem|key|pfx|p12|mp4|mkv|pt|safetensors|bin|exe|dll|zip)$/i.test(path);
}

export function sameRoot(first: string, second: string): boolean {
  if (process.platform !== 'win32') return first === second;
  const normalized = (root: string) => root.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '').replace(/\//g, '\\').toLowerCase();
  return normalized(first) === normalized(second);
}
