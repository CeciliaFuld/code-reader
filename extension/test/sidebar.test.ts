import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import test from 'node:test';
import type { BuildOptions } from 'esbuild';
import { pricedModel, pricedModels, type Config, type Conversation, type FileTarget, type PanelState, type PanelTurn } from '../src/protocol';

test('同一官方连接可选两个已定价模型，不把未知模型退回便宜模型', () => {
  const route = { baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash', currency: 'USD', inputPerMillion: 0.3, outputPerMillion: 1.2,
    modelPrices: {
      'deepseek-v4-pro': { inputPerMillion: 1.32, outputPerMillion: 3.96, cacheHitPerMillion: 0.06 },
      'deepseek-flash': { inputPerMillion: 0.3, outputPerMillion: 1.2, cacheHitPerMillion: 0.05 },
      unknown: { inputPerMillion: null, outputPerMillion: null },
      'cache-only': { inputPerMillion: null, outputPerMillion: null, cacheHitPerMillion: 0.1 },
    } };
  const config: Config = { qoderPath: 'qodercli', qoderRegion: 'international', qoderModel: 'Efficient', routes: { official: route, relay: { ...route, baseUrl: '' } }, projectPolicies: {}, dailyLimit: null, monthlyLimit: null, maxOutputTokens: 1800 };
  assert.deepEqual(pricedModels(config, { provider: 'deepseek', route: 'official' }), ['deepseek-flash', 'deepseek-v4-pro']);
  assert.equal(pricedModel(config, { provider: 'deepseek', route: 'official', model: 'deepseek-v4-pro' }), 'deepseek-v4-pro');
  assert.equal(pricedModel(config, { provider: 'deepseek', route: 'official', model: 'unknown' }), '');
  assert.equal(pricedModel(config, { provider: 'deepseek', route: 'official', model: 'cache-only' }), '', '只有缓存单价不能启用模型');
});

test('自定义 API 的多个已定价模型都可选择，未定价模型保持不可用', () => {
  const route = { baseUrl: 'https://example.test/v1', model: 'default', currency: 'CNY', inputPerMillion: 1, outputPerMillion: 2,
    modelPrices: { other: { inputPerMillion: 3, outputPerMillion: 4 }, pending: { inputPerMillion: null, outputPerMillion: null } } };
  const config: Config = { qoderPath: 'qodercli', qoderRegion: 'international', qoderModel: 'Efficient',
    routes: { official: route, relay: route }, projectPolicies: {}, dailyLimit: null, monthlyLimit: null, maxOutputTokens: 1800,
    connections: [{ ...route, id: 'custom', name: 'API', protocol: 'responses' }] };
  assert.deepEqual(pricedModels(config, { provider: 'api', route: 'custom' }), ['default', 'other']);
  assert.equal(pricedModel(config, { provider: 'api', route: 'custom', model: 'other' }), 'other');
  assert.equal(pricedModel(config, { provider: 'api', route: 'custom', model: 'pending' }), '');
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
    visible: true, show: () => undefined, onDidChangeVisibility: noop, onDidChangeViewState: noop, onDidDispose: noop, reveal: () => undefined,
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
    ViewColumn: { Beside: -2 }, env: {}, extensions: { getExtension: () => undefined }, ConfigurationTarget: { Global: 1 },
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
      createWebviewPanel: () => view,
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
  let finishNewConversation: (() => void) | undefined;
  const newConversationId = 'a-new';
  let sessionTurnId = 'a-next';
  let finishMemory: (() => void) | undefined;
  let explainMemoryError: string | null = null;
  let issueApproval = false;
  let duplicateApproval = false;
  let mismatchedQuote = false;
  let changeSnapshot = false;
  let forceQuoteConfirmation = false;
  let approvedCount = 0;
  let quizTypesAvailable = true;
  let dailyModel = 'DailyModel';
  let summaryRoot = '';
  let forceSummaryConfirmation = false;
  let summaryModel = '';
  let summaryWarnings: { frameworkError?: string | null; memoryError?: string | null } = {};
  let summaryResolve: ((value: unknown) => void) | undefined;
  let summaryEvent: ((message: { id: string; type: string; data: object }) => void) | undefined;
  const apiRoute = { baseUrl: 'https://example.test/v1', model: 'default', currency: 'CNY', inputPerMillion: 1, outputPerMillion: 2,
    modelPrices: { alternate: { inputPerMillion: 3, outputPerMillion: 4 } } };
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
          routes: {}, connections: [{ ...apiRoute, id: 'custom', name: 'API', protocol: 'responses' }],
          roleBindings: { daily: { ...choice, model: dailyModel }, project: { ...choice, model: 'OverviewModel' } } },
        keyStatus: {}, teachingCapabilities: { quizTypes: quizTypesAvailable },
      };
      if (method === 'conversation.open') return structuredClone(saved.get(params.path?.slice(0, 1) ?? '') || null);
      if (method === 'conversation.get') return structuredClone(saved.get(params.id!));
      if (method === 'conversation.draft') { saved.get(params.id!)!.draft = params.draft!; return {}; }
      if (method === 'conversation.new') {
        // 延迟返回，用于验证切换对话期间收到草稿与发送意图时的行为。
        return new Promise(resolve => {
          finishNewConversation = () => {
            saved.set(newConversationId, {
              id: newConversationId, root: params.root!, path: params.path!, title: 'a.ts', updated: '', draft: '', archived: false, turns: [],
            });
            resolve(structuredClone(saved.get(newConversationId)));
          };
        });
      }
      if (method === 'index') return { projectId: 'project', files: 2, symbols: 2, warnings: [], skipped: 0, durationMs: 1, truncated: false, mapPath: '' };
      if (method === 'memory.list') return { items: [], hasMore: false };
      if (method === 'project.summarize') {
        summaryRoot = params.root!;
        summaryModel = params.choice!.model;
        summaryEvent = event;
        requestId = id;
        return new Promise(resolve => {
          summaryResolve = resolve;
          const selected = { ...choice, model: summaryModel };
          event?.({ type: 'approvalRequired', id, data: { requestId: id, choice: selected, quote: {
            ...selected, estimatedInputTokens: 100, maxOutputTokens: 100, estimatedMaxCost: 0.03974652000000001, currency: 'USD', note: '', requiresConfirmation: true, mustConfirm: forceSummaryConfirmation,
          } } });
        });
      }
      if (method === 'approve' && summaryResolve) {
        summaryEvent?.({ type: 'text', id: requestId, data: { delta: '# Project overview' } });
        summaryResolve({ status: 'completed', frameworkPath: summaryWarnings.frameworkError ? null : 'fixture/项目知识框架.md', ...summaryWarnings });
        summaryResolve = undefined;
        return {};
      }
      if (method === 'cancel' && summaryResolve) {
        summaryResolve({ status: 'cancelled' }); summaryResolve = undefined; return {};
      }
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
        event?.({ type: 'context', id, data: { conversationId: 'a', sessionId: sessionTurnId, sources: [], warnings: [] } });
        delta = () => event?.({ type: 'text', id, data: { delta: 'A-file answer' } });
        return new Promise(resolve => {
          finishCancelled = () => resolve({ conversationId: 'a', sessionId: sessionTurnId, status: 'cancelled' });
          finishFailed = () => resolve({ conversationId: 'a', sessionId: sessionTurnId, status: 'failed', quizError: '模型没有交付完整的检验题元数据' });
          finishUnsaved = () => resolve({ conversationId: 'a', sessionId: sessionTurnId, status: 'completed', saved: false });
          finish = () => {
            saved.get('a')!.turns.push({ ...turn, id: sessionTurnId, body: 'A-file answer', quiz: null, feedback: null });
            resolve({ conversationId: 'a', sessionId: sessionTurnId, status: 'completed' });
          };
          finishMemory = () => {
            saved.get('a')!.turns.push({ ...turn, id: sessionTurnId, body: 'A-memory answer', quiz: null, feedback: null });
            resolve({ conversationId: 'a', sessionId: sessionTurnId, status: 'completed', memoryError: explainMemoryError });
          };
          if (issueApproval) {
            if (changeSnapshot) a.document.getText = () => snapshot + '// changed';
            const selected = { ...choice, model: params.choice!.model! };
            const approval = { type: 'approvalRequired', id, data: { requestId: id, choice: selected, quote: {
              ...selected, model: mismatchedQuote ? 'UnexpectedModel' : selected.model,
              estimatedInputTokens: 100, maxOutputTokens: 100, estimatedMaxCost: null, currency: null, note: 'Fake quote', requiresConfirmation: true, mustConfirm: forceQuoteConfirmation,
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
  const workspaceValues = new Map<string, unknown>();
  const workspaceState = {
    get: (key: string) => workspaceValues.get(key),
    keys: () => [...workspaceValues.keys()],
    update: async (key: string, value: unknown) => {
      // 与 VS Code Memento 一致：value 为 undefined 时删除该键。
      if (value === undefined) workspaceValues.delete(key);
      else workspaceValues.set(key, value);
    },
  };
  const mockContext = () => ({ workspaceState, globalStorageUri: uris(root), extensionUri: uris(root), extensionPath: root, subscriptions: [] });
  const start = () => {
    bundle.exports.activate(mockContext());
    void commands.get('codeReader.open')!();
    onMessage({ type: 'ready' });
  };
  const messages = (path: string, count: number) => viewState?.file?.path === path && viewState.conversation?.turns.length === count;
  start();
  await until(() => messages('a.ts', 1));
  await commands.get('codeReader.moveToRight')!();
  assert.ok(nativeCommands.every(item => !item.name.startsWith('workbench.action.move')), '独立阅读页不移动原生聊天或其他视图');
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
  assert.match(viewState?.requestInfo ?? '', /参考费用估算/);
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
  changeSnapshot = false;
  forceQuoteConfirmation = true;
  const previousModals = modalCount;
  await commands.get('codeReader.explainSelection')!();
  assert.equal(modalCount, previousModals + 1, '费用未知模式即使关闭日常确认也必须弹窗');
  assert.equal(approvedCount, 3, '取消未知费用确认不能发送');
  forceQuoteConfirmation = false;
  // 讲解已保存但记忆摘录未写入时，完成状态保留明确告警。
  sessionTurnId = 'a-memory';
  explainMemoryError = '磁盘空间不足';
  finishMemory = undefined;
  const memoryExplain = commands.get('codeReader.explainSelection')!();
  await until(() => Boolean(finishMemory));
  finishMemory!();
  await memoryExplain;
  assert.match(viewState?.status ?? '', /已完成。/);
  assert.match(viewState?.status ?? '', /记忆摘录未写入：磁盘空间不足/);
  assert.equal(viewState?.conversation?.turns.at(-1)?.id, 'a-memory');
  await bundle.exports.deactivate();
  quizTypesAvailable = false;
  start();
  await until(() => viewState?.settings?.teachingCapabilities?.quizTypes === false);
  const explanationsBefore = calls.filter(method => method === 'explain').length;
  await commands.get('codeReader.explainSelection')!();
  assert.match(viewState?.error ?? '', /后台仍是旧版本/);
  assert.equal(calls.filter(method => method === 'explain').length, explanationsBefore, '旧后台不能静默忽略题型后继续收费生成');
  // 改日常角色前先为当前项目保存一个自定义模型，验证角色变更会清理旧选择。
  const modelKey = 'model:' + root.replace(/\\/g, '/').toLowerCase();
  onMessage({ type: 'choice', choice: { provider: 'api', route: 'custom', model: 'default' } });
  await until(() => viewState?.choice.model === 'default');
  assert.equal((workspaceValues.get(modelKey) as { choice?: { model?: string }; daily?: { model?: string } })?.choice?.model, 'default');
  assert.equal((workspaceValues.get(modelKey) as { daily?: { model?: string } })?.daily?.model, 'DailyModel', '保存条目带日常角色快照');
  // 管理器更改默认角色后，发送前读取的新配置必须生效。
  dailyModel = 'ChangedDaily';
  onMessage({ type: 'refreshSettings' });
  await until(() => viewState?.choice.model === 'ChangedDaily');
  assert.equal(workspaceValues.has(modelKey), false, '改日常角色后清理旧的项目自定义模型');
  onMessage({ type: 'choice', choice: { provider: 'api', route: 'custom', model: 'alternate' } });
  await until(() => viewState?.choice.model === 'alternate');
  // 旧版本只保存纯 Choice（无 daily 快照）：升级后仍应恢复该项目的自定义模型。
  workspaceValues.set(modelKey, { provider: 'api', route: 'custom', model: 'alternate' });
  await bundle.exports.deactivate();
  start();
  await until(() => viewState?.choice.model === 'alternate');
  assert.equal(viewState?.choice.provider, 'api', '重开后恢复本项目选择的非默认 API 模型');
  const secondRoot = join(root, 'second-project');
  await mkdir(secondRoot);
  vscode.workspace.getWorkspaceFolder = (uri?: { fsPath: string }) => ({ uri: uris(uri?.fsPath.startsWith(secondRoot) ? secondRoot : root) });
  const originalBPath = b.document.uri.fsPath;
  b.document.uri = uris(join(secondRoot, 'b.ts'));
  await writeFile(b.document.uri.fsPath, snapshot);
  await vscode.window.showTextDocument(b.document);
  await until(() => viewState?.root === secondRoot);
  assert.equal(viewState?.choice.model, 'ChangedDaily', '新项目使用管理器日常角色');
  await vscode.window.showTextDocument(a.document);
  await until(() => viewState?.root === root);
  assert.equal(viewState?.choice.model, 'alternate', '返回原项目恢复该项目的模型');
  b.document.uri = uris(originalBPath);
  // 切换对话期间：立即通知页面 changing；期间收到的草稿暂存、不写旧对话，切换结束后保存；发送/评分明确报错。
  const switchingKey = viewState?.key;
  assert.ok(switchingKey);
  const explainCallsBefore = calls.filter(method => method === 'explain').length;
  const gradeCallsBefore = calls.filter(method => method === 'grade').length;
  onMessage({ type: 'new', key: switchingKey });
  assert.equal(viewState?.changing, true, '开始切换对话立即通知页面');
  await until(() => Boolean(finishNewConversation));
  onMessage({ type: 'draft', key: switchingKey, draft: 'Typed while switching', edit: 2 });
  onMessage({ type: 'explain', mode: 'ask', key: switchingKey, question: 'during switch', edit: 2 });
  await until(() => /当前对话正在更新/.test(viewState?.error ?? ''));
  assert.equal(calls.filter(method => method === 'explain').length, explainCallsBefore, '对话更新期间拒绝发起讲解并报错');
  onMessage({ type: 'grade', key: switchingKey, id: 'a-first', answer: 'answer' });
  await until(() => /当前对话正在更新/.test(viewState?.error ?? ''));
  assert.equal(calls.filter(method => method === 'grade').length, gradeCallsBefore, '对话更新期间拒绝提交评分并报错');
  finishNewConversation!();
  await until(() => viewState?.changing === false && viewState?.conversation?.id === newConversationId);
  await until(() => saved.get(newConversationId)?.draft === 'Typed while switching');
  assert.equal(saved.get('a')?.draft, 'Unsent A draft', '切换期间的新草稿不写入旧对话');
  assert.match(viewState?.draft ?? '', /Typed while switching/);
  const beforeProjectModals = modalCount;
  acceptModal = false;
  await commands.get('codeReader.createProjectMemory')!();
  assert.equal(modalCount, beforeProjectModals, '关闭确认时，点击项目创建直接提交');
  assert.match(viewState?.summary?.quoteInfo ?? '', /0\.0397465 USD/, '页面保留报价且去除浮点尾数');
  assert.equal(viewState?.summary?.body, '# Project overview');
  onMessage({ type: 'confirmationPreference', enabled: true });
  await until(() => viewState?.confirmBeforeSend === true);
  const cancelledMemory = commands.get('codeReader.createProjectMemory')!();
  await cancelledMemory;
  assert.equal(viewState?.summary?.status, '已取消创建。');
  acceptModal = true;
  await commands.get('codeReader.createProjectMemory')!();
  assert.equal(summaryRoot, root);
  assert.equal(summaryModel, 'OverviewModel', '创建项目记忆使用项目角色，不受日常模型切换影响');
  assert.equal(viewState?.summary?.body, '# Project overview');
  assert.equal(viewState?.summary?.frameworkPath, 'fixture/项目知识框架.md');
  assert.equal(viewState?.summary?.status, '项目总览已保存到共享记忆库与知识框架文件。');
  assert.equal(viewState?.summary?.running, false);
  assert.equal(modalCount, beforeProjectModals + 2, '开启确认后项目创建仍可取消或确认');
  onMessage({ type: 'confirmationPreference', enabled: false });
  await until(() => viewState?.confirmBeforeSend === false);
  forceSummaryConfirmation = true;
  acceptModal = false;
  await commands.get('codeReader.createProjectMemory')!();
  assert.equal(modalCount, beforeProjectModals + 3, '未知费用的项目创建仍强制确认');
  assert.equal(viewState?.summary?.status, '已取消创建。');
  // 项目总览部分写入失败时保留明确告警，不能被“已保存”覆盖。
  forceSummaryConfirmation = false;
  acceptModal = false;
  summaryWarnings = { frameworkError: '权限不足', memoryError: '记忆库写入失败' };
  await commands.get('codeReader.createProjectMemory')!();
  const warnedStatus = viewState?.summary?.status ?? '';
  assert.match(warnedStatus, /项目总览已保存到共享记忆库/);
  assert.match(warnedStatus, /警告/);
  assert.match(warnedStatus, /知识框架文件未写入：权限不足/);
  assert.match(warnedStatus, /记忆摘录未写入：记忆库写入失败/);
  await bundle.exports.deactivate();
});

async function until(condition: () => unknown) {
  const deadline = Date.now() + 3000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, '等待侧栏状态超时');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
