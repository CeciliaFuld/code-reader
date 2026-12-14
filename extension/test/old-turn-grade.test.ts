import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import test from 'node:test';
import type { BuildOptions } from 'esbuild';
import type { Conversation, PanelState, PanelTurn } from '../src/protocol';

test('加载较早轮次后给旧题评分，重载不会丢失反馈与判定', async t => {
  const root = await mkdtemp(join(tmpdir(), 'code-reader-old-turn-'));
  t.after(() => {
    assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep));
    return rm(root, { recursive: true, force: true });
  });
  const uris = (fsPath: string) => ({ fsPath, scheme: 'file', toString: () => fsPath });
  const snapshot = 'const value = 1;\n';
  await writeFile(join(root, 'a.ts'), snapshot);
  const editor = {
    document: {
      uri: uris(join(root, 'a.ts')), getText: (): string => snapshot, isClosed: false, isDirty: false, languageId: 'typescript',
      lineCount: 2, lineAt: () => ({ text: snapshot }),
    },
    selection: { isEmpty: false, start: { line: 0, character: 0 }, end: { line: 0, character: 5 }, active: { line: 0 } },
    revealRange: () => undefined,
  };
  const choice = { provider: 'qoder', route: 'official', model: 'Efficient' } as const;
  const all: PanelTurn[] = Array.from({ length: 35 }, (_, index) => {
    const n = index + 1;
    return {
      id: 't' + n, conversationId: 'conv', root, path: 'a.ts', startLine: 1, endLine: 1, body: 'answer ' + n,
      quiz: n === 3 ? { question: '第三题?', concepts: [] } : null, feedback: null, choice, status: 'completed',
    };
  });
  const page = (offset: number, limit: number): Conversation => {
    const ordered = [...all].reverse();
    const rows = ordered.slice(offset, offset + limit).reverse().map(turn => structuredClone(turn));
    return {
      id: 'conv', root, path: 'a.ts', title: 'a.ts', archived: false, draft: '', updated: '',
      turns: rows, hasMore: ordered.length > offset + limit, turnCount: all.length,
    };
  };
  const calls: string[] = [];
  let gradeRequestId = '';
  let finishGrade: (() => void) | undefined;
  const usage = { inputTokens: 200, outputTokens: 80, credits: 3 };
  class FakeBackend {
    running = true;
    open = true;
    async session() { return this; }
    async stop() {}
    async call(method: string, params: { offset?: number; limit?: number; requestId?: string } = {},
      event?: (message: { id: string; type: string; data: object }) => void, id = ''): Promise<unknown> {
      calls.push(method);
      if (method === 'settings.get') return {
        config: {
          qoderModel: 'Efficient', projectPolicies: {}, routes: {}, connections: [],
          roleBindings: { daily: { ...choice }, project: null },
        },
        keyStatus: {}, teachingCapabilities: { quizTypes: true },
      };
      if (method === 'conversation.open') return page(0, 30);
      if (method === 'conversation.get') return page(params.offset ?? 0, params.limit ?? 30);
      if (method === 'conversation.draft') return {};
      if (method === 'grade') {
        gradeRequestId = id;
        return new Promise(resolve => {
          finishGrade = () => {
            // 后台把评分终局写入该轮，但默认 conversation.get 只返回最新 30 轮，旧题不在其中。
            Object.assign(all[2], {
              feedback: '旧题反馈内容', correct: true, gradeStatus: 'completed', gradeUsage: usage,
              studentAnswer: '旧题答案', answered: true, revealed: false,
            });
            event?.({ type: 'text', id, data: { delta: '旧题反馈内容' } });
            event?.({ type: 'usage', id, data: { request: usage, ledger: { month: '2026-12', timezone: 'UTC', entries: [], scope: 'test' } } });
            resolve({ conversationId: 'conv', sessionId: 't3', status: 'completed', correct: true, usage });
          };
          event?.({ type: 'approvalRequired', id, data: { requestId: id, choice, quote: {
            ...choice, estimatedInputTokens: 100, maxOutputTokens: 100, estimatedMaxCost: null, currency: null,
            note: 'Fake grade quote', requiresConfirmation: true, mustConfirm: false,
          } } });
        });
      }
      if (method === 'approve') {
        assert.equal(params.requestId, gradeRequestId);
        finishGrade?.();
        return {};
      }
      throw new Error(`Unexpected RPC ${method}`);
    }
  }
  const noop = () => ({ dispose: () => undefined });
  const commands = new Map<string, () => Promise<void>>();
  let onMessage!: (message: object) => void;
  let viewState: PanelState | undefined;
  const view = {
    visible: true, show: () => undefined, onDidChangeVisibility: noop, onDidChangeViewState: noop, onDidDispose: noop, reveal: () => undefined,
    webview: {
      asWebviewUri: (uri: object) => uri, cspSource: 'test',
      onDidReceiveMessage(listener: typeof onMessage) { onMessage = listener; return noop(); },
      postMessage(message: { type: string; state?: PanelState }) {
        if (message.state) viewState = message.state;
        return Promise.resolve(true);
      },
    },
  };
  const vscode = {
    Uri: { file: uris, joinPath: (uri: { fsPath: string }, ...parts: string[]) => uris(join(uri.fsPath, ...parts)) },
    ViewColumn: { Beside: -2 }, env: {}, extensions: { getExtension: () => undefined }, ConfigurationTarget: { Global: 1 },
    Range: class { start = { line: 0 }; end = { line: 0 }; },
    Selection: class {},
    TextEditorRevealType: { InCenterIfOutsideViewport: 0 },
    commands: {
      registerCommand(name: string, handler: () => Promise<void>) { commands.set(name, handler); return noop(); },
      async executeCommand() {},
    },
    window: {
      activeTextEditor: editor, onDidChangeWindowState: noop,
      createWebviewPanel: () => view,
      showWarningMessage: () => Promise.resolve(undefined),
      onDidChangeActiveTextEditor: noop,
      registerWebviewViewProvider() { return noop(); },
      async showTextDocument() { return editor; },
    },
    workspace: {
      getConfiguration: () => ({ get: (_key: string, fallback?: unknown) => fallback, update: async () => undefined }),
      getWorkspaceFolder: () => ({ uri: uris(root) }),
      openTextDocument: () => Promise.resolve(editor.document),
      onDidSaveTextDocument: noop, onDidCreateFiles: noop, onDidDeleteFiles: noop, onDidRenameFiles: noop,
      onDidChangeWorkspaceFolders: noop, onDidChangeConfiguration: noop,
    },
  };
  const build = (createRequire(__filename)('esbuild') as { build(options: BuildOptions): Promise<{ outputFiles: Array<{ text: string }> }> }).build;
  const { outputFiles } = await build({
    entryPoints: [resolve(__dirname, '../../src/extension.ts')], platform: 'node', format: 'cjs', bundle: true, write: false,
    plugins: [{ name: 'old-turn-host-stubs', setup(build) {
      build.onResolve({ filter: /^(vscode|\.\/backend)$/ }, ({ path }) => ({ path, namespace: 'host-test' }));
      build.onLoad({ filter: /.*/, namespace: 'host-test' }, ({ path }) => ({ contents:
        `module.exports = globalThis[Symbol.for('code-reader-old-turn-test')].${path === 'vscode' ? 'vscode' : 'backend'};` }));
    } }],
  });
  const hook = Symbol.for('code-reader-old-turn-test');
  const globals = globalThis as unknown as Record<symbol, object>;
  globals[hook] = { vscode, backend: { Backend: FakeBackend } };
  const bundle = { exports: {} as { activate(context: object): void; deactivate(): Promise<void> } };
  try {
    new Function('module', 'exports', 'require', outputFiles[0].text)(bundle, bundle.exports, createRequire(__filename));
  } finally {
    delete globals[hook];
  }
  const workspaceValues = new Map<string, unknown>();
  const workspaceState = {
    get: (key: string) => workspaceValues.get(key),
    keys: () => [...workspaceValues.keys()],
    update: async (key: string, value: unknown) => {
      if (value === undefined) workspaceValues.delete(key);
      else workspaceValues.set(key, value);
    },
  };
  const modelKey = 'model:' + root.replace(/\\/g, '/').toLowerCase();
  // 保存的快照仍是旧日常角色（例如关闭 VS Code 期间管理器改了角色）：重开时应回退日常并清理失效条目。
  workspaceValues.set(modelKey, {
    choice: { provider: 'qoder', route: 'official', model: 'StaleCustom' },
    daily: { provider: 'qoder', route: 'official', model: 'OldDaily' },
  });
  const mockContext = () => ({ workspaceState, globalStorageUri: uris(root), extensionUri: uris(root), extensionPath: root, subscriptions: [] });
  const start = () => {
    bundle.exports.activate(mockContext());
    void commands.get('codeReader.open')!();
    onMessage({ type: 'ready' });
  };
  start();
  await until(() => viewState?.file?.path === 'a.ts' && viewState.conversation?.turns.length === 30 && viewState.conversation?.hasMore === true);
  assert.equal(viewState?.conversation?.turns[0].id, 't6', '首屏只取最新 30 轮');
  await until(() => viewState?.choice.model === 'Efficient' && !workspaceValues.has(modelKey));
  assert.equal(viewState?.choice.model, 'Efficient', '重启后发现日常角色已变，回退到当前日常角色');
  assert.equal(workspaceValues.has(modelKey), false, '失效的项目自定义模型条目被清理');
  onMessage({ type: 'older', key: viewState?.key });
  await until(() => viewState?.conversation?.turns.length === 35 && viewState?.conversation?.hasMore === false);
  assert.deepEqual(viewState!.conversation!.turns.map(turn => turn.id), all.map(turn => turn.id));
  onMessage({ type: 'grade', key: viewState?.key, id: 't3', answer: '旧题答案' });
  await until(() => !viewState?.active && viewState?.conversation?.turns.length === 35 && viewState.conversation.turns[2].feedback === '旧题反馈内容');
  const graded = viewState!.conversation!.turns[2];
  assert.equal(graded.feedback, '旧题反馈内容', '旧题反馈在重载后保留');
  assert.equal(graded.correct, true);
  assert.equal(graded.gradeStatus, 'completed');
  assert.deepEqual(graded.gradeUsage, usage);
  assert.equal(graded.studentAnswer, '旧题答案');
  assert.equal(graded.answered, true);
  assert.equal(viewState!.conversation!.turns.length, 35, '较早轮次未被最新一页挤掉');
  assert.equal(viewState!.conversation!.hasMore, false);
  assert.equal(all[2].feedback, '旧题反馈内容', '服务端已保存评分结果');
  assert.ok(calls.includes('conversation.get'), '评分结束后重载对话');
  await bundle.exports.deactivate();
});

async function until(condition: () => unknown) {
  const deadline = Date.now() + 3000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, '等待侧栏状态超时');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
