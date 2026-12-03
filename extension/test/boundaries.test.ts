import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import test from 'node:test';
import { parseReply, parseStartup } from '../src/protocol';
import { insideRoot, snapshotHash, sourceFile, trackable } from '../src/source';
import { renderMarkdown } from '../src/markdown';

test('快照 SHA-256 包含原有换行符', () => {
  assert.equal(snapshotHash('hello\r\n'), 'cd2eca3535741f27a8ae40c31b0c41d4057a7a7b912b33b9aed86485d1c84676');
  assert.notEqual(snapshotHash('hello\r\n'), snapshotHash('hello\n'));
});

test('引用文件须在项目内，解析后的符号链接同样受项目边界约束', async t => {
  const fixtures = await mkdtemp(join(tmpdir(), 'code-reader-paths-'));
  t.after(() => {
    if (!resolve(fixtures).startsWith(resolve(tmpdir()) + sep)) throw new Error('测试清理路径越界');
    return rm(fixtures, { recursive: true, force: true });
  });
  const root = join(fixtures, 'demo');
  const sibling = join(fixtures, 'demo-outside');
  await mkdir(root);
  await mkdir(sibling);
  await writeFile(join(root, '读我.py'), '# fixture');
  await writeFile(join(sibling, 'outside.py'), '# fixture');
  await symlink(sibling, join(root, 'external'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(await sourceFile(root, '读我.py'), join(root, '读我.py'));
  assert.equal(insideRoot(root, join(sibling, 'outside.py')), undefined);
  await assert.rejects(sourceFile(root, '../demo-outside/outside.py'));
  await assert.rejects(sourceFile(root, 'external/outside.py'));
  await assert.rejects(sourceFile(root, '读我.py:stream'));
  assert.equal(trackable('src/Call.ts'), true);
  assert.equal(trackable('NODE_MODULES/dependency/index.js'), false);
  assert.equal(trackable('secrets/dev.pem'), false);
});

test('启动协议验证版本及端口，失败时不回显令牌', () => {
  const token = 'startup-private-token-0';
  assert.deepEqual(parseStartup(JSON.stringify({ protocol: 1, port: 12001, token })), { protocol: 1, port: 12001, token });
  for (const protocol of [0, 2]) {
    assert.throws(() => parseStartup(JSON.stringify({ protocol, port: 12001, token })), (error: Error) => !error.message.includes(token));
  }
  assert.throws(() => parseStartup(JSON.stringify({ protocol: 1, port: 65536, token })));
  assert.equal(parseReply('{"type":"result","data":{}}'), undefined);
  const reply = { id: 'example', type: 'text', data: { delta: '你好' } };
  assert.deepEqual(parseReply(JSON.stringify(reply)), reply);
});

test('模型 Markdown 禁止原始标签、外部图片和非 HTTPS 链接', () => {
  const unsafe = renderMarkdown('<img src=x onerror=alert(1)>\n\n[本地](file:///a) [命令](command:example) ![图](https://example.com/a.png)');
  assert.doesNotMatch(unsafe, /<img\s|<a\s/);
  assert.match(unsafe, /&lt;img/);
  const highlighted = renderMarkdown('[说明](https://example.com/help)\n\n```python\nprint("</code>")\n```');
  assert.match(highlighted, /href="https:\/\/example\.com\/help"/);
  assert.match(highlighted, /hljs-(?:built_in|string)/);
  assert.match(highlighted, /&lt;\/code&gt;/);
});
