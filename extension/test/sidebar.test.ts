import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import test from 'node:test';
import type { BuildOptions } from 'esbuild';
import { pricedModel, pricedModels, type Config, type Conversation, type FileTarget, type PanelState, type PanelTurn } from '../src/protocol';

test('同一官方连接可选两个已定价模型，不把未知模型退回便宜模型', () => {
  const route = { baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash', currency: 'USD', inputPerMillion: 0.3, outputPerMillion: 1.2,
    modelPrices: { 'deepseek-v4-pro': { inputPerMillion: 1.32, outputPerMillion: 3.96 }, 'deepseek-flash': { inputPerMillion: 0.3, outputPerMillion: 1.2 }, unknown: { inputPerMillion: null, outputPerMillion: null } } };
  const config: Config = { qoderPath: 'qodercli', qoderRegion: 'international', qoderModel: 'Efficient', routes: { official: route, relay: { ...route, baseUrl: '' } }, projectPolicies: {}, dailyLimit: null, monthlyLimit: null, maxOutputTokens: 1800 };
  assert.deepEqual(pricedModels(config, { provider: 'deepseek', route: 'official' }), ['deepseek-flash', 'deepseek-v4-pro']);
  assert.equal(pricedModel(config, { provider: 'deepseek', route: 'official', model: 'deepseek-v4-pro' }), 'deepseek-v4-pro');
  assert.equal(pricedModel(config, { provider: 'deepseek', route: 'official', model: 'unknown' }), '');
});

test('文件切换、引用和宿主重开保留对话归属，后台流只更新发起文件', async t => {
  const root = await mkdtemp(join(tmpdir(), 'code-reader-sidebar-'));
  t.after(() => {
    assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep));
    return rm(root, { recursive: true, force: true });
  });
  const uris = (fsPath: string) => ({ fsPath, scheme: 'file', toString: () => fsPath });
  const snapshot = 'const value = 1;\n';
  const editors = ['a.ts', 'b.ts'].map(path => ({
    document: { uri: uris(join(root, path)), getText: (): string => snapshot, isClosed: false, isDirty: false, languageId: 'typescript',
      lineCount: 2, lineAt: () => ({ text: snapshot }) },
    selection: { isEmpty: false, start: { line: 0, character: 0 }, end: { line: 0, character: 5 }, active: { line: 0 } },
    revealRange: () => undefined,
  }));
  await Promise.all(editors.map(editor => writeFile(editor.document.uri.fsPath, snapshot)));
  const [a, b] = editors;
  const noop = () => ({ dispose: () => undefined });
  const commands = new Map<string, () => Promise<void>>();
  const nativeCommands: Array<{ name: string; args: unknown[] }> = [];
  let resolveView!: (view: object) => void;
  let switchEditor!: (editor: typeof a) => void;
  let onMessage!: (message: object) => void;
  let viewState: PanelState | undefined;
  const states: PanelState[] = [];
  let streamWhileB = false;
  let confirmBeforeSend = false;
  let modalCount = 0;
  let acceptModal = false;
  const view = {
    visible: true, show: () => undefined, onDidChangeVisibility: noop, onDidDispose: noop,
    webview: {
      asWebviewUri: (uri: object) => uri, cspSource: 'test',
      onDidReceiveMessage(listener: typeof onMessage) { onMessage = listener; return noop(); },
      postMessage(message: { type: string; state?: PanelState; live?: PanelTurn }) {
        if (message.state) { viewState = message.state; states.push(message.state); }
        if (viewState?.file?.path === 'b.ts' && message.type === 'stream') {
          assert.equal(message.live, undefined, 'B 收到状态更新时不接收 A 的正文');
          streamWhileB = true;
        }
        return Promise.resolve(true);
      },
    },
  };
  const vscode = {
    Uri: { file: uris, joinPath: (uri: { fsPath: string }, ...parts: string[]) => uris(join(uri.fsPath, ...parts)) },
    env: {}, extensions: { getExtension: () => undefined }, ConfigurationTarget: { Global: 1 },
    Range: class { start = { line: 0 }; end = { line: 0 }; },
    Selection: class {},
    TextEditorRevealType: { InCenterIfOutsideViewport: 0 },
    commands: {
      registerCommand(name: string, handler: () => Promise<void>) { commands.set(name, handler); return noop(); },
      async executeCommand(name: string, ...args: unknown[]) {
        nativeCommands.push({ name, args });
        await commands.get(name)?.();
      },
    },
    window: {
      activeTextEditor: a, onDidChangeWindowState: noop,
      showWarningMessage: (_message: string, _options: object, approve: string) => {
        modalCount++;
        return Promise.resolve(acceptModal ? approve : undefined);
      },
      onDidChangeActiveTextEditor(listener: typeof switchEditor) { switchEditor = listener; return noop(); },
      registerWebviewViewProvider(id: string, provider: { resolveWebviewView(view: object): void }) {
        assert.equal(id, 'codeReader.reader');
        resolveView = view => provider.resolveWebviewView(view);
        return noop();
      },
      async showTextDocument(document: typeof a.document) {
        const editor = editors.find(item => item.document === document)!;
        this.activeTextEditor = editor;
        switchEditor(editor);
        return editor;
      },
    },
    workspace: {
      getConfiguration: () => ({
        get: (key: string, fallback?: unknown) => key === 'confirmBeforeSend' ? confirmBeforeSend : fallback,
        update: async (key: string, value: boolean, destination: number) => {
          assert.equal(key, 'confirmBeforeSend'); assert.equal(destination, 1); confirmBeforeSend = value;
        },
      }),
      getWorkspaceFolder: () => ({ uri: uris(root) }),
      openTextDocument(uri: typeof a.document.uri) { return Promise.resolve(editors.find(item => item.document.uri.fsPath === uri.fsPath)!.document); },
      onDidSaveTextDocument: noop, onDidCreateFiles: noop, onDidDeleteFiles: noop, onDidRenameFiles: noop,
      onDidChangeWorkspaceFolders: noop,
      onDidChangeConfiguration: noop,
    },
  };
  const choice = { provider: 'qoder', route: 'official', model: 'Efficient' } as const;
  const turn: PanelTurn = {
    id: 'a-first', conversationId: 'a', root, path: 'a.ts', startLine: 1, endLine: 1, body: 'Earlier A answer',
    quiz: { question: 'Quiz?', concepts: [] }, feedback: 'Verified quiz feedback', studentAnswer: 'Saved answer',
    answered: true, revealed: true, correct: true, choice, status: 'completed',
    sources: [{ path: 'b.ts', startLine: 1, endLine: 1, role: 'reference' }],
  };
  const saved = new Map<string, Conversation>([
    ['a', { id: 'a', root, path: 'a.ts', title: 'a.ts', updated: '', draft: '', archived: false, turns: [turn] }],
    ['b', { id: 'b', root, path: 'b.ts', title: 'b.ts', updated: '', draft: 'Saved B draft', archived: false, turns: [] }],
  ]);
  let requestId = '';
  let finishUnsaved!: () => void;
  let finishCancelled!: () => void;
  let finish!: () => void;
  let finishFailed!: () => void;
  let finishGrade!: () => void;
  let issueApproval = false;
  let duplicateApproval = false;
  let mismatchedQuote = false;
  let changeSnapshot = false;
  let approvedCount = 0;
  let quizTypesAvailable = true;
  let delta!: () => void;
  const calls: string[] = [];
  class FakeBackend {
    running = true;
    open = true;
    async session() { return this; }
    async stop() {}
    async call(method: string, params: Partial<FileTarget> & {
      id?: string; draft?: string; conversationId?: string; requestId?: string; choice?: { model: string };
    } = {},
      event?: (message: { id: string; type: string; data: object }) => void, id = ''): Promise<unknown> {
      calls.push(method);
      if (method === 'settings.get') return {
        config: { qoderModel: 'Efficient', projectPolicies: {},
          roleBindings: { daily: { ...choice, model: 'DailyModel' }, project: { ...choice, model: 'OverviewModel' } } },
        keyStatus: {}, teachingCapabilities: { quizTypes: quizTypesAvailable },
      };
      if (method === 'conversation.open') return structuredClone(saved.get(params.path?.slice(0, 1) ?? '') || null);
      if (method === 'conversation.get') return structuredClone(saved.get(params.id!));
      if (method === 'conversation.draft') { saved.get(params.id!)!.draft = params.draft!; return {}; }
      if (method === 'approve') { assert.equal(params.requestId, requestId); approvedCount++; return {}; }
      if (method === 'cancel') {
        assert.equal(params.requestId, requestId, '取消只发给原本的请求');
        finishCancelled();
        return {};
      }
      if (method === 'grade') {
        requestId = id;
        return new Promise(resolve => {
          finishGrade = () => resolve({ conversationId: 'a', sessionId: 'a-first', status: 'completed' });
          event?.({ type: 'approvalRequired', id, data: { requestId: id, choice, quote: {
            ...choice, estimatedInputTokens: 100, maxOutputTokens: 100, estimatedMaxCost: null, currency: null, note: 'Fake grade quote', requiresConfirmation: true,
          } } });
        });
      }
      if (method === 'explain') {
        requestId = id;
        assert.equal(params.conversationId, 'a');
        assert.equal(params.choice?.model, 'DailyModel', '文件解释使用日常绑定模型');
        event?.({ type: 'context', id, data: { conversationId: 'a', sessionId: 'a-next', sources: [], warnings: [] } });
        delta = () => event?.({ type: 'text', id, data: { delta: 'A-file answer' } });
        return new Promise(resolve => {
          finishCancelled = () => resolve({ conversationId: 'a', sessionId: 'a-next', status: 'cancelled' });
          finishFailed = () => resolve({ conversationId: 'a', sessionId: 'a-next', status: 'failed', quizError: '模型没有交付完整的检验题元数据' });
          finishUnsaved = () => resolve({ conversationId: 'a', sessionId: 'a-next', status: 'completed', saved: false });
          finish = () => {
            saved.get('a')!.turns.push({ ...turn, id: 'a-next', body: 'A-file answer', quiz: null, feedback: null });
            resolve({ conversationId: 'a', sessionId: 'a-next', status: 'completed' });
          };
          if (issueApproval) {
            if (changeSnapshot) a.document.getText = () => snapshot + '// changed';
            const selected = { ...choice, model: params.choice!.model! };
            const approval = { type: 'approvalRequired', id, data: { requestId: id, choice: selected, quote: {
              ...selected, model: mismatchedQuote ? 'UnexpectedModel' : selected.model,
              estimatedInputTokens: 100, maxOutputTokens: 100, estimatedMaxCost: null, currency: null, note: 'Fake quote', requiresConfirmation: true,
            } } };
            event?.(approval);
            if (duplicateApproval) event?.(approval);
          }
        });
      }
      throw new Error(`Unexpected RPC ${method}`);
    }
  }
  const build = (createRequire(__filename)('esbuild') as { build(options: BuildOptions): Promise<{ outputFiles: Array<{ text: string }> }> }).build;
  const { outputFiles } = await build({
    entryPoints: [resolve(__dirname, '../../src/extension.ts')], platform: 'node', format: 'cjs', bundle: true, write: false,
    plugins: [{ name: 'sidebar-host-stubs', setup(build) {
      build.onResolve({ filter: /^(vscode|\.\/backend)$/ }, ({ path }) => ({ path, namespace: 'host-test' }));
      build.onLoad({ filter: /.*/, namespace: 'host-test' }, ({ path }) => ({ contents:
        `module.exports = globalThis[Symbol.for('code-reader-sidebar-test')].${path === 'vscode' ? 'vscode' : 'backend'};` }));
    } }],
  });
  const hook = Symbol.for('code-reader-sidebar-test');
  const globals = globalThis as unknown as Record<symbol, object>;
  globals[hook] = { vscode, backend: { Backend: FakeBackend } };
  const bundle = { exports: {} as { activate(context: object): void; deactivate(): Promise<void> } };
  try {
    new Function('module', 'exports', 'require', outputFiles[0].text)(bundle, bundle.exports, createRequire(__filename));
  } finally {
    delete globals[hook];
  }
  const mockContext = () => ({ globalStorageUri: uris(root), extensionUri: uris(root), extensionPath: root, subscriptions: [] });
  const start = () => {
    bundle.exports.activate(mockContext());
    resolveView(view);
    onMessage({ type: 'ready' });
  };
  const messages = (path: string, count: number) => viewState?.file?.path === path && viewState.conversation?.turns.length === count;
  start();
  await until(() => messages('a.ts', 1));
  await commands.get('codeReader.moveToRight')!();
  assert.deepEqual(nativeCommands.at(-1), { name: 'workbench.action.moveFocusedView', args: ['codeReader.reader'] },
    '位置选择只针对代码伴读，不操作Claude或其他视图');
  onMessage({ type: 'draft', key: viewState?.key, draft: 'Unsent A draft', edit: 1 });
  const request = commands.get('codeReader.explainSelection')!();
  await until(() => Boolean(finish));
  await vscode.window.showTextDocument(b.document);
  await until(() => messages('b.ts', 0));
  delta();
  await until(() => saved.get('a')?.draft === 'Unsent A draft');
  await new Promise(resolve => setTimeout(resolve, 145));
  finish();
  await request;
  assert.ok(states.filter(state => state.file?.path === 'b.ts').every(state => !state.live?.body && !state.conversation?.turns.length));
  await vscode.window.showTextDocument(a.document);
  await until(() => messages('a.ts', 2));
  assert.equal(viewState?.draft, 'Unsent A draft');
  assert.equal(viewState?.conversation?.turns[1].body, 'A-file answer');

  onMessage({ type: 'jump', key: viewState?.key, id: 'a-first', path: 'b.ts', startLine: 1, endLine: 1 });
  await until(() => viewState?.reference?.path === 'b.ts');
  assert.equal(viewState?.file?.path, 'a.ts');
  onMessage({ type: 'enterReference', key: viewState?.key });
  await until(() => messages('b.ts', 0));
  assert.equal(viewState?.draft, 'Saved B draft');

  await bundle.exports.deactivate();
  vscode.window.activeTextEditor = a;
  start();
  await until(() => messages('a.ts', 2));
  assert.equal(viewState?.draft, 'Unsent A draft');
  const [quizTurn] = viewState!.conversation!.turns;
  assert.equal(quizTurn.studentAnswer, 'Saved answer');
  assert.equal(quizTurn.correct, true);
  assert.equal(quizTurn.revealed, true);
  const firstRequest = requestId;
  const nextRequest = commands.get('codeReader.explainSelection')!();
  await until(() => requestId !== firstRequest);
  await vscode.window.showTextDocument(b.document);
  await until(() => messages('b.ts', 0));
  onMessage({ type: 'cancel', id: firstRequest });
  onMessage({ type: 'cancel', id: viewState?.active?.id });
  await nextRequest;
  assert.equal(calls.filter(method => method === 'cancel').length, 1);
  await vscode.window.showTextDocument(a.document);
  await until(() => messages('a.ts', 2) && !viewState?.active);
  const lastRequest = requestId;
  onMessage({ type: 'explain', mode: 'ask', key: viewState?.key, question: viewState?.draft, edit: viewState?.draftEdit });
  await until(() => requestId !== lastRequest);
  finishUnsaved();
  await until(() => !viewState?.active);
  assert.equal(viewState?.draft, 'Unsent A draft', '终局保存失败时保留草稿');
  assert.match(viewState?.error ?? '', /未能保存/);
  assert.equal(saved.get('a')?.draft, 'Unsent A draft');
  const beforeFailure = requestId;
  const failedRequest = commands.get('codeReader.explainSelection')!();
  await until(() => requestId !== beforeFailure);
  finishFailed();
  await failedRequest;
  assert.match(viewState?.status ?? '', /请求未完成/);
  assert.doesNotMatch(viewState?.status ?? '', /检验题元数据/, '生成失败时不附加误导性的缺题错误');
  assert.ok(calls.every(method => ['settings.get', 'conversation.open', 'conversation.get', 'conversation.draft', 'explain', 'cancel'].includes(method)));
  issueApproval = true;
  duplicateApproval = true;
  const direct = commands.get('codeReader.explainSelection')!();
  await until(() => approvedCount === 1);
  finishFailed(); await direct;
  assert.equal(modalCount, 0, '默认点击即提交，不再二次弹窗');
  assert.equal(approvedCount, 1, '重复报价事件不能重复提交');
  assert.match(viewState?.requestInfo ?? '', /DailyModel/);
  assert.match(viewState?.requestInfo ?? '', /预计费用上限/);
  onMessage({ type: 'grade', key: viewState?.key, id: 'a-first', answer: 'answer' });
  await until(() => approvedCount === 2);
  finishGrade(); await until(() => !viewState?.active);
  assert.equal(modalCount, 0, '答题反馈也使用点击即提交');
  onMessage({ type: 'confirmationPreference', enabled: true });
  await until(() => viewState?.confirmBeforeSend === true);
  acceptModal = true;
  const confirmed = commands.get('codeReader.explainSelection')!();
  await until(() => approvedCount === 3);
  finishFailed(); await confirmed;
  assert.equal(modalCount, 1, '用户开启后才弹出确认');
  acceptModal = false;
  const cancelled = commands.get('codeReader.explainSelection')!();
  await cancelled;
  assert.equal(approvedCount, 3, '取消确认不能提交');
  onMessage({ type: 'confirmationPreference', enabled: false });
  await until(() => viewState?.confirmBeforeSend === false);
  mismatchedQuote = true;
  await commands.get('codeReader.explainSelection')!();
  assert.equal(approvedCount, 3, '直接发送也拒绝模型不符的报价');
  assert.match(viewState?.error ?? '', /模型通道不一致/);
  mismatchedQuote = false;
  changeSnapshot = true;
  await commands.get('codeReader.explainSelection')!();
  a.document.getText = () => snapshot;
  assert.equal(approvedCount, 3, '直接发送仍核对源码是否变化');
  assert.match(viewState?.error ?? '', /代码已变化/);
  await bundle.exports.deactivate();
  quizTypesAvailable = false;
  start();
  await until(() => viewState?.settings?.teachingCapabilities?.quizTypes === false);
  const explanationsBefore = calls.filter(method => method === 'explain').length;
  await commands.get('codeReader.explainSelection')!();
  assert.match(viewState?.error ?? '', /后台仍是旧版本/);
  assert.equal(calls.filter(method => method === 'explain').length, explanationsBefore, '旧后台不能静默忽略题型后继续收费生成');
  await bundle.exports.deactivate();
});

async function until(condition: () => unknown) {
  const deadline = Date.now() + 3000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, '等待侧栏状态超时');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
