
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import * as vscode from 'vscode';
import { Backend, type Connection } from './backend';
import { parseSavedChoice, sameChoice, type SavedModelChoice } from './model-choice';
import { launcherHtml, panelHtml } from './panel';
import { choiceLabel, defaultTeaching, messageOf, pricedModel, isChineseWorkBuddyModel, thinkingLabel } from './protocol';
import type {
  ApprovalRequired, Choice, ContextPackage, Conversation, ConversationList, Done, FileTarget,
  IndexReport, Models, PanelState, PanelTurn, QoderManual, Quiz, Reply, RequestUsage, Reveal, Route, Selection,
  Settings, SourceRef, Tab, TeachingOptions, Usage, ProjectSummary,
} from './protocol';
import { insideRoot, maxSnapshotBytes, sameRoot, snapshotHash, sourceFile, trackable } from './source';
import { mergeLatestConversation, mergeOlderPage, patchConversationTurn, turnPatch } from './turns';

const viewId = 'codeReader.reader';
const pageSize = 30;
const cacheSize = 8;
let controller: Reader | undefined;

export function activate(context: vscode.ExtensionContext) {
  controller = new Reader(context);
  const reader = controller;
  const commands = {
    explainSelection: () => reader.explain('selection'),
    explainFunction: () => reader.explain('function'),
    ask: () => reader.ask(),
    open: () => reader.open(),
    moveToRight: () => reader.moveToRight(),
    settings: () => reader.open('settings'),
    indexProject: () => reader.index(),
    createProjectMemory: () => reader.createProjectMemory(),
    manager: () => reader.openManager(),
  };
  for (const [name, run] of Object.entries(commands)) {
    context.subscriptions.push(vscode.commands.registerCommand(`codeReader.${name}`, () => reader.runCommand(run)));
  }
  context.subscriptions.push(vscode.window.registerWebviewViewProvider(viewId, reader), reader);
}

export async function deactivate() { await controller?.stop(); }

type EditorMode = 'selection' | 'function' | 'ask';
type Dialog = FileTarget & {
  key: string;
  data?: Conversation | null;
  lookup?: Promise<void>;
  revision: number;
  draft?: string;
  edit: number;
  savedEdit: number;
  draftTimer?: NodeJS.Timeout;
  draftWrite?: Promise<void>;
  optionsWrite?: Promise<void>;
  changing?: boolean;
  paging?: boolean;
  history?: ConversationList;
  solutions: Map<string, Reveal>;
  status: string;
  error: string;
  requestInfo?: string;
};
type Operation = {
  id: string;
  dialog: Dialog;
  conversationId?: string;
  turnId?: string;
  turn?: PanelTurn;
  status: string;
  ending: boolean;
  sent: boolean;
  connection?: Connection;
  approvalSeen: boolean;
};
type GitChange = { uri: vscode.Uri; originalUri?: vscode.Uri };
type GitApi = {
  getRepository(uri: vscode.Uri): {
    state: { HEAD?: { commit?: string }; indexChanges: GitChange[]; workingTreeChanges: GitChange[]; untrackedChanges?: GitChange[] };
  } | null;
};

class Reader implements vscode.Disposable, vscode.WebviewViewProvider {
  private readonly backend: Backend;
  private readonly listeners: vscode.Disposable[];
  private readonly projects = new Map<string, Set<string>>();
  private readonly refreshOverflow = new Set<string>();
  private readonly indexedHeads = new Map<string, string>();
  private readonly dialogs = new Map<string, Dialog>();
  private lastEditor = vscode.window.activeTextEditor;
  private panel?: vscode.WebviewPanel;
  private panelReady = false;
  private root = '';
  private current?: Dialog;
  private reference?: FileTarget & SourceRef;
  private operation?: Operation;
  private refreshTimer?: NodeJS.Timeout;
  private paintTimer?: NodeJS.Timeout;
  private refreshing?: Promise<void>;
  private settingsLoad?: Promise<void>;
  private indexing = false;
  private reconnecting = false;
  private customChoice = false;
  // 项目自定义模型对应的日常角色快照；日常角色变化后据此失效旧选择。
  private choiceBase?: Choice | null;
  private readonly choiceKeys = new Set<string>();
  private summary?: ProjectSummary;
  private summaryRequest?: { id: string; connection?: Connection; ending: boolean; approvalSeen: boolean };
  private state: Pick<PanelState, 'tab' | 'status' | 'error' | 'busy' | 'choice' | 'settings' | 'index' | 'models' | 'usage' | 'projectPolicy'> = {
    tab: 'read', status: '', error: '', busy: false,
    choice: { provider: 'qoder', route: 'official', model: 'Efficient' },
  };

  constructor(private readonly context: vscode.ExtensionContext) {
    this.backend = new Backend(join(context.globalStorageUri.fsPath, 'backend'), () =>
      join(context.extensionPath, 'bin', process.platform === 'win32' ? 'code-reader-backend.exe' : 'code-reader-backend'),
    () => this.configuration('dataDir'), () => this.configuration('backendPath'));
    this.listeners = [
      vscode.window.onDidChangeActiveTextEditor(editor => {
        if (!editor) return;
        this.lastEditor = editor;
        if (this.panel?.visible) void this.run(() => this.follow(editor));
      }),
      vscode.window.onDidChangeWindowState(event => {
        if (event.focused && this.panel?.visible) void this.run(() => this.loadSettings(true));
      }),
      vscode.workspace.onDidChangeConfiguration(event => {
        if (event.affectsConfiguration('codeReader.confirmBeforeSend')) this.paint();
        if (!(event.affectsConfiguration('codeReader.backendPath') || event.affectsConfiguration('codeReader.dataDir')) ||
            !this.backend.connectionIssue) return;
        if (this.panel?.visible) void this.run(() => this.reconnect());
        else this.backend.clearStartupFailure();
      }),
      vscode.workspace.onDidSaveTextDocument(document => this.queueRefresh(document.uri)),
      vscode.workspace.onDidCreateFiles(event => event.files.forEach(uri => this.queueRefresh(uri))),
      vscode.workspace.onDidDeleteFiles(event => event.files.forEach(uri => this.queueRefresh(uri))),
      vscode.workspace.onDidRenameFiles(event => {
        for (const { oldUri, newUri } of event.files) {
          this.queueRefresh(oldUri);
          this.queueRefresh(newUri);
          void this.run(() => this.rename(oldUri, newUri));
        }
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(event => {
        for (const folder of event.removed) {
          this.projects.delete(folder.uri.fsPath);
          this.refreshOverflow.delete(folder.uri.fsPath);
          this.indexedHeads.delete(folder.uri.fsPath);
        }
        if (this.current && event.removed.some(folder => sameRoot(folder.uri.fsPath, this.current!.root))) {
          this.selectFile(undefined);
          this.useRoot('');
          this.paint();
        }
      }),
    ];
  }

  dispose() {
    for (const listener of this.listeners) listener.dispose();
    clearTimeout(this.refreshTimer);
    clearTimeout(this.paintTimer);
  }

  async stop() {
    try {
      await Promise.allSettled([...this.dialogs.values()].map(dialog => this.flushDraft(dialog)));
    } finally {
      await this.backend.stop();
    }
  }

  runCommand(action: () => Promise<void>) {
    this.state.error = '';
    return this.run(action, true);
  }

  async run(action: () => Promise<void>, notify = false) {
    try {
      if (vscode.env.remoteName) throw new Error('请在本地 VS Code 窗口打开项目。当前窗口使用了远程扩展宿主。');
      await action();
    } catch (error) {
      this.state.error = messageOf(error);
      if (notify && !this.panel?.visible) void vscode.window.showErrorMessage(this.state.error);
    } finally {
      this.paint();
    }
  }

  resolveWebviewView(view: vscode.WebviewView) {
    // 活动栏只提供独立入口，避免旧安装中被移动到原生聊天容器后继续混排。
    view.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'media')] };
    view.webview.html = launcherHtml(view.webview, this.context.extensionUri);
    const listener = view.webview.onDidReceiveMessage(message => {
      if (message?.type === 'open') void this.run(() => this.open(), true);
      if (message?.type === 'createProjectMemory') void this.run(() => this.createProjectMemory(), true);
      if (message?.type === 'manager') void this.run(() => this.openManager(), true);
    });
    view.onDidDispose(() => listener.dispose());
  }

  private mountPanel(view: vscode.WebviewPanel) {
    this.panel = view;
    this.panelReady = false;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: ['dist', 'media'].map(path => vscode.Uri.joinPath(this.context.extensionUri, path)),
    };
    const messageListener = view.webview.onDidReceiveMessage(message => {
      if (message?.type === 'ready') {
        this.panelReady = true;
        void this.run(async () => {
          if (!view.visible) return;
          await Promise.all([this.follow(undefined, true), this.loadSettings()]);
        });
      } else {
        if (message?.type === 'draft') return this.receiveDraft(message);
        this.state.error = '';
        void this.run(() => this.receive(message));
      }
    });
    const visibilityListener = view.onDidChangeViewState(() => {
      if (view.visible) void this.run(async () => {
        await this.follow(undefined, true);
        await this.loadSettings(true);
      });
      else this.saveDraftSoon(this.current, 0);
    });
    view.onDidDispose(() => {
      messageListener.dispose();
      visibilityListener.dispose();
      if (this.panel === view) {
        this.panel = undefined;
        this.panelReady = false;
      }
    });
    view.webview.html = panelHtml(view.webview, this.context.extensionUri);
  }

  async open(tab: Tab = 'read') {
    this.state.tab = tab;
    await this.showPanel();
    await Promise.all([this.follow(undefined, true), this.loadSettings(tab === 'settings')]);
  }

  async moveToRight() {
    await this.open();
    this.panel?.reveal(vscode.ViewColumn.Beside);
  }


  private configuration(key: string) { return vscode.workspace.getConfiguration('codeReader').get<string>(key)?.trim() || undefined; }

  private confirmBeforeSend() { return vscode.workspace.getConfiguration('codeReader').get<boolean>('confirmBeforeSend', false) === true; }

  private requireQuizTypes() {
    if (!this.state.settings?.teachingCapabilities?.quizTypes) {
      throw new Error('后台仍是旧版本。请关闭管理器和使用代码伴读的VSCode窗口，等待约30秒后重新打开，使新题型设置生效。');
    }
  }

  async openManager() {
    const managerPath = this.configuration('managerPath') || await this.backend.managerPath();
    await this.backend.call('manager.open', { managerPath });
  }

  private async reconnect() {
    if (this.reconnecting) return;
    const previousIssue = this.backend.connectionIssue;
    this.reconnecting = true;
    this.paint();
    try {
      await this.backend.reconnect();
      if (this.state.error === previousIssue) this.state.error = '';
      for (const dialog of this.dialogs.values()) {
        if (dialog.error === previousIssue) dialog.error = '';
      }
      await Promise.all([this.follow(undefined, true), this.loadSettings(true)]);
      if (this.state.tab === 'usage') await this.loadUsage();
      this.saveDraftSoon(this.current, 0);
      // 断线期间积压的文件变化在重连后补做增量刷新。
      this.scheduleRefresh();
    } finally {
      this.reconnecting = false;
    }
  }

  private async showPanel() {
    if (this.panel) this.panel.reveal(undefined, true);
    else this.mountPanel(vscode.window.createWebviewPanel('codeReader.reading', 'Code Reader · 代码伴读',
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true }, { retainContextWhenHidden: true }));
  }

  private fileOf(uri?: vscode.Uri): FileTarget | undefined {
    if (!uri || uri.scheme !== 'file') return;
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    if (folder?.uri.scheme !== 'file') return;
    const path = insideRoot(folder.uri.fsPath, uri.fsPath);
    if (path) return { root: folder.uri.fsPath, path };
  }

  private async follow(editor = vscode.window.activeTextEditor || this.lastEditor, force = false) {
    const file = this.fileOf(editor?.document.uri);
    if (file && this.reference && fileKey(file) === fileKey(this.reference)) return;
    if (!file && !editor) return;
    const previous = this.current;
    const dialog = this.selectFile(file);
    if (dialog && (force || dialog !== previous || dialog.data === undefined)) {
      await this.lookup(dialog);
      if (this.current === dialog && this.state.tab === 'history') await this.loadHistory(dialog);
      if (this.current === dialog && this.state.tab === 'project') await this.loadProjectMemory();
    }
  }

  private selectFile(file?: FileTarget) {
    this.reference = undefined;
    if (file && this.current?.key === fileKey(file)) return this.current;
    if (this.current) {
      this.saveDraftSoon(this.current, 0);
      const data = this.current.data;
      if (data && data.turns.length > pageSize) {
        this.current.data = { ...data, turns: data.turns.slice(-pageSize), hasMore: true };
      }
      this.current.solutions.clear();
    }
    this.state.status = this.state.error = '';
    this.current = file ? this.dialog(file) : undefined;
    this.useRoot(file?.root || '');
    this.paint();
    return this.current;
  }

  private dialog(file: FileTarget) {
    const key = fileKey(file);
    const dialog: Dialog = this.dialogs.get(key) || {
      ...file, key, revision: 0, edit: 0, savedEdit: 0, solutions: new Map(), status: '', error: '',
    };
    this.dialogs.delete(key);
    this.dialogs.set(key, dialog);
    if (this.dialogs.size > cacheSize) {
      for (const [entryKey, entry] of this.dialogs) {
        if (entry === dialog || entry === this.operation?.dialog) continue;
        this.saveDraftSoon(entry, 0);
        this.dialogs.delete(entryKey);
        break;
      }
    }
    return dialog;
  }

  private lookup(dialog: Dialog) {
    if (dialog.lookup) return dialog.lookup;
    dialog.lookup = (async () => {
      const revision = dialog.revision;
      try {
        const data = await this.backend.call<Conversation | null>('conversation.open', { ...target(dialog), ensure: false });
        if (revision !== dialog.revision) return;
        this.mergeLatest(dialog, data);
        dialog.error = '';
      } catch (error) {
        if (revision === dialog.revision) dialog.error = messageOf(error);
      }
    })().finally(() => { dialog.lookup = undefined; this.paint(); });
    this.paint();
    return dialog.lookup;
  }

  private mergeLatest(dialog: Dialog, data: Conversation | null) {
    dialog.data = mergeLatestConversation(dialog.data, data, pageSize);
  }

  private async ensureConversation(dialog: Dialog, connection?: Connection) {
    await dialog.lookup;
    if (dialog.data) return dialog.data;
    const data = await (connection || this.backend).call<Conversation>('conversation.open', target(dialog));
    // 同一文件的起草和发问都通过后端复用唯一的当前对话。
    if (!dialog.data) {
      dialog.revision++;
      dialog.data = data;
    }
    return dialog.data;
  }

  private receiveDraft(message: Record<string, unknown>) {
    const dialog = typeof message.key === 'string' ? this.dialogs.get(message.key) : undefined;
    if (!dialog || typeof message.draft !== 'string' || Buffer.byteLength(message.draft, 'utf8') > 12000 ||
        typeof message.edit !== 'number' || !Number.isSafeInteger(message.edit) || message.edit <= dialog.edit) return;
    dialog.draft = message.draft;
    dialog.edit = message.edit;
    // 切换/重命名期间仍记录草稿但不写库，结束后由 changeConversation/rename 的收尾统一保存。
    if (!dialog.changing) this.saveDraftSoon(dialog);
  }

  private saveDraftSoon(dialog?: Dialog, delay = 240) {
    if (!dialog || dialog.changing || dialog.edit === dialog.savedEdit || dialog.draftWrite) return;
    clearTimeout(dialog.draftTimer);
    dialog.draftTimer = setTimeout(() => {
      void this.flushDraft(dialog).catch(error => {
        dialog.error = messageOf(error);
        this.paint();
      });
    }, delay);
  }

  private flushDraft(dialog: Dialog): Promise<void> {
    clearTimeout(dialog.draftTimer);
    if (dialog.draftWrite) return dialog.draftWrite;
    if (dialog.edit === dialog.savedEdit) return Promise.resolve();
    dialog.draftWrite = (async () => {
      while (dialog.edit !== dialog.savedEdit) {
        const edit = dialog.edit;
        const draft = dialog.draft ?? '';
        if (draft || dialog.data) {
          const conversation = await this.ensureConversation(dialog);
          await this.backend.call('conversation.draft', { id: conversation.id, draft });
          if (dialog.data?.id === conversation.id) {
            dialog.revision++;
            dialog.data.draft = draft;
          }
        }
        dialog.savedEdit = edit;
      }
      dialog.draft = undefined;
      this.paint();
    })().finally(() => { dialog.draftWrite = undefined; });
    return dialog.draftWrite;
  }

  async ask() {
    const editor = this.editor();
    const question = await vscode.window.showInputBox({
      title: 'Code Reader · 针对代码提问', prompt: '写下你想理解的问题', ignoreFocusOut: true,
      validateInput: value => value.trim() ? null : '请输入问题。',
    });
    if (question !== undefined) await this.explain('ask', question, editor);
  }

  async explain(mode: EditorMode, question = '', editor = this.editor(), submittedEdit?: number) {
    this.assertIdle();
    const emptySelection = editor.selection.isEmpty;
    if (mode === 'selection' && emptySelection) throw new Error('请先在编辑器中选中要解释的代码。');
    const file = this.fileOf(editor.document.uri);
    if (!file) throw new Error('请打开此文件所在的本地项目文件夹。');
    const snapshot = editor.document.getText();
    if (Buffer.byteLength(snapshot, 'utf8') > maxSnapshotBytes) {
      throw new Error('当前文件超过 512 KiB 快照预算。请选择较小的源码文件。');
    }
    if (Buffer.byteLength(question, 'utf8') > 12000) throw new Error('请输入 12000 字节以内的问题。');
    const cursor = editor.selection.active.line + 1;
    const startLine = mode === 'function' ? cursor : editor.selection.start.line + 1;
    const end = editor.selection.end;
    const endLine = mode === 'function' ? cursor : Math.max(startLine, end.line + (end.character === 0 ? 0 : 1));
    const git = this.gitState(editor.document.uri);
    const rootHead = this.gitRepository(vscode.Uri.file(file.root))?.state.HEAD?.commit;
    const selection: Selection = {
      ...file, language: editor.document.languageId, startLine, endLine, fileHash: snapshotHash(snapshot),
      gitHead: git.head, dirty: editor.document.isDirty || git.dirty, snapshot, question: question.trim(),
    };
    const dialog = this.selectFile(file)!;
    if (dialog.changing) throw new Error('当前对话正在更新，请稍候再试。');
    this.state.tab = 'read';
    const operation = this.startOperation(dialog, '正在准备本地上下文…');
    try {
      await this.showPanel();
      await sourceFile(selection.root, selection.path);
      const connection = operation.connection = await this.backend.session();
      if (operation.ending) return;
      await this.loadSettings(true);
      this.requireQuizTypes();
      const choice = this.state.choice;
      if (!choice.model) throw new Error('当前通道没有可用的已定价模型。请点击“打开管理器配置”，在 AI 连接中保存模型与价格，再返回选择模型。');
      await dialog.optionsWrite;
      if (dialog.changing) throw new Error('当前对话正在更新，请稍候再试。');
      const conversation = await this.ensureConversation(dialog, connection);
      operation.conversationId = conversation.id;
      const indexedHead = this.indexedHeads.get(selection.root);
      if (rootHead && indexedHead && rootHead !== indexedHead) {
        operation.status = 'Git HEAD 已变化，正在更新项目索引…';
        this.paint();
        await this.indexRoot(selection.root, rootHead, connection);
      }
      if (this.refreshOverflow.has(selection.root)) throw new Error('项目变更超过增量刷新预算，请先重新索引项目。');
      await this.refresh();
      if (operation.ending) return;
      if (mode === 'function' || (mode === 'ask' && emptySelection && !conversation.turns.length)) {
        const range = await connection.call<{ startLine: number; endLine: number }>('function', { selection }).catch(error => {
          if (mode === 'function') throw error;
          operation.status = '未定位到当前函数，将按光标行提问。';
          return undefined;
        });
        if (range) Object.assign(selection, range);
      }
      if (operation.ending) return;
      const turn: PanelTurn = operation.turn = {
        ...file, id: operation.id, conversationId: conversation.id, fileHash: selection.fileHash,
        startLine: selection.startLine, endLine: selection.endLine, dirty: selection.dirty, question: selection.question,
        choice, body: '', quiz: null, feedback: null, status: 'streaming',
      };
      operation.sent = true;
      this.paint();
      const done = await connection.call<Done>('explain', {
        selection, choice, conversationId: conversation.id, teaching: { ...defaultTeaching, ...conversation.teaching },
        followUp: mode === 'ask' && conversation.turns.length > 0,
      }, event => {
        if (event.type === 'context' && rootHead) this.indexedHeads.set(selection.root, rootHead);
        this.modelEvent(operation, turn, 'body', event, selection);
      }, operation.id);
      if (!done.conversationId || done.conversationId === operation.conversationId) {
        if (submittedEdit !== undefined && dialog.edit === submittedEdit && done.status === 'completed' && done.saved !== false) {
          await this.flushSubmittedDraft(dialog, conversation.id, submittedEdit);
        }
        await this.complete(operation, done, 'body');
      }
    } catch (error) {
      if (!operation.ending) dialog.error = messageOf(error);
      await this.reloadAfterOperation(operation);
    } finally {
      this.endOperation(operation);
    }
  }


  private async flushSubmittedDraft(dialog: Dialog, id: string, edit: number) {
    clearTimeout(dialog.draftTimer);
    await dialog.draftWrite;
    if (dialog.edit !== edit) return;
    dialog.draftWrite = (async () => {
      await this.backend.call('conversation.draft', { id, draft: '' });
      if (dialog.edit !== edit) return;
      dialog.draft = undefined;
      dialog.savedEdit = edit;
      if (dialog.data?.id === id) {
        dialog.revision++;
        dialog.data.draft = '';
      }
    })().finally(() => {
      dialog.draftWrite = undefined;
      this.saveDraftSoon(dialog);
    });
    await dialog.draftWrite;
  }

  async index() {
    this.assertIdle();
    const folder = await this.pickFolder();
    if (!folder) throw new Error('请打开要索引的本地项目文件夹。');
    this.assertIdle();
    this.useRoot(folder.uri.fsPath);
    if (!this.projects.has(this.root)) this.projects.set(this.root, new Set());
    this.state.tab = 'read';
    await this.showPanel();
    this.state.busy = true;
    this.state.status = '正在索引项目…';
    this.paint();
    try {
      const head = this.gitRepository(folder.uri)?.state.HEAD?.commit;
      const report = await this.indexRoot(folder.uri.fsPath, head);
      this.state.status = report.truncated ? '索引达到预算上限，当前索引只覆盖部分项目。' : '项目索引完成。';
      await this.loadSettings();
    } finally {
      this.state.busy = false;
      this.scheduleRefresh();
    }
  }

  async createProjectMemory() {
    this.assertIdle();
    const folder = await this.pickFolder();
    if (!folder) throw new Error('请先打开要创建记忆库的本地项目文件夹。');
    this.assertIdle();
    await this.loadSettings(true);
    this.assertIdle();
    const choice = this.state.settings?.config.roleBindings?.project;
    if (!choice?.model) throw new Error('请先打开管理器，在“AI 连接 → 任务与模型分工”中保存项目梳理模型。');
    this.useRoot(folder.uri.fsPath);
    this.state.tab = 'project';
    const request = this.summaryRequest = { id: randomUUID(), ending: false, approvalSeen: false } as NonNullable<Reader['summaryRequest']>;
    const summary = this.summary = { root: folder.uri.fsPath, body: '', status: '正在建立索引并准备项目上下文…', running: true } as ProjectSummary;
    this.state.busy = true;
    this.paint();
    let approvalError: unknown;
    try {
      await this.showPanel();
      const connection = request.connection = await this.backend.session();
      if (request.ending) return;
      // 每次手动创建前更新静态索引；后台负责上下文预算、版本校验和保存。
      await this.indexRoot(summary.root, this.gitRepository(folder.uri)?.state.HEAD?.commit, connection);
      if (request.ending) return;
      const done = await connection.call<Done>('project.summarize', { root: summary.root, choice }, event => {
        if (event.type === 'text') summary.body += (event.data as { delta: string }).delta;
        if (event.type === 'status') summary.status = (event.data as { message: string }).message;
        if (event.type === 'approvalRequired' && !request.approvalSeen) {
          request.approvalSeen = true;
          void (async () => {
            if (request.ending) { await connection.call('cancel', { requestId: request.id }); return; }
            const approval = event.data as ApprovalRequired;
            if (approval.choice.provider !== choice.provider || approval.choice.route !== choice.route || approval.choice.model !== choice.model ||
                approval.quote.provider !== choice.provider || approval.quote.route !== choice.route || approval.quote.model !== choice.model) {
              throw new Error('项目记忆库报价与所选模型不一致。');
            }
            const quote = approval.quote;
            const cost = quote.estimatedMaxCost == null ? '未知，按服务商账单或积分记录' :
              `${quote.estimatedMaxCost.toLocaleString('zh-CN', { maximumSignificantDigits: 6 })} ${quote.currency || ''}`.trim();
            const thinking = thinkingLabel(this.state.settings?.config, choice);
            summary.quoteInfo = `服务：${choiceLabel(choice, this.state.settings?.config.connections)}\n模型：${choice.model}${thinking ? '\n思考强度：' + thinking : ''}\n参考费用估算（按最大输出计算）：${cost}`;
            this.paint();
            // 点击创建已表达提交意图；与日常讲解共用确认开关，未知费用仍按报价要求确认。
            if (this.confirmBeforeSend() || quote.mustConfirm) {
              summary.status = '等待项目记忆库费用确认…';
              this.paint();
              const approved = await vscode.window.showWarningMessage('Code Reader · 创建项目总览记忆库', {
                modal: true, detail: `项目：${summary.root}\n${summary.quoteInfo}\n\n将发送有界的项目地图、符号和代表性代码。完成后保存到共享记忆库与项目知识框架文件。`,
              }, '确认创建');
              if (request.ending) return;
              if (approved !== '确认创建') { await this.cancelSummary(); return; }
            }
            if (request.ending) return;
            summary.status = '正在生成项目总览…';
            this.paint();
            await connection.call('approve', { requestId: request.id });
          })().catch(async error => {
            approvalError = error;
            await this.cancelSummary().catch(() => undefined);
          });
        }
        this.paint();
      }, request.id);
      if (approvalError) throw approvalError;
      if (done.saved === false) throw new Error('项目总览已生成，但共享记忆未能保存。正文保留在当前阅读页，请检查后台错误。');
      summary.frameworkPath = done.frameworkPath ?? undefined;
      if (done.status === 'completed') {
        const saved = done.frameworkPath ? '项目总览已保存到共享记忆库与知识框架文件。' : '项目总览已保存到共享记忆库，请在管理器查看。';
        // 部分写入失败时保留明确告警，不能只显示“已保存”让用户误以为知识框架/记忆摘录齐全。
        const warnings = [
          done.frameworkError ? `知识框架文件未写入：${done.frameworkError}` : '',
          done.memoryError ? `记忆摘录未写入：${done.memoryError}` : '',
        ].filter(Boolean);
        summary.status = warnings.length ? `${saved} 警告：${warnings.join('；')}。` : saved;
      } else {
        summary.status = done.status === 'cancelled' ? '已取消创建。' : '创建未完成，请检查模型配置和错误信息后重试。';
      }
    } catch (error) {
      summary.status = '创建失败：' + messageOf(error);
      throw error;
    } finally {
      summary.running = false;
      if (request.ending && !approvalError) summary.status = '已取消创建。';
      this.summaryRequest = undefined;
      this.state.busy = false;
      this.paint();
      this.scheduleRefresh();
    }
  }

  private async cancelSummary() {
    const request = this.summaryRequest;
    if (!request || request.ending) return;
    request.ending = true;
    if (request.approvalSeen) await request.connection?.call('cancel', { requestId: request.id });
  }

  private async loadProjectMemory() {
    if (this.summary?.running || !this.root) return;
    const root = this.root;
    const result = await this.backend.call<{ items: Array<{ text: string; updated: string }> }>('memory.list', { root, path: '@project', limit: 1 });
    if (this.root !== root || this.summary?.running) return;
    const item = result.items[0];
    this.summary = item ? { root, body: item.text, status: '已保存的项目总览 · ' + item.updated, running: false } : undefined;
  }

  private async indexRoot(root: string, head?: string, connection?: Connection) {
    this.indexing = true;
    await this.refreshing?.catch(() => undefined);
    const previous = this.projects.get(root) || new Set<string>();
    const overflow = this.refreshOverflow.delete(root);
    // 新索引会覆盖此前的变化；索引期间保存的文件放在一组新的路径里。
    this.projects.set(root, new Set());
    try {
      const rpc = connection || await this.backend.session();
      const report = await rpc.call<IndexReport>('index', { root });
      if (head) this.indexedHeads.set(root, head);
      else this.indexedHeads.delete(root);
      if (root === this.root) this.state.index = report;
      return report;
    } catch (error) {
      const pending = this.projects.get(root);
      if (pending) {
        for (const path of previous) pending.add(path);
        if (overflow || pending.size > 256) {
          pending.clear();
          this.refreshOverflow.add(root);
        }
      }
      throw error;
    } finally {
      this.indexing = false;
    }
  }


  private startOperation(dialog: Dialog, status: string): Operation {
    const operation: Operation = this.operation = { id: randomUUID(), dialog, status, ending: false, sent: false, approvalSeen: false };
    dialog.error = dialog.status = '';
    this.paint();
    return operation;
  }

  private endOperation(operation: Operation) {
    if (this.operation !== operation) return;
    this.operation = undefined;
    if (operation.ending && !operation.dialog.status) operation.dialog.status = '请求已取消。';
    this.scheduleRefresh();
  }

  private async complete(operation: Operation, done: Done, target: 'body' | 'feedback') {
    if (operation.turn && done.usage !== undefined) operation.turn[target === 'body' ? 'usage' : 'gradeUsage'] = done.usage;
    operation.turnId = done.sessionId || operation.turnId;
    // 重载只取最新一页；先把本轮终局字段写回已加载轮次（尤其是较早的题目），重载合并时才不会回退到旧值。
    const turn = operation.turn;
    if (turn) {
      const ids = [turn.id, operation.turnId].filter((id): id is string => Boolean(id));
      operation.dialog.data = patchConversationTurn(operation.dialog.data, ids, turnPatch(target, turn, done));
    }
    if (done.saved === false) {
      if (!operation.dialog.error) operation.dialog.error = '本轮结果未能保存。';
      await this.reloadAfterOperation(operation);
      return;
    }
    operation.dialog.status = done.status === 'completed' ? '已完成。' :
      done.status === 'cancelled' ? '请求已取消。' : '请求未完成。';
    if (done.status === 'completed' && done.quizError) operation.dialog.status += ` ${done.quizError}`;
    if (done.memoryError) operation.dialog.status += ` 记忆摘录未写入：${done.memoryError}`;
    await this.reloadAfterOperation(operation);
  }

  private async reloadAfterOperation(operation: Operation) {
    const { dialog, connection, conversationId, sent } = operation;
    if (!sent || !conversationId || !connection?.open) return;
    try {
      const data = await connection.call<Conversation>('conversation.get', { id: conversationId });
      dialog.revision++;
      this.mergeLatest(dialog, data);
      dialog.history = undefined;
      if (this.current === dialog && this.state.tab === 'history') await this.loadHistory(dialog);
    } catch (error) {
      if (!dialog.error) dialog.error = messageOf(error);
    }
  }

  private modelEvent(operation: Operation, turn: PanelTurn, target: 'body' | 'feedback', event: Reply, selection?: Selection) {
    if (this.operation !== operation || event.id !== operation.id) return;
    switch (event.type) {
      case 'context': {
        const data = event.data as ContextPackage;
        if (data.conversationId && data.conversationId !== operation.conversationId) return;
        if (data.sessionId) turn.id = operation.turnId = data.sessionId;
        turn.sources = data.sources || [];
        turn.warnings = data.warnings || [];
        break;
      }
      case 'status': {
        const data = event.data as { message: string; failed?: boolean; index?: IndexReport };
        operation.status = data.message;
        if (data.failed) operation.dialog.error = data.message;
        if (data.index && sameRoot(operation.dialog.root, this.root)) this.state.index = data.index;
        this.paint();
        return;
      }
      case 'approvalRequired': {
        const approval = event.data as ApprovalRequired;
        if (operation.approvalSeen || approval.requestId !== operation.id) return;
        operation.approvalSeen = true;
        operation.status = '正在准备发送…';
        void this.confirm(operation, turn, approval, selection).catch(async error => {
          operation.dialog.error = messageOf(error);
          await this.cancel(operation).catch(() => undefined);
          this.paint();
        });
        break;
      }
      case 'text':
        turn[target] = (turn[target] || '') + (event.data as { delta: string }).delta;
        break;
      case 'quiz': {
        const data = event.data as Quiz;
        if (data.sessionId && operation.turnId && data.sessionId !== operation.turnId) return;
        turn.quiz = { question: data.question, concepts: data.concepts };
        if (data.sessionId) turn.id = operation.turnId = data.sessionId;
        break;
      }
      case 'usage': {
        const data = event.data as Pick<Usage, 'ledger'> & { request?: RequestUsage | null };
        turn[target === 'body' ? 'usage' : 'gradeUsage'] = data.request;
        this.state.usage = { qoder: null, ...this.state.usage, ledger: data.ledger };
        if (this.state.tab === 'usage') this.paint();
        else if (operation.dialog === this.current) this.schedulePaint();
        return;
      }
      default:
        return;
    }
    this.schedulePaint();
  }

  private async confirm(operation: Operation, turn: PanelTurn, approval: ApprovalRequired, selection?: Selection) {
    if (operation.ending || this.operation !== operation) return;
    if (selection) await this.checkSnapshot(selection);
    const { choice, quote } = approval;
    const requested = turn.choice;
    if (choice.provider !== requested.provider || choice.route !== requested.route || choice.model !== requested.model ||
        quote.provider !== choice.provider || quote.route !== choice.route || quote.model !== choice.model) {
      throw new Error('费用报价与选定的模型通道不一致。');
    }
    const name = choiceLabel(choice, this.state.settings?.config.connections);
    const disclosure = choice.provider === 'qoder' ? '相关代码会通过本机 Qoder CLI 发往 Qoder 服务及所选模型。' :
      choice.provider === 'workbuddy' ? `相关代码会通过本机连接组件发往 WorkBuddy ${choice.route === 'cn' ? '国内版' : '国际版'}服务及所选模型。` :
      choice.provider === 'api' ? `相关代码会发送给你配置的 API 连接「${name}」。` :
        choice.route === 'relay' ? '相关代码会先发送给你配置的第三方中转服务，再由该服务转发给模型。' :
          '相关代码会发送给你配置的 DeepSeek 官方服务。';
    const cost = quote.estimatedMaxCost == null ? '未知，按服务方账单或额度记录' :
      `${quote.estimatedMaxCost.toLocaleString('zh-CN', { maximumSignificantDigits: 8 })} ${quote.currency || ''}`.trim();
    const detail = [
      `服务 ${name}    模型 ${choice.model}`,
      `源码范围 ${turn.path}:${turn.startLine}–${turn.endLine}`,
      `参考费用估算（按最大输出计算）${cost}`,
      `预计输入 ${quote.estimatedInputTokens} tokens，输出上限 ${quote.maxOutputTokens} tokens。`,
      disclosure, quote.note,
    ].filter(Boolean).join('\n\n');
    operation.dialog.requestInfo = detail;
    this.paint();
    if (operation.ending || this.operation !== operation) return;
    // 点击讲解/发送/获取反馈就是本次提交意图；只有用户主动开启时才二次确认。
    if (this.confirmBeforeSend() || quote.mustConfirm) {
      operation.status = '等待费用确认…';
      this.paint();
      const approve = '确认并提交';
      const chosen = await vscode.window.showWarningMessage(selection ? 'Code Reader · 确认代码讲解' : 'Code Reader · 确认答题反馈', { modal: true, detail }, approve);
      if (operation.ending || this.operation !== operation) return;
      if (chosen !== approve) {
        await this.cancel(operation);
        return;
      }
    }
    if (selection) await this.checkSnapshot(selection);
    if (operation.ending || this.operation !== operation) return;
    operation.status = '模型正在处理…';
    this.schedulePaint();
    await operation.connection?.call('approve', { requestId: operation.id });
  }

  private async checkSnapshot(selection: Selection) {
    if (!this.projects.has(selection.root)) throw new Error('项目已关闭，请重新打开文件夹并选择代码。');
    const file = await sourceFile(selection.root, selection.path);
    const uri = vscode.Uri.file(file);
    const head = this.gitRepository(uri)?.state.HEAD?.commit;
    if (head && selection.gitHead && head !== selection.gitHead) throw new Error('Git HEAD 已变化。请重新发起请求。');
    const doc = await vscode.workspace.openTextDocument(uri);
    if (snapshotHash(doc.getText()) !== selection.fileHash) throw new Error('代码已变化。请重新选择范围并发起请求。');
  }


  private async cancel(operation: Operation) {
    if (operation.ending || this.operation !== operation) return;
    operation.ending = true;
    operation.status = '正在取消请求…';
    if (operation.sent) await operation.connection?.call('cancel', { requestId: operation.id });
  }

  private async grade(dialog: Dialog, id: string, answer: string) {
    if (dialog.changing) throw new Error('当前对话正在更新，请稍候再试。');
    this.assertIdle();
    const item = dialog.data?.turns.find(turn => turn.id === id && turn.quiz);
    if (!answer.trim() || !item || item.status !== 'completed') throw new Error('请填写已完成讲解的检验题答案。');
    if (Buffer.byteLength(answer, 'utf8') > 8000) throw new Error('请输入 8000 字节以内的答案。');
    const operation = this.startOperation(dialog, '正在准备答题反馈的费用报价…');
    operation.conversationId = item.conversationId;
    operation.turnId = item.id;
    const turn = operation.turn = { ...item, feedback: '', studentAnswer: answer.trim(), gradeUsage: undefined, gradeStatus: 'running' as const };
    try {
      const connection = operation.connection = await this.backend.session();
      if (operation.ending) return;
      operation.sent = true;
      const done = await connection.call<Done>('grade', { sessionId: item.id, answer: answer.trim() },
        event => this.modelEvent(operation, turn, 'feedback', event), operation.id);
      if (!done.conversationId || done.conversationId === operation.conversationId) await this.complete(operation, done, 'feedback');
    } catch (error) {
      if (!operation.ending) dialog.error = messageOf(error);
      await this.reloadAfterOperation(operation);
    } finally {
      this.endOperation(operation);
    }
  }

  private async reveal(dialog: Dialog, id: string) {
    const item = dialog.data?.turns.find(turn => turn.id === id);
    if (!item?.quiz || (!item.answered && !item.feedback)) return;
    const solution = await this.backend.call<Reveal>('reveal', { sessionId: item.id });
    if (this.current === dialog && dialog.data?.id === item.conversationId) {
      item.revealed = true;
      dialog.solutions.set(id, solution);
    }
  }

  private async jump(dialog: Dialog, id: string, path: string, startLine: number, endLine: number) {
    const turn = dialog.data?.turns.find(item => item.id === id) || (this.operation?.dialog === dialog &&
      this.operation.turn?.id === id ? this.operation.turn : undefined);
    const allowed = turn && [turn, ...(turn.sources ?? [])].some(source =>
      source.path === path && source.startLine === startLine && source.endLine === endLine);
    if (!allowed || !Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine) ||
        startLine < 1 || endLine < startLine || !this.projects.has(dialog.root)) throw new Error('无效的源码引用。');
    const referencedPath = turn && turn.path === path ? turn.currentPath || path : path;
    const uri = vscode.Uri.file(await sourceFile(dialog.root, referencedPath));
    const document = await vscode.workspace.openTextDocument(uri);
    if (this.current !== dialog) return;
    if (referencedPath !== path) {
      void vscode.window.showWarningMessage('Code Reader · 此引用来自文件重命名前的快照，请核对当前代码和行号。');
    } else if (turn.path === path && turn.fileHash && snapshotHash(document.getText()) !== turn.fileHash) {
      void vscode.window.showWarningMessage('Code Reader · 代码已变化，以下行号来自旧快照。');
    }
    this.reference = fileKey({ root: dialog.root, path: referencedPath }) !== dialog.key ? { root: dialog.root, path: referencedPath, startLine, endLine, role: 'reference' } : undefined;
    const editor = await vscode.window.showTextDocument(document, { preview: true });
    const first = Math.min(startLine, document.lineCount) - 1;
    const last = Math.min(endLine, document.lineCount) - 1;
    const range = new vscode.Range(first, 0, last, document.lineAt(last).text.length);
    editor.selection = new vscode.Selection(range.start, range.end);
    editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  }

  private async enterReference() {
    const file = this.reference;
    if (!file) return;
    const dialog = this.selectFile(file)!;
    await this.lookup(dialog);
    if (this.current === dialog && this.state.tab === 'history') await this.loadHistory(dialog);
  }

  private async returnToFile(dialog: Dialog) {
    if (!this.reference) return;
    const uri = vscode.Uri.file(await sourceFile(dialog.root, dialog.path));
    const document = await vscode.workspace.openTextDocument(uri);
    if (this.current !== dialog) return;
    this.reference = undefined;
    await vscode.window.showTextDocument(document, { preview: true });
  }

  private async rename(oldUri: vscode.Uri, newUri: vscode.Uri) {
    const from = this.fileOf(oldUri);
    const to = this.fileOf(newUri);
    if (!from || !to || !sameRoot(from.root, to.root) || from.path === to.path) return;
    const oldKey = fileKey(from);
    const newKey = fileKey(to);
    const dialog = this.dialogs.get(oldKey);
    const destination = this.dialogs.get(newKey);
    if (dialog) {
      dialog.changing = true;
      this.paint();
    }
    try {
      if (dialog) {
        await this.flushDraft(dialog);
        await dialog.optionsWrite;
        dialog.revision++;
      }
      if (destination && destination !== dialog) destination.revision++;
      await this.backend.call('conversation.renameFile', { root: from.root, oldPath: from.path, newPath: to.path });
      if (dialog) {
        this.dialogs.delete(oldKey);
        dialog.key = newKey;
        dialog.path = to.path;
        this.dialogs.set(newKey, dialog);
        if (destination && this.current === destination) this.current = dialog;
      }
      if (this.reference && fileKey(this.reference) === oldKey) this.reference = { ...this.reference, path: to.path };
      const updated = dialog || destination;
      if (updated) {
        await updated.lookup;
        await this.lookup(updated);
      }
    } finally {
      if (dialog) {
        dialog.changing = false;
        this.paint();
        // 重命名期间收到的草稿此刻才写库（changing 期间 saveDraftSoon 不会启动写入）。
        this.saveDraftSoon(dialog, 0);
      }
    }
  }

  private async loadHistory(dialog: Dialog, more = false) {
    const previous = dialog.history;
    if (more && !previous?.hasMore) return;
    const history = await this.backend.call<ConversationList>('conversation.list', {
      ...target(dialog), offset: more ? previous?.items.length : 0, limit: pageSize,
    });
    if (more && previous) {
      const ids = new Set(previous.items.map(item => item.id));
      history.items = [...previous.items, ...history.items.filter(item => !ids.has(item.id))];
    }
    dialog.history = history;
  }

  private async loadOlder(dialog: Dialog) {
    const data = dialog.data;
    if (!data?.hasMore || dialog.paging || dialog.changing) return;
    dialog.paging = true;
    try {
      const page = await this.backend.call<Conversation>('conversation.get', { id: data.id, offset: data.turns.length, limit: pageSize });
      if (this.current !== dialog || dialog.data?.id !== data.id) return;
      dialog.data = mergeOlderPage(dialog.data, page);
    } finally {
      dialog.paging = false;
    }
  }

  private async changeConversation(dialog: Dialog, operation: 'new' | 'archive' | 'restore', id?: string) {
    if (dialog.changing) return;
    if (this.operation?.dialog === dialog) throw new Error('请等待或取消此文件的请求，再改变当前对话。');
    if (operation === 'restore' && (!id || !dialog.history?.items.some(item => item.archived && item.id === id))) return;
    if (operation === 'archive' && !dialog.data) return;
    dialog.changing = true;
    this.paint();
    try {
      await this.flushDraft(dialog);
      await dialog.lookup;
      dialog.revision++;
      if (operation === 'archive') {
        // 归档前再刷一次：changing 期间收到的草稿也先写入将被归档的对话。
        await this.flushDraft(dialog);
        await this.backend.call('conversation.archive', { id: dialog.data!.id });
        dialog.data = null;
      } else {
        dialog.data = await this.backend.call<Conversation>(`conversation.${operation}`, operation === 'new' ? target(dialog) : { id });
      }
      dialog.solutions.clear();
      // 不在这里清空 dialog.draft：changing 期间新收到的草稿要保留到切换结束再保存。
      // 没有新草稿时，flushDraft 已清空本地草稿，页面会显示新/恢复对话自带的草稿。
      dialog.status = operation === 'archive' ? '对话已归档，可从历史恢复。' : '';
      dialog.history = undefined;
      if (this.current === dialog && this.state.tab === 'history') await this.loadHistory(dialog);
      if (this.current === dialog) {
        if (operation !== 'archive') this.state.tab = 'read';
        if (this.state.tab === 'history') await this.loadHistory(dialog);
      }
    } finally {
      dialog.changing = false;
      this.paint();
      // 切换结束后保存期间暂存的草稿；归档后若仍有新草稿，会写入归档后新开的对话。
      this.saveDraftSoon(dialog, 0);
    }
  }

  private async setTeaching(dialog: Dialog, choice: TeachingOptions) {
    if (dialog.changing || !choice || !['auto', 'detailed', 'off'].includes(choice.syntax) ||
        typeof choice.quiz !== 'boolean' || !['zh', 'en'].includes(choice.language) ||
        typeof choice.task !== 'string' || !choice.task.trim() || Buffer.byteLength(choice.task, 'utf8') > 1000) return;
    if ((choice.syntaxQuiz !== undefined && typeof choice.syntaxQuiz !== 'boolean') ||
        (choice.logicQuiz !== undefined && typeof choice.logicQuiz !== 'boolean')) return;
    await this.loadSettings();
    this.requireQuizTypes();
    const save = (dialog.optionsWrite || Promise.resolve()).catch(() => undefined).then(async () => {
      const data = await this.ensureConversation(dialog);
      const updated = await this.backend.call<Conversation>('conversation.options', { id: data.id, teaching: choice });
      if (dialog.data?.id === updated.id) {
        dialog.revision++;
        dialog.data.teaching = updated.teaching;
      }
    });
    dialog.optionsWrite = save;
    try {
      await save;
    } finally {
      if (dialog.optionsWrite === save) dialog.optionsWrite = undefined;
    }
  }


  private async loadSettings(force = false) {
    if (this.state.settings && !force) return;
    return this.settingsLoad ??= (async () => {
      const hadSettings = Boolean(this.state.settings);
      const previousRole = this.currentDaily();
      const settings = this.state.settings = await this.backend.call<Settings>('settings.get');
      const daily = settings.config.roleBindings?.daily ?? null;
      const roleChanged = hadSettings && !sameChoice(previousRole, daily);
      if (roleChanged) {
        // 管理器改了日常角色：各项目保存的自定义模型一并失效，切回项目或重启都不会复活旧模型。
        this.customChoice = false;
        this.choiceBase = undefined;
        await this.clearSavedChoices();
      }
      if (this.customChoice) {
        if (this.choiceBase === undefined) {
          // 旧版纯 Choice 没有 daily 快照：以当前日常角色为基准继续沿用项目选择。
          this.choiceBase = daily;
        } else if (!sameChoice(this.choiceBase, daily)) {
          // 本会话未看到角色变更（例如重启或刚同步配置）：保存项快照与新日常角色不符，回退日常并清理当前项目。
          this.customChoice = false;
          this.choiceBase = undefined;
          await this.deleteSavedChoice(this.root);
        }
      }
      if (!this.customChoice) this.state.choice = daily ||
        { provider: 'qoder', route: 'official', model: settings.config.qoderModel };
      this.updatePolicy();
      this.reconcileChoice();
      this.paint();
    })().finally(() => { this.settingsLoad = undefined; });
  }

  private async loadUsage(refresh = false, manual?: QoderManual) {
    if (refresh) { this.state.status = '正在读取 Qoder 额度…'; this.paint(); }
    this.state.usage = await this.backend.call<Usage>('usage', { refresh, manual });
    if (manual) this.state.status = '手动额度已保存。';
    if (refresh) this.state.status = this.state.usage.qoderError ? '' : '额度读数已更新。';
    this.scheduleRefresh();
  }


  private async choose(choice: Choice) {
    await this.loadSettings(true);
    if (!choice || typeof choice.model !== 'string' || choice.model.length > 256) return;
    if (choice.provider === 'api') {
      if (!this.state.settings?.config.connections?.some(connection => connection.id === choice.route)) return;
    } else if (choice.provider === 'qoder') {
      if (choice.route !== 'official') return;
    } else if (choice.provider === 'workbuddy') {
      if (!this.state.settings?.config.workbuddy?.enabled || !['cn','global'].includes(choice.route)) return;
      if (choice.model && !isChineseWorkBuddyModel(choice.model)) return;
    } else if (choice.provider !== 'deepseek' || !isRoute(choice.route)) return;
    if (!['qoder','workbuddy'].includes(choice.provider) && choice.model && choice.model !== pricedModel(this.state.settings?.config, choice)) return;
    this.customChoice = true;
    this.state.choice = { ...choice, model: choice.model.trim() };
    const daily = this.currentDaily();
    this.choiceBase = daily;
    if (this.root) {
      const key = this.choiceKey(this.root);
      this.choiceKeys.add(key);
      const entry: SavedModelChoice = { choice: this.state.choice, daily };
      await this.context.workspaceState.update(key, entry);
    }
  }

  private currentDaily(): Choice | null {
    return this.state.settings?.config.roleBindings?.daily ?? null;
  }

  private savedChoice(root: string): SavedModelChoice | undefined {
    return parseSavedChoice(this.context.workspaceState.get(this.choiceKey(root)));
  }

  private choiceStorageKeys(): string[] {
    const store = this.context.workspaceState;
    // 真实 Memento 支持 keys()；测试或旧宿主没有该能力时退回到本会话记录过的键与当前项目键。
    const keys = typeof store.keys === 'function' ? store.keys() :
      [...this.choiceKeys, ...(this.root ? [this.choiceKey(this.root)] : [])];
    return [...new Set(keys.filter(key => key.startsWith('model:')))];
  }

  private async forgetChoice(key: string) {
    this.choiceKeys.delete(key);
    await this.context.workspaceState.update(key, undefined);
  }

  private async clearSavedChoices() {
    for (const key of this.choiceStorageKeys()) await this.forgetChoice(key);
  }

  private async deleteSavedChoice(root: string) {
    if (root) await this.forgetChoice(this.choiceKey(root));
  }

  private reconcileChoice() {
    const choice = this.state.choice;
    if (choice.provider === 'workbuddy' && !isChineseWorkBuddyModel(choice.model)) {
      this.state.choice = { ...choice, model: '' };
      return;
    }
    if (!['qoder','workbuddy'].includes(choice.provider) && choice.model !== pricedModel(this.state.settings?.config, choice)) {
      this.state.choice = { ...choice, model: '' };
    }
  }

  private async selectTab(tab: Tab) {
    this.state.tab = tab;
    this.state.status = '';
    this.paint();
    if (tab === 'history' && this.current) await this.loadHistory(this.current);
    if (tab === 'usage') await this.loadUsage();
    if (tab === 'settings') await this.loadSettings(true);
    if (tab === 'project') await this.loadProjectMemory();
  }

  private async receive(message: Record<string, unknown>) {
    if (!message || typeof message.type !== 'string') return;
    const dialog = this.current && this.current.key === message.key ? this.current : undefined;
    switch (message.type) {
      case 'tab': if (isTab(message.tab)) await this.selectTab(message.tab); return;
      case 'choice': await this.choose(message.choice as Choice); return;
      case 'confirmationPreference':
        if (typeof message.enabled === 'boolean') {
          await vscode.workspace.getConfiguration('codeReader').update('confirmBeforeSend', message.enabled, vscode.ConfigurationTarget.Global);
        }
        return;
      case 'explain':
        if (!dialog) return;
        // 切换/重命名进行中不能静默丢弃发送意图，否则用户以为已提交。
        if (dialog.changing) throw new Error('当前对话正在更新，请稍候再试。');
        if (!this.reference && isMode(message.mode)) {
          const editor = this.editor();
          const file = this.fileOf(editor.document.uri);
          if (file && dialog.key === fileKey(file)) {
            await this.explain(message.mode, typeof message.question === 'string' ? message.question : '',
              editor, typeof message.edit === 'number' ? message.edit : undefined);
          }
        }
        return;
      case 'index': await this.index(); return;
      case 'open': await this.open(); return;
      case 'createProjectMemory': await this.createProjectMemory(); return;
      case 'cancelSummary': await this.cancelSummary(); return;
      case 'manager': await this.openManager(); return;
      case 'reconnect': await this.reconnect(); return;
      case 'cancel':
        if (this.operation && message.id === this.operation.id) await this.cancel(this.operation);
        return;
      case 'grade':
        if (dialog && typeof message.id === 'string' && typeof message.answer === 'string') {
          if (dialog.changing) throw new Error('当前对话正在更新，请稍候再试。');
          await this.grade(dialog, message.id, message.answer);
        }
        return;
      case 'reveal': if (dialog && typeof message.id === 'string') await this.reveal(dialog, message.id); return;
      case 'older': if (dialog) await this.loadOlder(dialog); return;
      case 'moreHistory': if (dialog) await this.loadHistory(dialog, true); return;
      case 'new':
      case 'archive':
      case 'restore':
        if (dialog) await this.changeConversation(dialog, message.type, typeof message.id === 'string' ? message.id : undefined);
        return;
      case 'teaching': if (dialog) await this.setTeaching(dialog, message.teaching as TeachingOptions); return;
      case 'enterReference': if (dialog) await this.enterReference(); return;
      case 'returnToFile': if (dialog) await this.returnToFile(dialog); return;
      case 'jump':
        if (dialog && typeof message.id === 'string' && typeof message.path === 'string' &&
            typeof message.startLine === 'number' && typeof message.endLine === 'number') {
          await this.jump(dialog, message.id, message.path, message.startLine, message.endLine);
        }
        return;
      case 'link':
        if (typeof message.url === 'string' && /^https:\/\//i.test(message.url)) {
          const parsed = new URL(message.url);
          if (parsed.hostname && !parsed.username && !parsed.password) await vscode.env.openExternal(vscode.Uri.parse(parsed.href));
        }
        return;
      case 'models':
        this.state.status = '正在更新模型目录…'; this.paint();
        // 目录刷新同样重新读取配置，让管理器改过的日常角色能及时生效。
        await this.loadSettings(true);
        this.state.models = await this.backend.call<Models>('models', {refresh:true});
        this.reconcileChoice();
        this.state.status = '模型目录已更新。';
        return;
      case 'usage': await this.loadUsage(message.refresh === true, message.manual as QoderManual | undefined); return;
      case 'refreshSettings': await this.loadSettings(true); return;
    }
  }


  private active() {
    const operation = this.operation;
    return operation && { id: operation.id, file: target(operation.dialog), status: operation.status, ending: operation.ending };
  }

  private live() {
    const operation = this.operation;
    if (operation && operation.dialog === this.current && operation.conversationId === this.current?.data?.id) {
      const turn = operation.turn;
      const solution = turn && operation.dialog.solutions.get(turn.id);
      return turn && { ...turn, solution };
    }
  }

  private schedulePaint() {
    if (!this.panel?.visible || !this.panelReady || this.paintTimer || this.state.tab !== 'read') return;
    this.paintTimer = setTimeout(() => {
      this.paintTimer = undefined;
      if (!this.panel?.visible || !this.panelReady || this.state.tab !== 'read') return;
      void this.panel.webview.postMessage({ type: 'stream', key: this.current?.key, active: this.active(), live: this.live() });
    }, 120);
  }

  private paint() {
    if (!this.panel?.visible || !this.panelReady) return;
    clearTimeout(this.paintTimer);
    this.paintTimer = undefined;
    const { tab, usage, ...rest } = this.state;
    const dialog = this.current;
    const data = dialog?.data;
    const backendIssue = this.backend.connectionIssue;
    const view: PanelState = {
      summary: this.summary,
      backendIssue, reconnecting: this.reconnecting,
      confirmBeforeSend: this.confirmBeforeSend(), requestInfo: dialog?.requestInfo,
      ...rest, tab, root: this.root, file: dialog && target(dialog), key: dialog?.key,
      loading: dialog?.data === undefined && Boolean(dialog?.lookup), reference: this.reference, active: this.active(),
      changing: dialog?.changing, draft: dialog?.draft ?? data?.draft ?? '', draftEdit: dialog?.edit ?? 0,
      status: dialog?.status || this.state.status,
      error: [...new Set([this.state.error, dialog?.error])].filter(error => error && error !== backendIssue).join('\n'),
      usage: tab === 'usage' ? usage : undefined,
      history: tab === 'history' ? dialog?.history : undefined,
      conversation: tab === 'read' && data && dialog ? {
        ...data, turns: data.turns.map(turn => ({ ...turn, solution: dialog.solutions.get(turn.id) })),
      } : undefined,
      live: tab === 'read' ? this.live() : undefined,
    };
    void this.panel.webview.postMessage({ type: 'state', state: view });
  }

  private queueRefresh(uri: vscode.Uri) {
    if (uri.scheme !== 'file') return;
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    if (!folder) return;
    const pending = this.projects.get(folder.uri.fsPath);
    const path = insideRoot(folder.uri.fsPath, uri.fsPath);
    if (!pending || !path || !trackable(path)) return;
    if (this.refreshOverflow.has(folder.uri.fsPath)) return;
    pending.add(path);
    if (pending.size > 256) {
      this.refreshOverflow.add(folder.uri.fsPath);
      pending.clear();
      if (folder.uri.fsPath === this.root) {
        this.state.error = '项目变更超过增量刷新预算，请重新索引项目。';
        this.paint();
      }
      return;
    }
    this.scheduleRefresh();
  }

  private scheduleRefresh() {
    if (!this.backend.running || this.indexing || !Array.from(this.projects.values()).some(paths => paths.size > 0)) return;
    clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => {
      void this.refresh().catch(error => { this.state.error = messageOf(error); this.paint(); });
    }, 1000);
  }

  private async refresh() {
    if (!this.backend.running || this.indexing) return;
    if (this.refreshing) return this.refreshing;
    this.refreshing = (async () => {
      for (const [root, paths] of this.projects) {
        if (!paths.size) continue;
        const batch = [...paths];
        paths.clear();
        try {
          const report = await this.backend.callRunning<IndexReport | { deferred: boolean }>('refresh', { root, paths: batch });
          if (root === this.root && 'projectId' in report) this.state.index = report;
        } catch (error) {
          for (const path of batch) paths.add(path);
          if (paths.size > 256) { paths.clear(); this.refreshOverflow.add(root); }
          throw error;
        }
      }
      this.schedulePaint();
      // 刷新期间新到的文件变化保留在 projects 中；有积压才重新调度，避免无变化时循环刷新。
      if (Array.from(this.projects.values()).some(paths => paths.size > 0)) this.scheduleRefresh();
    })().finally(() => { this.refreshing = undefined; });
    return this.refreshing;
  }

  private async pickFolder() {
    const uri = (vscode.window.activeTextEditor || this.lastEditor)?.document.uri;
    const current = uri && vscode.workspace.getWorkspaceFolder(uri);
    if (current?.uri.scheme === 'file') return current;
    const folders = vscode.workspace.workspaceFolders?.filter(folder => folder.uri.scheme === 'file') || [];
    if (folders.length === 1) return folders[0];
    if (folders.length > 1) return vscode.window.showWorkspaceFolderPick({ placeHolder: '选择 Code Reader 的本地项目' });
    return undefined;
  }


  private useRoot(root: string) {
    if (this.root !== root) {
      this.root = root;
      this.state.index = undefined;
      const saved = root ? this.savedChoice(root) : undefined;
      const daily = this.currentDaily();
      let adopt = Boolean(saved);
      let base: Choice | null | undefined;
      if (saved) this.choiceKeys.add(this.choiceKey(root));
      if (saved) {
        if (saved.daily === undefined) {
          // 旧版纯 Choice 条目没有快照：先沿用；配置已加载时记录当前日常角色为基准，否则等 loadSettings 补记。
          base = this.state.settings ? daily : undefined;
        } else if (this.state.settings && !sameChoice(saved.daily, daily)) {
          // 当前配置已加载且保存时的日常角色与现在不同：忽略旧选择并删除条目，避免旧项目模型压过新角色。
          adopt = false;
          void this.deleteSavedChoice(root).catch(() => undefined);
        } else {
          base = saved.daily;
        }
      }
      this.customChoice = adopt;
      this.choiceBase = adopt ? base : undefined;
      this.state.choice = adopt && saved ? saved.choice : daily ||
        { provider: 'qoder', route: 'official', model: this.state.settings?.config.qoderModel || 'Efficient' };
      if (this.state.settings) this.reconcileChoice();
      this.updatePolicy();
    }
    if (root && !this.projects.has(root)) this.projects.set(root, new Set());
  }

  private choiceKey(root: string) { return 'model:' + root.replace(/\\/g, '/').toLowerCase(); }

  private updatePolicy() {
    const policies = this.state.settings?.config.projectPolicies || {};
    const existing = Object.keys(policies).find(root => sameRoot(root, this.root));
    this.state.projectPolicy = existing ? policies[existing] : 'normal';
  }

  private assertIdle() {
    if (this.state.busy || this.operation) throw new Error('当前操作尚未结束，请先等待或取消请求。');
  }

  private editor() {
    const editor = vscode.window.activeTextEditor || this.lastEditor;
    if (!editor || editor.document.isClosed || editor.document.uri.scheme !== 'file') {
      throw new Error('请先在本地项目中打开一个源码文件。');
    }
    return editor;
  }

  private gitState(uri: vscode.Uri) {
    const state = this.gitRepository(uri)?.state;
    const dirty = state ? [...state.indexChanges, ...state.workingTreeChanges, ...(state.untrackedChanges || [])]
      .some(change => change.uri.toString() === uri.toString() || change.originalUri?.toString() === uri.toString()) : false;
    return { head: state?.HEAD?.commit || null, dirty };
  }

  private gitRepository(uri: vscode.Uri) {
    // 复用 VS Code 已经取得的 Git 状态，读取代码时不启动额外的 Git 进程。
    const git = vscode.extensions.getExtension<{ getAPI(version: 1): GitApi }>('vscode.git');
    return git?.isActive ? git.exports.getAPI(1).getRepository(uri) : undefined;
  }
}

function target({ root, path }: FileTarget): FileTarget { return { root, path }; }

function fileKey({ root, path }: FileTarget) {
  const canonical = (value: string) => process.platform === 'win32' ? value.replace(/\\/g, '/').toLowerCase() : value;
  return JSON.stringify([canonical(root), canonical(path)]);
}

function isRoute(value: unknown): value is Route { return value === 'official' || value === 'relay'; }
function isTab(value: unknown): value is Tab { return value === 'read' || value === 'history' || value === 'usage' || value === 'settings' || value === 'project'; }
function isMode(value: unknown): value is EditorMode { return value === 'selection' || value === 'function' || value === 'ask'; }
