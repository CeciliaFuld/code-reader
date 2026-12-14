import { bindingOptions, choiceKey, providerKey, providerOptions, updateQoderDefaults } from './model-bindings.js';

const { invoke, Channel } = window.__TAURI__.core;
const page = document.getElementById('page');
const notice = document.getElementById('notice');
const summaryBanner = document.getElementById('summary-banner');
const summaryBannerText = document.getElementById('summary-banner-text');
const summaryBannerCancel = document.getElementById('summary-banner-cancel');
const nav = Array.from(document.querySelectorAll('nav button'));
const pageSize = 20;
let generation = 0;
let projectFilter = '';
let startupCheck = false;
let activeSummary = null;
let lastSummary = null;
let summaryUi = null;

function node(tag, attrs, ...children) {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs ?? {})) {
    if (value !== undefined && value !== null && value !== false) element.setAttribute(name, value === true ? '' : value);
  }
  element.append(...children.flat(Infinity).filter(value => value != null && value !== false).map(value => value instanceof Node ? value : String(value)));
  return element;
}

function message(text, error = false) {
  notice.hidden = !text;
  notice.dataset.error = String(error);
  notice.setAttribute('role', error ? 'alert' : 'status');
  notice.textContent = text || '';
}

function button(text, action, options = {}) {
  const { primary = false, disabled = false, cancellable = false } = options;
  const control = node('button', { type: 'button', class: primary ? 'primary' : '', disabled }, text);
  if (action) control.addEventListener('click', async () => {
    const turn = generation;
    control.disabled = true;
    if (!cancellable) message('');
    try { await action(); }
    catch (error) { if (turn === generation) message(String(error), true); }
    finally { control.disabled = disabled; }
  });
  return control;
}

function heading(title, detail, ...actions) {
  return node('header', {}, node('div', { class: 'heading' }, node('h1', {}, title), node('div', { class: 'actions' }, actions)),
    detail && node('p', { class: 'muted' }, detail));
}
function section(title, ...children) {
  return node('section', { class: 'card stack' }, node('h2', {}, title), children);
}
function row(...children) { return node('div', { class: 'row' }, children); }
function actions(...children) { return node('div', { class: 'actions' }, children); }
function muted(text) { return node('p', { class: 'muted' }, text); }
function field(text, control) { return node('label', {}, text, control); }
function input(value = '', attrs = {}) {
  const control = node('input', attrs);
  control.value = value ?? '';
  return control;
}
function select(entries, value = '') {
  const control = node('select', {}, entries.map(([value, label]) => node('option', { value }, label)));
  control.value = value;
  return control;
}
function code(text) { return node('span', { class: 'path' }, text); }
function raw(text) {
  return node('pre', {}, typeof text === 'string' ? text : JSON.stringify(text, null, 2));
}
function dated(value) {
  const date = new Date(value);
  return value && !Number.isNaN(date.getTime()) ? date.toLocaleString('zh-CN') : '';
}
// 仅用于显示：资料路径在磁盘/配置中保留规范路径，界面上去掉 Windows 的 \\?\ 前缀。
function displayPath(value) {
  if (typeof value !== 'string') return value ?? '';
  if (value.startsWith('\\\\?\\UNC\\')) return '\\\\' + value.slice(8);
  if (value.startsWith('\\\\?\\')) return value.slice(4);
  return value;
}
// 统一金额显示，去掉浮点尾数并保留单位（credits 等）；未知值不伪造为 0。
function money(value, unit = '', digits = 8) {
  if (value == null || value === '') return '未知';
  const number = Number(value);
  const text = Number.isFinite(number)
    ? number.toLocaleString('zh-CN', { maximumSignificantDigits: digits })
    : String(value);
  return unit ? text + ' ' + unit : text;
}

function syncSummaryView() {
  const running = Boolean(activeSummary);
  if (summaryBanner) {
    summaryBanner.hidden = !running;
    if (running && summaryBannerText) {
      summaryBannerText.textContent = `正在生成项目总述：${activeSummary.name} · ${activeSummary.statusText}`;
    }
    if (summaryBannerCancel) {
      summaryBannerCancel.hidden = !running;
      summaryBannerCancel.disabled = Boolean(activeSummary?.cancelRequested);
    }
  }
  if (!summaryUi) return;
  const currentRoot = summaryUi.currentRoot();
  const state = activeSummary ?? (lastSummary && lastSummary.root === currentRoot ? lastSummary : null);
  if (!state) {
    summaryUi.output.hidden = true;
    summaryUi.project.disabled = false;
    summaryUi.start.disabled = !currentRoot;
    summaryUi.start.title = '';
    return;
  }
  summaryUi.output.hidden = false;
  summaryUi.target.textContent = '目标项目：' + state.name;
  summaryUi.status.textContent = state.statusText;
  summaryUi.status.className = state.error ? 'warning' : 'muted';
  summaryUi.text.textContent = state.text ?? '';
  summaryUi.cancel.hidden = !running;
  summaryUi.cancel.disabled = Boolean(activeSummary?.cancelRequested);
  summaryUi.project.disabled = running;
  summaryUi.start.disabled = !currentRoot;
  summaryUi.start.title = running ? '正在生成项目总述，请等待完成或先停止生成' : '';
}

async function cancelActiveSummary() {
  if (!activeSummary || activeSummary.cancelRequested) return;
  activeSummary.cancelRequested = true;
  activeSummary.statusText = '正在取消，等待最终状态…';
  syncSummaryView();
  try {
    await invoke('cancel_project_summary');
  } catch (error) {
    if (activeSummary) {
      activeSummary.cancelRequested = false;
      activeSummary.statusText = '取消请求发送失败：' + String(error);
      syncSummaryView();
    }
    message('取消请求发送失败：' + String(error), true);
  }
}

function finishSummary(root, completed, failure) {
  if (!activeSummary || activeSummary.root !== root) return;
  const { name, text, failureMessage } = activeSummary;
  let status;
  let statusText;
  let error = false;
  if (failure) {
    status = 'failed';
    error = true;
    statusText = '项目总述失败：' + failure;
  } else if (completed?.status === 'cancelled') {
    status = 'cancelled';
    statusText = '项目总述已取消。';
  } else if (completed?.status === 'failed') {
    status = 'failed';
    error = true;
    const detail = completed.error || completed.message || failureMessage;
    statusText = detail ? '项目总述生成失败：' + detail : '项目总述生成失败。';
  } else {
    status = 'completed';
    const errors = [];
    if (completed?.memoryError) errors.push('记忆摘录未写入：' + completed.memoryError);
    if (completed?.frameworkError) errors.push('知识框架文件未写入：' + completed.frameworkError);
    const saved = completed?.saved !== false;
    const base = !saved
      ? '项目分析未能保存到记忆。'
      : completed?.frameworkPath
        ? '项目知识框架已保存到记忆和文件：' + completed.frameworkPath
        : '项目分析已保存到记忆；知识框架文件未生成。';
    statusText = [base, ...errors].join('\n');
    error = errors.length > 0 || !saved;
  }
  lastSummary = { root, name, status, statusText, text, error };
  activeSummary = null;
  syncSummaryView();
  const onMemory = Boolean(summaryUi && summaryUi.currentRoot() === root);
  if (status !== 'completed' || error) message(statusText, error);
  if (onMemory && status === 'completed') {
    Promise.resolve().then(() => summaryUi.reload?.()).catch(reloadError => message('刷新记忆列表失败：' + String(reloadError), true));
  }
}

if (summaryBannerCancel) summaryBannerCancel.addEventListener('click', () => { cancelActiveSummary(); });

async function rpc(method, params = {}) {
  try {
    const result = await invoke('backend_call', { method, params });
    connection(true);
    return result;
  } catch (error) {
    if (/后台|共享连接|数据目录/.test(String(error))) connection(false);
    throw error;
  }
}
function connection(connected) {
  document.getElementById('connection-dot').dataset.connected = String(connected);
  document.getElementById('connection-label').textContent = connected ? '本地后台已连接' : '本地后台待连接';
}
function pick(kind) { return invoke('choose_path', { kind }); }
function projects(overview) {
  const entries = [['', '所有项目'], ...overview.projects.map(item => [item.root, item.name || item.root])];
  if (projectFilter && !entries.some(([root]) => root === projectFilter)) entries.push([projectFilter, projectFilter]);
  return select(entries, projectFilter);
}
function byProject(root) { return root ? { root } : {}; }

function item(title, context, action) {
  const control = button('', action);
  control.classList.add('item');
  control.append(node('strong', {}, title), node('small', {}, context));
  return control;
}
function markSelected(collection, selected) {
  for (const entry of collection.querySelectorAll('.item')) {
    entry.setAttribute('aria-selected', String(entry === selected));
  }
}

async function memory(turn, options = {}) {
  const overview = await rpc('manager.overview');
  const paths = await rpc('manager.paths.get');
  if (turn !== generation) return;
  // 总述任务在模块级存活；返回记忆页时保持目标任务可见，避免跨项目串状态。
  if (activeSummary) projectFilter = activeSummary.root;
  const project = projects(overview);
  const filterPath = input('', { placeholder: '例如 src/main.rs' });
  const results = node('div', { class: 'collection' });
  const detail = section('所选记忆', muted('选择一条记录查看原文和来源。'));
  let offset = 0;
  let revision = 0;
  const more = button('加载更多', () => load(true));
  more.hidden = true;

  function noteView(note) {
    const title = input(note.title, { maxlength: 200 });
    const text = node('textarea', { rows: 12, maxlength: 64000 });
    text.value = note.text;
    const annotations = note.sources?.map(source => {
      const lines = source.startLine ? ' · 行 ' + source.startLine + '–' + source.endLine : '';
      return node('li', {}, code((source.path ?? '') + lines), source.role && ' · ' + source.role);
    });
    detail.replaceChildren(
      node('h2', {}, note.title),
      note.path && code(note.path),
      muted((note.status === 'stale' ? '来源已变更' : '已记录') + (note.userEdited ? ' · 已手动编辑' : '') + ' · ' + dated(note.updated)),
      raw(note.text),
      note.sourceHash && node('details', {}, node('summary', {}, '来源版本'), code(note.sourceHash), Boolean(annotations?.length) && node('ul', {}, annotations)),
      node('details', { class: 'stack' }, node('summary', {}, '编辑笔记'), field('标题', title), field('正文', text),
        button('保存笔记', async () => {
          await rpc('memory.update', { id: note.id, title: title.value, text: text.value });
          await load(false, note.id);
          message('笔记已保存。');
        }, { primary: true }))
    );
  }

  async function load(append = false, selectedId) {
    const version = ++revision;
    if (!append) offset = 0;
    const data = await rpc('memory.list', { ...byProject(project.value), path: filterPath.value.trim() || undefined, offset, limit: pageSize });
    if (turn !== generation || version !== revision) return;
    if (!append) {
      results.replaceChildren();
      detail.replaceChildren(node('h2', {}, '所选记忆'), muted('选择一条记录查看原文和来源。'));
    }
    const kinds = { projectSummary: '项目总述', codeNote: '代码纲要', knowledge: '资料' };
    for (const note of data.items) {
      const entry = item(note.title, (kinds[note.kind] ?? note.kind) + (note.status === 'stale' ? ' · 来源已变更' : ''), () => {
        markSelected(results, entry);
        noteView(note);
      });
      results.append(entry);
      if (note.id === selectedId) {
        markSelected(results, entry);
        noteView(note);
      }
    }
    if (!results.childElementCount) results.append(muted('此范围暂无记忆。'));
    offset += data.items.length;
    more.hidden = !data.hasMore;
  }
  project.addEventListener('change', () => {
    projectFilter = project.value;
    summary.disabled = !project.value;
    syncSummaryView();
    load().catch(error => message(String(error), true));
  });
  filterPath.addEventListener('keydown', event => {
    if (event.key === 'Enter') load().catch(error => message(String(error), true));
  });

  const summaryOutput = node('div', { class: 'stack', hidden: true });
  const summaryTarget = muted('');
  const summaryText = raw('');
  const summaryStatus = muted('正在准备项目上下文…');
  const cancel = node('button', { type: 'button' }, '停止生成');
  cancel.addEventListener('click', () => { cancelActiveSummary(); });
  cancel.hidden = true;
  summaryOutput.append(summaryTarget, summaryStatus, summaryText, actions(cancel));
  const summary = button('建立/更新项目知识框架', async () => {
    if (activeSummary) {
      message(`正在生成「${activeSummary.name}」的项目总述，请等待完成或先点击“停止生成”。`);
      syncSummaryView();
      return;
    }
    if (!project.value) {
      message('请先选择项目。', true);
      return;
    }
    const root = project.value;
    const target = overview.projects.find(entry => entry.root === root);
    projectFilter = root;
    activeSummary = {
      root,
      name: target?.name || displayPath(root),
      statusText: '正在准备项目上下文…',
      text: '',
      cancelRequested: false
    };
    lastSummary = null;
    syncSummaryView();
    const progress = new Channel();
    progress.onmessage = reply => {
      if (!activeSummary || activeSummary.root !== root) return;
      if (reply.type === 'text') {
        activeSummary.text += reply.data.delta ?? '';
        activeSummary.statusText = '正在写入项目总述…';
      }
      if (reply.type === 'status' && reply.data?.message) {
        activeSummary.statusText = reply.data.message;
        if (reply.data.failed) activeSummary.failureMessage = reply.data.message;
      }
      if (reply.type === 'result' && reply.data?.accepted) {
        activeSummary.statusText = '正在等待模型响应…';
      }
      syncSummaryView();
    };
    let completed = null;
    let failure = null;
    try {
      completed = await invoke('project_summary', { root, progress });
    } catch (error) {
      failure = String(error);
    }
    finishSummary(root, completed, failure);
  });
  summary.disabled = !project.value;
  const chooseProject = button('选择项目', async () => {
    const [root] = await pick('directory');
    if (!root) return;
    projectFilter = root;
    await navigate('memory');
  });

  const sources = node('ul', { class: 'fields' });
  const teaching = node('ul', { class: 'fields' });
  async function savePaths(next) {
    Object.assign(paths, await rpc('manager.paths.set', { knowledgeSources: next.knowledgeSources, teachingFiles: next.teachingFiles, exportDir: next.exportDir ?? null }));
    showSources();
  }
  function showSources() {
    sources.replaceChildren(...(paths.knowledgeSources ?? []).map(path => node('li', {}, actions(code(displayPath(path)),
      button('移除路径', () => savePaths({ ...paths, knowledgeSources: (paths.knowledgeSources ?? []).filter(entry => entry !== path) }))))));
    teaching.replaceChildren(...(paths.teachingFiles ?? []).map(path => node('li', {}, actions(code(displayPath(path)),
      button('移除路径', () => savePaths({ ...paths, teachingFiles: (paths.teachingFiles ?? []).filter(entry => entry !== path) }))))));
    exportTarget.textContent = paths.exportDir ? displayPath(paths.exportDir) : '使用默认导出目录';
  }
  async function importPaths(selected) {
    if (!selected.length) return;
    const result = await rpc('memory.import', { paths: selected, ...byProject(project.value) });
    // 选择器返回的路径可能与已保存的规范路径写法不同，交给后台 canonicalize 后去重，
    // 这里不再用原始路径做 Set 拼接；savePaths 会采用后台返回的规范结果。
    const existing = paths.knowledgeSources ?? [];
    // “重新索引已选资料”传入的就是现有数组，直接沿用，避免把同一批路径重复送两遍触发数量上限。
    await savePaths({ ...paths, knowledgeSources: selected === existing ? existing : [...existing, ...selected] });
    await load();
    message(['已索引 ' + result.imported + ' 份资料。', result.truncated && '达到本次索引上限。', ...(result.warnings ?? [])].filter(Boolean).join('\n'));
  }
  const exportTarget = code('');
  showSources();
  const pathPanel = section('资料与导出路径',
    actions(button('导入 Markdown / TXT', async () => importPaths(await pick('documents'))),
      button('索引资料目录', async () => importPaths(await pick('directory'))),
      button('重新索引已选资料', () => importPaths(paths.knowledgeSources ?? []))),
    sources,
    row(field('教学参考文件（如 AGENTS.md、SKILL.md）', teaching), button('选择教学文件', async () => {
      const selected = await pick('documents');
      if (selected.length > 4) throw new Error('最多可选择 4 个教学参考文件。');
      if (selected.length) await savePaths({ ...paths, teachingFiles: selected });
    }), button('使用内置教学', () => savePaths({ ...paths, teachingFiles: paths.bundledTeachingFiles }))),
    row(field('Markdown 导出目录', exportTarget), button('选择目录', async () => {
      const [dir] = await pick('directory');
      if (dir) await savePaths({ ...paths, exportDir: dir });
    }), button('导出记忆', async () => {
      const out = await rpc('memory.export', byProject(project.value));
      message((out.paths ?? []).join('\n') + (out.truncated ? '\n达到本次导出上限。' : ''));
    })),
    field('共享数据目录', code(displayPath(paths.dataDir ?? overview.dataDir)))
  );
  if (activeSummary) project.value = activeSummary.root;
  page.replaceChildren(
    heading('知识与记忆', overview.noteCount + ' 条记忆 · ' + overview.projects.length + ' 个项目',
      button('刷新', () => navigate('memory')), chooseProject, summary),
    node('div', { class: 'stack' }, pathPanel, summaryOutput,
      row(field('项目', project), field('文件路径', filterPath), button('筛选', () => load())),
      node('div', { class: 'split' }, section('记忆列表', results, more), detail))
  );
  summaryUi = {
    output: summaryOutput,
    target: summaryTarget,
    status: summaryStatus,
    text: summaryText,
    cancel,
    start: summary,
    project,
    currentRoot: () => project.value,
    reload: () => load()
  };
  syncSummaryView();
  await load(false, options.selectedId);
}

async function conversations(turn) {
  const overview = await rpc('manager.overview');
  if (turn !== generation) return;
  const project = projects(overview);
  const filterPath = input('', { placeholder: '例如 src/main.rs' });
  const scope = select([['active', '当前对话'], ['archived', '已归档'], ['all', '全部状态']], 'all');
  const results = node('div', { class: 'collection' });
  const detail = section('对话原文', muted('选择一条对话，查看完整问题、讲解和反馈。'));
  let offset = 0;
  let revision = 0;
  let detailRevision = 0;
  const more = button('加载更多', () => load(true));
  more.hidden = true;

  async function load(append = false, selectedId) {
    const version = ++revision;
    if (!append) {
      offset = 0;
      detailRevision++;
    }
    const data = await rpc('conversation.list', {
      ...byProject(project.value), path: filterPath.value.trim() || undefined,
      archived: scope.value === 'all' ? undefined : scope.value === 'archived', offset, limit: pageSize
    });
    if (turn !== generation || version !== revision) return;
    if (!append) {
      results.replaceChildren();
      detail.replaceChildren(node('h2', {}, '对话原文'), muted('选择一条对话，查看完整问题、讲解和反馈。'));
    }
    for (const conversation of data.items) {
      const entry = item(conversation.title || conversation.path, conversation.path + ' · ' + conversation.turnCount + ' 轮' + (conversation.archived ? ' · 已归档' : ''), async () => {
        markSelected(results, entry);
        await show(conversation.id);
      });
      results.append(entry);
      if (conversation.id === selectedId) {
        markSelected(results, entry);
        await show(conversation.id);
      }
    }
    if (!results.childElementCount) results.append(muted('此范围暂无对话记录。'));
    offset += data.items.length;
    more.hidden = !data.hasMore;
  }

  function transcribe(turn) {
    const fields = [
      ['问题', turn.question],
      ['讲解原文', turn.body],
      ['练习问题', turn.quiz?.question],
      ['我的作答', turn.studentAnswer],
      ['批改反馈', turn.feedback]
    ];
    const model = turn.choice?.model;
    return node('article', {},
      node('div', { class: 'heading' }, node('h3', {}, dated(turn.created ?? turn.updated) || '对话轮次'),
        muted([model, turn.status].filter(Boolean).join(' · '))),
      fields.filter(([, value]) => value).map(([label, value]) => node('section', {}, node('h3', {}, label), raw(value))),
      turn.context && node('details', {}, node('summary', {}, '查看发送上下文'), raw(turn.context))
    );
  }

  async function show(id) {
    const version = ++detailRevision;
    const data = await rpc('conversation.get', { id, limit: 8, raw: true });
    if (turn !== generation || version !== detailRevision) return;
    const transcript = node('div', {}, data.turns.map(transcribe));
    let shown = data.turns.length;
    const older = button('加载更早轮次', async () => {
      const next = await rpc('conversation.get', { id, offset: shown, limit: 8, raw: true });
      if (turn !== generation || version !== detailRevision) return;
      transcript.prepend(...next.turns.map(transcribe));
      shown += next.turns.length;
      older.hidden = !next.hasMore;
    });
    older.hidden = !data.hasMore;
    detail.replaceChildren(
      node('h2', {}, data.title || '对话原文'),
      code(data.root + ' · ' + data.path),
      actions(
        button(data.archived ? '恢复为当前对话' : '归档对话', async () => {
          if (data.archived && !window.confirm('恢复此对话会归档同一文件目前的对话。继续恢复？')) return;
          await rpc(data.archived ? 'conversation.restore' : 'conversation.archive', { id });
          await load(false, id);
        }),
        button('为此文件新建对话', async () => {
          if (!window.confirm('新建对话会归档此文件目前的对话。继续新建？')) return;
          const created = await rpc('conversation.new', { root: data.root, path: data.path });
          if (scope.value === 'archived') scope.value = 'all';
          await load(false, created.id);
          message('已新建对话。可以回到 VS Code 继续提问。');
        })),
      older, shown ? transcript : muted('此对话还没有轮次。')
    );
  }
  project.addEventListener('change', () => { projectFilter = project.value; load().catch(error => message(String(error), true)); });
  scope.addEventListener('change', () => load().catch(error => message(String(error), true)));
  filterPath.addEventListener('keydown', event => { if (event.key === 'Enter') load().catch(error => message(String(error), true)); });
  page.replaceChildren(
    heading('原始对话', overview.conversationCount + ' 条对话 · 从共用资料库读取', button('刷新', () => navigate('conversations'))),
    node('div', { class: 'stack' },
      row(field('项目', project), field('文件路径', filterPath), field('归档状态', scope), button('筛选', () => load())),
      node('div', { class: 'split' }, section('对话列表', results, more), detail))
  );
  await load();
}

const protocolNames = {
  chatCompletions: 'OpenAI Chat Completions',
  responses: 'OpenAI Responses',
  anthropic: 'Anthropic Messages'
};

async function connections(turn) {
  const { config, keyStatus = {}, modelCapabilities } = await rpc('settings.get');
  if (turn !== generation) return;
  if (!modelCapabilities?.deepseekCatalogRefresh) {
    page.replaceChildren(heading('需要重启后台', '检测到旧后台。请关闭管理器与使用伴读的 VS Code 窗口，等待约 30 秒，再从新版入口打开；已有资料与密钥会保留。'));
    return;
  }
  let projectOverview = null;
  let projectOverviewError = '';
  try {
    projectOverview = await rpc('manager.overview');
  } catch (error) {
    projectOverviewError = String(error);
  }
  if (turn !== generation) return;
  let editing = '';
  let draft = structuredClone(config);
  draft.connections ??= [];
  draft.roleBindings ??= { project: null, daily: null };
  draft.workbuddy ??= {enabled:false,autoCheckin:false,dshDataDir:''};
  draft.projectPolicies ??= {};
  let modelCatalog = { qoder: [] };
  const roleDraft = { ...draft.roleBindings };
  const roleProviders = Object.fromEntries(Object.entries(roleDraft).map(([role, choice]) => [role, providerKey(choice)]));
  let roleSection;
  const body = node('div', { class: 'stack' });
  const quota = node('div', { class: 'stack' });
  async function loadQuota(refresh = false) {
    const result = await rpc('usage', { refresh });
    if (turn !== generation) return;
    const reading = result.qoder;
    const remaining = (value, total, used) => {
      if (value != null) return money(value, 'credits');
      if (typeof total === 'number' && typeof used === 'number') return money(Math.max(0, total - used), 'credits');
      return '未知';
    };
    quota.replaceChildren(...[
      reading ? muted(`套餐剩余 ${remaining(reading.planRemaining, reading.planTotal, reading.planUsed)} · 叠加包剩余 ${remaining(reading.addOnRemaining, reading.addOnTotal, reading.addOnUsed)}${reading.orgRemaining == null ? '' : ' · 企业包剩余 ' + money(reading.orgRemaining, 'credits')}`) : muted('还没有账户额度读数。'),
      reading ? muted((reading.source === 'manual' ? '手动记录' : 'Qoder 账户读数') + ' · ' + (reading.timestamp ?? '')) : null,
      result.qoderError ? muted(result.qoderError) : null,
      button('刷新 Qoder 剩余积分', () => loadQuota(true)),
      muted('查询不启动模型任务。参考倍率来自实时目录，不等于每次请求固定扣分；实际消耗在完成后读取。')
    ].filter(Boolean));
    const rows = (result.ledger?.byModel ?? []).filter(item => item.provider === 'qoder');
    if (rows.length) quota.append(muted('按所选模型估算结算：' + rows.map(item => item.model + ' ' + money(item.spent, item.unit || 'credits') + '（未知 ' + item.unknownRequests + ' 次）').join('；')));
    const entries = (result.ledger?.entries ?? []).filter(item => item.provider === 'qoder');
    if (entries.length) quota.append(muted('月度账本估算：' + entries.map(item => `${item.route} 已结算 ${money(item.spent, item.unit || 'credits')} · 未结算预占 ${money(item.reserved, item.unit || 'credits')}`).join('；')));
  }

  function options() {
    return bindingOptions(draft, modelCatalog);
  }
  async function saveConfig(edit) {
    const { config: latest, keyStatus: latestKeys } = await rpc('settings.get');
    latest.connections ??= [];
    latest.roleBindings ??= { project: null, daily: null };
    edit(latest);
    await rpc('settings.set', { config: latest });
    draft = latest;
    Object.assign(keyStatus, latestKeys);
    message('AI 连接设置已保存。');
  }
  function budgetLimit(control) {
    if (control.validity?.badInput) throw new Error('预算请输入非负数字，或留空表示不限制');
    if (control.value === '') return null;
    const value = Number(control.value);
    if (!Number.isFinite(value) || value < 0 || control.validity?.rangeUnderflow) throw new Error('预算请输入非负数字，或留空表示不限制');
    return value;
  }
  function renderRoles() {
    const entries = options();
    const controls = [['project', '项目规划与知识框架'], ['daily', '日常伴读与追问']].map(([role, title]) => {
      const provider = select([['', '请选择 AI 通道'], ...providerOptions(draft)], roleProviders[role] ?? '');
      const model = select([], '');
      const status = muted('');
      function updateModels() {
        const available = entries.filter(([, , choice]) => providerKey(choice) === provider.value);
        model.replaceChildren(node('option', { value: '' }, available.length ? '请选择模型' : '先读取目录或添加模型'));
        for (const [key, label] of available) model.append(node('option', { value: key }, label));
        model.value = choiceKey(roleDraft[role]);
        if (!model.value) model.value = '';
        status.textContent = provider.value.startsWith('deepseek:') ? '先在下方读取模型目录、填写对应价格并保存，再保存角色。密钥无需重新填写。' :
          provider.value.startsWith('api:') ? '模型与价格由下方 API 连接配置；目录查询不等于已验证生成。' :
            provider.value.startsWith('workbuddy:') ? '仅显示中国厂商模型；原海外模型选择需重新选择。' : '';
      }
      provider.addEventListener('change', () => { roleProviders[role] = provider.value; roleDraft[role] = null; updateModels(); });
      model.addEventListener('change', () => { roleDraft[role] = entries.find(([key]) => key === model.value)?.[2] ?? null; });
      updateModels();
      return node('div', { class: 'stack' }, node('h3', {}, title), field('AI 通道', provider), field('模型', model), status);
    });
    roleSection.replaceChildren(node('h2', {}, '任务与模型分工'),
      muted('项目规划可选更强的模型，日常伴读可选更经济的模型。分别选择通道和模型；日常点击即提交，项目规划单独确认。'),
      node('div', { class: 'field-grid' }, controls),
      button('刷新可用模型目录', async () => { await loadModels(true); }),
      button('保存角色', async () => {
        await saveConfig(latest => { latest.roleBindings = { ...roleDraft }; });
      }, { primary: true }),
      modelCatalog.warnings?.length ? node('details', {}, node('summary', {}, '模型目录提示'), muted(modelCatalog.warnings.join('；'))) : null);
  }
  async function loadModels(refresh = false) {
    modelCatalog = await rpc('models', { refresh });
    if (turn === generation) {
      renderRoles();
      if (refresh) message(`目录读取完成：Qoder ${modelCatalog.qoder?.length ?? 0} 个，DeepSeek 官方 ${modelCatalog.official?.length ?? 0} 个，中转 ${modelCatalog.relay?.length ?? 0} 个。${modelCatalog.warnings?.length ? '部分通道有提示，请展开“模型目录提示”核对。' : ''}模型可选不代表价格已配置，生成前仍需保存价格。`);
    }
  }
  function keyEditor(route) {
    const credential = input('', { type: 'password', autocomplete: 'new-password', placeholder: keyStatus?.[route] ? '已保存，可替换' : '输入密钥' });
    const tested = node('div', { class: 'muted', role: 'status' });
    return node('div', { class: 'fields' },
      muted('密钥只保存在 Windows 凭据管理器。点击“测试模型列表”会用它向此连接的服务地址发送认证请求，不上传项目代码、不生成回答。'),
      row(field('Windows 凭据', credential), button('保存密钥', async () => {
        if (!credential.value.trim()) throw new Error('请输入密钥。');
        await rpc('secret.set', { route, key: credential.value.trim() });
        credential.value = '';
        keyStatus[route] = true;
        credential.placeholder = '已保存，可替换';
        message('密钥已保存到 Windows 凭据。');
      }), button('清空密钥', async () => {
        if (!window.confirm('从 Windows 凭据管理器中移除此连接的密钥？')) return;
        await rpc('secret.set', { route, key: '' });
        keyStatus[route] = false;
        credential.value = '';
        credential.placeholder = '输入密钥';
        message('连接密钥已移除。');
      }), button('测试模型列表', async () => {
        tested.textContent = '';
        const test = await rpc('connection.test', { route });
        tested.textContent = test.models?.length ? '可用模型：' + test.models.slice(0, 12).join('、') : '已连接，服务暂未返回模型。';
        if (route === 'official' || route === 'relay') {
          modelCatalog[route] = test.models ?? [];
          renderRoles();
        }
      })),
      tested);
  }
  function connectionEditor(record) {
    const editor = node('div', { class: 'stack' });
    const name = input(record.name, { maxlength: 100 });
    const protocol = select(Object.entries(protocolNames), record.protocol);
    const base = input(record.baseUrl, { placeholder: 'https://api.example.com/v1' });
    const model = input(record.model, { placeholder: '服务商提供的模型名称' });
    const prices = node('div', { class: 'stack' });
    const rows = [];
    const addModel = (id = '', price = {}) => {
      const entry = {
        model: input(id),
        input: input(price.inputPerMillion, { type: 'number', min: 0, step: 'any' }),
        output: input(price.outputPerMillion, { type: 'number', min: 0, step: 'any' }),
        cacheHit: input(price.cacheHitPerMillion, { type: 'number', min: 0, step: 'any' })
      };
      const form = row(field('模型 ID', entry.model), field('输入/百万 tokens', entry.input), field('输出/百万 tokens', entry.output), field('缓存命中/百万 tokens', entry.cacheHit), button('移除模型', () => { rows.splice(rows.indexOf(entry), 1); form.remove(); }));
      rows.push(entry); prices.append(form);
    };
    const configured = { ...(record.modelPrices ?? {}) };
    if (record.model && !configured[record.model]) configured[record.model] = { inputPerMillion: record.inputPerMillion, outputPerMillion: record.outputPerMillion, cacheHitPerMillion: record.cacheHitPerMillion };
    for (const [id, price] of Object.entries(configured)) addModel(id, price);
    if (!rows.length) addModel();
    const currency = input(record.currency ?? 'USD', { maxlength: 12 });
    const unknown = input('', { type: 'checkbox' }); unknown.checked = record.allowUnknownPricing ?? false;
    const legacyMaxTokens = input('', { type: 'checkbox' });
    const omitStreamOptions = input('', { type: 'checkbox' });
    legacyMaxTokens.checked = record.legacyMaxTokens ?? false;
    omitStreamOptions.checked = record.omitStreamOptions ?? false;
    const compatible = actions(node('label', { class: 'inline' }, legacyMaxTokens, '使用 max_tokens'),
      node('label', { class: 'inline' }, omitStreamOptions, '省略 stream_options'));
    compatible.hidden = protocol.value !== 'chatCompletions';
    protocol.addEventListener('change', () => { compatible.hidden = protocol.value !== 'chatCompletions'; });
    editor.append(
      node('div', { class: 'field-grid' }, field('连接名称', name), field('API 协议', protocol), field('服务地址', base), field('默认模型', model), field('结算币种', currency)),
      prices, actions(button('添加模型价格', () => addModel())),
      node('label', { class: 'inline' }, unknown, '按倍率收费 / 费用未知：每次发送前确认，金额预算不可核算'),
      muted('每个模型分别填写单价；空白价格不会按免费处理。保存连接保留现有项目/日常角色，角色切换在上方单独保存。'),
      compatible,
      actions(button('保存连接', async () => {
        const rate = value => value === '' ? null : Number(value);
        const records = rows.map(entry => [entry.model.value.trim(), {
          inputPerMillion: rate(entry.input.value),
          outputPerMillion: rate(entry.output.value),
          cacheHitPerMillion: rate(entry.cacheHit.value)
        }]).filter(([id]) => id);
        if (new Set(records.map(([id]) => id)).size !== records.length) throw new Error('同一连接内的模型 ID 不能重复。');
        const modelPrices = Object.fromEntries(records);
        const defaultModel = model.value.trim();
        if (!Object.hasOwn(modelPrices, defaultModel)) throw new Error('请为默认模型添加价格条目。');
        const saved = {
          id: record.id || crypto.randomUUID(),
          name: name.value.trim(),
          protocol: protocol.value,
          baseUrl: base.value.trim(),
          model: defaultModel,
          allowUnknownPricing: unknown.checked,
          // 只保留当前编辑器里的模型，不再累积旧的 record.models，避免已移除模型继续出现在角色绑定中。
          models: [...new Set([defaultModel, ...Object.keys(modelPrices)].filter(Boolean))], modelPrices,
          inputPerMillion: modelPrices[defaultModel].inputPerMillion,
          outputPerMillion: modelPrices[defaultModel].outputPerMillion,
          cacheHitPerMillion: modelPrices[defaultModel].cacheHitPerMillion ?? null,
          currency: currency.value.trim(),
          legacyMaxTokens: protocol.value === 'chatCompletions' && legacyMaxTokens.checked,
          omitStreamOptions: protocol.value === 'chatCompletions' && omitStreamOptions.checked
        };
        if (!saved.name || !saved.model || !saved.baseUrl) throw new Error('请填写连接名称、服务地址和模型。');
        const clearedRoles = [];
        await saveConfig(latest => {
          const index = latest.connections.findIndex(candidate => candidate.id === saved.id);
          if (index === -1) latest.connections.push(saved);
          else latest.connections[index] = saved;
          for (const [role, title] of [['project', '项目规划与知识框架'], ['daily', '日常伴读与追问']]) {
            if (latest.roleBindings[role]?.provider === 'api' && latest.roleBindings[role].route === saved.id && !saved.models.includes(latest.roleBindings[role].model)) {
              latest.roleBindings[role] = null;
            }
            const draftChoice = roleDraft[role];
            if (draftChoice?.provider === 'api' && draftChoice.route === saved.id && !saved.models.includes(draftChoice.model)) {
              roleDraft[role] = null;
              roleProviders[role] = '';
              if (!clearedRoles.includes(title)) clearedRoles.push(title);
            }
          }
        });
        editing = saved.id;
        render();
        if (clearedRoles.length) message('连接已保存；以下角色使用的模型已被移除，请重新选择并保存角色：' + clearedRoles.join('、'));
      }, { primary: true }), button('取消编辑', () => { editing = ''; render(); }),
      record.id && button('删除连接', async () => {
        if (!window.confirm('删除「' + record.name + '」并解除引用它的角色绑定？')) return;
        const clearedRoles = [];
        await saveConfig(latest => {
          latest.connections = latest.connections.filter(candidate => candidate.id !== record.id);
          for (const role of ['project', 'daily']) {
            const choice = latest.roleBindings[role];
            if (choice?.provider === 'api' && choice.route === record.id) latest.roleBindings[role] = null;
            // 草稿同样指向被删连接时清空，否则之后点“保存角色”会把旧 API 绑定写回去。
            const draftChoice = roleDraft[role];
            if ((draftChoice?.provider === 'api' && draftChoice.route === record.id) || roleProviders[role] === 'api:' + record.id) {
              roleDraft[role] = null;
              roleProviders[role] = '';
              const title = role === 'project' ? '项目规划与知识框架' : '日常伴读与追问';
              if (!clearedRoles.includes(title)) clearedRoles.push(title);
            }
          }
        });
        editing = '';
        render();
        if (clearedRoles.length) message('连接已删除；以下角色草稿已清空，请重新选择：' + clearedRoles.join('、'));
      })),
      record.id && keyEditor('api:' + record.id)
    );
    return editor;
  }
  function deepseekEditor(route) {
    const settings = draft.routes[route];
    const base = input(settings.baseUrl, { readonly: route === 'official' });
    const currency = input(settings.currency || 'USD', { maxlength: 3 });
    const unknown = input('', { type: 'checkbox' }); unknown.checked = settings.allowUnknownPricing ?? false;
    const thinking = select([['none', '关闭思考 · 直接回答'], ['low', '低强度'], ['high', '高强度'], ['max', '最高强度']], settings.thinkingEffort || 'none');
    const defaultModel = input(settings.model, { placeholder: '未单独绑定时使用的模型 ID' });
    const prices = node('div', { class: 'stack' });
    const rows = [];
    const addModel = (model = '', price = {}) => {
      const entry = {
        model: input(model),
        input: input(price.inputPerMillion, { type: 'number', min: 0, step: 'any' }),
        output: input(price.outputPerMillion, { type: 'number', min: 0, step: 'any' }),
        cacheHit: input(price.cacheHitPerMillion, { type: 'number', min: 0, step: 'any' })
      };
      const form = row(field('模型 ID', entry.model), field('输入/百万 tokens', entry.input), field('输出/百万 tokens', entry.output), field('缓存命中/百万 tokens', entry.cacheHit), button('移除模型', () => { rows.splice(rows.indexOf(entry), 1); form.remove(); }));
      rows.push(entry);
      prices.append(form);
    };
    const configured = { ...(settings.modelPrices ?? {}) };
    if (settings.model && !configured[settings.model]) configured[settings.model] = { inputPerMillion: settings.inputPerMillion, outputPerMillion: settings.outputPerMillion, cacheHitPerMillion: settings.cacheHitPerMillion };
    for (const [model, price] of Object.entries(configured)) addModel(model, price);
    return node('article', { class: 'stack' },
      node('h3', {}, route === 'official' ? 'DeepSeek 官方 · 一份密钥，多个模型' : 'DeepSeek 中转'),
      row(field('服务地址', base), field('币种', currency)),
      row(field('默认模型 ID', defaultModel), field('模型思考强度', thinking)),
      muted('思考和正文共用回答长度；高/最高强度建议在“生成与费用”中增加回答长度，避免只思考未形成正文。'), prices,
      route === 'relay' && node('label', { class: 'inline' }, unknown, '按倍率收费 / 费用未知：每次发送前确认，金额预算不可核算'),
      actions(button('添加模型', () => addModel()), button('读取模型目录并添加待定价项', async () => {
        const test = await rpc('connection.test', { route });
        modelCatalog[route] = test.models ?? [];
        for (const model of test.models ?? []) if (!rows.some(entry => entry.model.value.trim() === model)) addModel(model);
        renderRoles();
        message('已添加服务返回的模型；请填写价格并点击“保存地址、模型与价格”。');
      }), route === 'official' && button('添加官方 Pro / Flash 参考配置', () => {
        for (const [model, inputRate, outputRate] of [['deepseek-v4-pro', 1.32, 3.96], ['deepseek-flash', 0.30, 1.20]]) {
          if (!rows.some(entry => entry.model.value.trim() === model)) addModel(model, { inputPerMillion: inputRate, outputPerMillion: outputRate });
        }
        currency.value = 'USD';
        if (!defaultModel.value) defaultModel.value = 'deepseek-flash';
      })),
      route === 'official' && muted('参考配置核对于2026-12-06，采用官方高峰、输入未命中缓存的美元单价作保守估算，可自行修改。实际费用受时段、缓存等影响，以官方账单为准。不会自动查询账户或产生模型调用。'),
      button('保存地址、模型与价格', async () => {
        const rate = value => value === '' ? null : Number(value);
        const records = rows.map(entry => [entry.model.value.trim(), {
          inputPerMillion: rate(entry.input.value),
          outputPerMillion: rate(entry.output.value),
          cacheHitPerMillion: rate(entry.cacheHit.value)
        }]).filter(([model]) => model);
        if (new Set(records.map(([model]) => model)).size !== records.length) throw new Error('同一连接内的模型 ID 不能重复。');
        const modelPrices = Object.fromEntries(records);
        const model = defaultModel.value.trim() || records[0]?.[0] || '';
        if (model && !Object.hasOwn(modelPrices, model)) throw new Error('请先为默认模型添加对应的价格条目。');
        await saveConfig(latest => {
          latest.routes[route] = { ...latest.routes[route], baseUrl: base.value.trim(), currency: currency.value.trim(), model, modelPrices, thinkingEffort: thinking.value, allowUnknownPricing: route === 'relay' && unknown.checked, inputPerMillion: modelPrices[model]?.inputPerMillion ?? null, outputPerMillion: modelPrices[model]?.outputPerMillion ?? null, cacheHitPerMillion: modelPrices[model]?.cacheHitPerMillion ?? null };
        });
        render();
      }, { primary: true }),
      muted('保存模型后，在上方分别绑定项目规划模型和日常模型。空白价格不会当免费，生成前会被拦截。'),
      keyEditor(route));
  }
  function workbuddyEditor() {
    const enabled = node('input', {type:'checkbox',checked:draft.workbuddy.enabled});
    const auto = node('input', {type:'checkbox',checked:draft.workbuddy.autoCheckin});
    const data = input(draft.workbuddy.dshDataDir, {placeholder:'可选：已有 DSH 的 DLC 资料目录'});
    const result = node('div', {class:'stack',role:'status'});
    async function inspect(region, operation) {
      const value = await rpc('workbuddy', {region,operation});
      result.replaceChildren(...[
        muted(value.loggedIn === false ? value.error : `${region === 'cn' ? '国内版' : '国际版'}：剩余 ${value.remaining == null ? '未知' : money(value.remaining, 'credits')}`),
        value.checkin ? muted(value.checkin.todayCheckedIn ? '上游确认今日已签到' : value.checkin.active ? '今日尚未签到' : '当前没有可领取的签到活动') : null,
        value.checkin?.claimedCredit == null ? null : muted('本次实际领取 ' + money(value.checkin.claimedCredit, 'credits')),
        value.checkinError ? muted(value.checkinError) : null
      ].filter(Boolean));
    }
    return section('WorkBuddy 模型与积分',
      field('启用 WorkBuddy（需要现有 Node.js 20+ 与 WorkBuddy 登录）', enabled),
      field('可选：复用指定 DSH 资料目录内的现有 WorkBuddy 登录', data),
      field('打开管理器时检查并尝试领取国内签到积分（每天一次）', auto),
      muted('只使用当前账号，不切换账号池。国内签到以上游状态为准；国际版没有此接口，不会自动聊天获取活跃奖励。登录值仅用于后台认证，不回传界面。'),
      button('保存 WorkBuddy 设置', async () => {
        await saveConfig(latest => {
          latest.workbuddy = {enabled:enabled.checked,autoCheckin:auto.checked,dshDataDir:data.value.trim()};
          if (!enabled.checked) for (const role of ['project','daily']) if (latest.roleBindings[role]?.provider === 'workbuddy') {
            latest.roleBindings[role] = null;roleDraft[role] = null;roleProviders[role] = '';
          }
        });
        render();
      }, {primary:true}),
      actions(button('查询国内模型与积分', async () => { await inspect('cn','inspect'); await loadModels(); }),
        button('查询国际模型与积分', async () => { await inspect('global','inspect'); await loadModels(); }),
        button('领取今日国内签到', () => inspect('cn','checkin'))), result);
  }
  const policyCard = node('section', { class: 'card stack' });
  const policyDraft = {};
  // 兼容历史数据：项目列表与策略键可能一个带 \\?\ 前缀、一个不带；优先沿用已有键，避免写出重复策略。
  function policyRootKey(root, policies) {
    if (Object.hasOwn(policies, root)) return root;
    if (root.startsWith('\\\\?\\')) {
      const bare = root.slice(4);
      if (Object.hasOwn(policies, bare)) return bare;
    } else {
      const prefixed = '\\\\?\\' + root;
      if (Object.hasOwn(policies, prefixed)) return prefixed;
    }
    return root;
  }
  function renderPolicies(saved = false) {
    const content = [node('h2', {}, '项目访问策略')];
    if (projectOverviewError) {
      content.push(muted('项目列表读取失败：' + projectOverviewError + '。项目访问策略暂不可编辑，其他连接设置不受影响。'));
      policyCard.replaceChildren(...content);
      return;
    }
    const list = (projectOverview?.projects ?? []).filter(project => typeof project?.root === 'string' && project.root);
    if (!list.length) {
      content.push(muted('暂无可设置访问策略的项目。建立对话或生成项目总述后，可在这里设置。'));
      policyCard.replaceChildren(...content);
      return;
    }
    const fields = node('div', { class: 'stack' });
    const rows = [];
    for (const project of list) {
      const root = project.root;
      const key = policyRootKey(root, draft.projectPolicies ?? {});
      const current = Object.hasOwn(policyDraft, key) ? policyDraft[key] : (draft.projectPolicies?.[key] ?? 'normal');
      const control = select([['normal', '正常（允许已配置通道）'], ['officialOnly', '仅官方通道'], ['localOnly', '仅本地处理']], current);
      control.addEventListener('change', () => { policyDraft[key] = control.value; });
      const label = node('div', { class: 'stack' }, node('strong', {}, project.name || displayPath(root)), code(displayPath(root)));
      fields.append(row(field('项目', label), field('访问策略', control)));
      rows.push({ key, control });
    }
    content.push(
      muted('按项目限制可使用的 AI 通道；仅官方通道只允许 DeepSeek 官方，仅本地处理在接入本地模型前会拒绝请求。'),
      fields,
      actions(button('保存项目访问策略', async () => {
        await saveConfig(latest => {
          // 以最新的 projectPolicies 为底，只覆盖当前展示的项目，保留已失效/未展示的旧键。
          const policies = { ...(latest.projectPolicies ?? {}) };
          for (const entry of rows) policies[entry.key] = entry.control.value;
          latest.projectPolicies = policies;
        });
        for (const key of Object.keys(policyDraft)) delete policyDraft[key];
        message('项目访问策略已保存。');
        renderPolicies(true);
      }, { primary: true }))
    );
    if (saved) content.push(muted('项目访问策略已保存。'));
    policyCard.replaceChildren(...content);
  }
  function render() {
    roleSection = node('section', { class: 'card stack' });
    renderRoles();
    const qoder = input(draft.qoderPath);
    const qoderModel = input(draft.qoderModel);
    const qoderRegion = select([['cn', '中国区'], ['international', '国际区']], draft.qoderRegion);
    const outputTokens = input(draft.maxOutputTokens ?? 30000, { type: 'number', min: 1, max: 65536, step: 1 });
    const dailyBudget = input(draft.dailyLimit, { type: 'number', min: 0, step: 'any', placeholder: '留空：不限制金额' });
    const monthlyBudget = input(draft.monthlyLimit, { type: 'number', min: 0, step: 'any', placeholder: '留空：不限制金额' });
    const imported = node('div', { class: 'fields' });
    const transfer = node('textarea', { rows: 6, spellcheck: 'false', placeholder: '粘贴 OpenCode 配置文本' });
    body.replaceChildren(
      roleSection,
      section('生成与费用',
        row(field('回答长度上限（tokens）', outputTokens), field('每日金额预算（可选）', dailyBudget), field('每月金额预算（可选）', monthlyBudget)),
        muted('金额预算留空即不限制金额。回答长度控制文本与思考的长度，不是金额限制；报价仅供参考，未用满的 tokens 不会按上限收取。'),
        actions(button('保存生成设置', async () => {
          const maxOutputTokens = Number(outputTokens.value);
          if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > 65536) throw new Error('回答长度须为 1 到 65536 的整数。');
          const dailyLimit = budgetLimit(dailyBudget);
          const monthlyLimit = budgetLimit(monthlyBudget);
          await saveConfig(latest => { latest.maxOutputTokens = maxOutputTokens; latest.dailyLimit = dailyLimit; latest.monthlyLimit = monthlyLimit; });
          render();
        }), button('不限制金额', async () => {
          await saveConfig(latest => { latest.dailyLimit = null; latest.monthlyLimit = null; });
          render();
        }))),
      section('API 连接',
        draft.connections.length === 0 && muted('暂无自定义连接。'),
        draft.connections.map(record => node('article', {},
          node('div', { class: 'heading' }, node('div', {}, node('h3', {}, record.name), muted((protocolNames[record.protocol] ?? record.protocol) + ' · ' + record.model)),
            button('编辑', () => { editing = editing === record.id ? '' : record.id; render(); })),
          editing === record.id ? connectionEditor(record) : code(record.baseUrl))),
        editing === '+' && connectionEditor({ protocol: 'chatCompletions' }),
        actions(button('添加 API 连接', () => { editing = '+'; render(); }))),
      section('Qoder CLI',
        row(field('CLI 入口或命令名', qoder), button('选择文件', async () => {
          const [path] = await pick('qoder');
          if (path) qoder.value = path;
        })),
        row(field('CLI 模型', qoderModel), field('地区', qoderRegion), button('保存 Qoder 设置', async () => {
          await saveConfig(latest => {
            updateQoderDefaults(latest, { qoderPath: qoder.value.trim(), qoderModel: qoderModel.value.trim(), qoderRegion: qoderRegion.value });
          });
          render();
        })), quota),
      workbuddyEditor(),
      policyCard,
      section('已有 DeepSeek 连接',
        ['official', 'relay'].map(deepseekEditor)),
      section('导入 OpenCode',
        field('配置文本', transfer),
        button('预览连接', async () => {
          if (!transfer.value.trim()) throw new Error('请先粘贴 OpenCode 配置。');
          const text = transfer.value;
          transfer.value = '';
          const preview = await rpc('opencode.import', { text });
          const entries = preview.connections ?? [];
          const known = new Set(draft.connections.map(record => record.id));
          const added = entries.filter(record => !known.has(record.id));
          imported.replaceChildren(
            muted(entries.length ? entries.length + ' 条可读连接，' + added.length + ' 条可添加。' : '未找到可导入的连接。'),
            entries.length > 0 && node('ul', {}, entries.map(record => node('li', {}, record.name, ' · ', record.model, known.has(record.id) && ' · 已存在'))),
            ...(preview.warnings ?? []).map(warning => muted(warning)),
            added.length > 0 && button('保存新增连接', async () => {
              await saveConfig(latest => {
                const known = new Set(latest.connections.map(record => record.id));
                latest.connections.push(...added.filter(record => !known.has(record.id)));
              });
              render();
            }, { primary: true })
          );
        }),
        imported)
    );
    renderPolicies();
  }
  render();
  page.replaceChildren(heading('AI 连接', '管理模型接口、凭据和项目分工。测试仅查询模型列表。', button('刷新', () => navigate('connections'))), body);
  loadModels().catch(error => { if (turn === generation) message('模型目录读取失败：' + String(error), true); });
  loadQuota().catch(error => { if (turn === generation) quota.replaceChildren(muted('额度读取失败：' + String(error))); });
}

async function setup(turn) {
  const env = await invoke('environment');
  if (turn !== generation) return;
  const vscode = input(env.vscodePath ?? '', { readonly: true });
  const vsix = input(env.vsixPath ?? '', { readonly: true });
  const backend = input(env.backendPath ?? '', { readonly: true });
  const data = input(env.dataDir ?? '', { readonly: true });
  const profiles = select([['', '选择 VS Code 配置文件'], ...env.vscodeProfiles.map(profile => [profile, profile])]);
  const version = node('span', { class: 'status' }, env.vscodeVersion || env.vscodeError || '尚未找到 VS Code');
  const qoder = node('div', { class: 'stack' }, env.qoderDetected ? code(env.qoderDetected) : muted('Windows PATH 中未找到 Qoder CLI。'));

  const choose = (label, kind, field) => button(label, async () => {
    const [selected] = await pick(kind);
    if (selected) field.value = selected;
  });
  const codeButton = button('选择 Code.exe', async () => {
    const [selected] = await pick('executable');
    if (!selected) return;
    const checked = await invoke('environment', { vscodePath: selected });
    vscode.value = checked.vscodePath;
    version.textContent = checked.vscodeVersion;
  });
  page.replaceChildren(heading('安装与环境', '检查本机工具，配置共用目录，并把扩展装到指定的 VS Code 配置文件。'),
    node('div', { class: 'stack' },
      env.bootstrapError && node('p', { class: 'warning' }, env.bootstrapError),
      section('共享路径',
        row(field('应用数据目录', data), choose('选择目录', 'directory', data)),
        row(field('Rust 后台文件', backend), choose('选择后台', 'executable', backend)),
        field('管理器文件', code(env.managerPath)),
        actions(button('保存共享路径', async () => {
          if (!data.value || !backend.value) throw new Error('请选择应用数据目录和 Rust 后台。');
          const result = await invoke('store_paths', { dataDir: data.value, backendPath: backend.value });
          if (result.saved) message('已保存共享路径。请重新打开管理器和 VS Code 以应用设置。');
        }, { primary: true }))),
      section('安装 VS Code 扩展',
        row(field('Visual Studio Code', vscode), codeButton),
        field('已检测版本', version),
        row(field('扩展安装包', vsix), choose('选择 VSIX', 'vsix', vsix)),
        row(field('安装到配置文件', profiles), button('确认安装', async () => {
          if (!vscode.value || !vsix.value || !profiles.value) throw new Error('请选择 VS Code、VSIX 和目标配置文件。');
          const installed = await invoke('install_extension', { vscodePath: vscode.value, vsixPath: vsix.value, profile: profiles.value });
          if (installed.installed) message('扩展已安装到 ' + profiles.value + '。' + (installed.detail ? '\n' + installed.detail : ''));
        }, { primary: true }))),
      section('Qoder 与语言工具',
        qoder,
        actions(button('检查已保存的 Qoder 路径', async () => {
          const { config } = await rpc('settings.get');
          qoder.replaceChildren(
            env.qoderDetected ? field('PATH 中找到的 CLI', code(env.qoderDetected)) : muted('Windows PATH 中未找到 Qoder CLI。'),
            config.qoderPath ? field('已配置的 Qoder 路径', code(config.qoderPath)) : muted('暂未设置单独的 Qoder 路径。'));
        }), button('打开 AI 连接', () => navigate('connections'))),
        muted('项目使用的 Python、编译器和语言插件可在 VS Code 中按需安装。'))
    ));
}

const views = { memory, conversations, connections, setup };
async function navigate(name) {
  const current = ++generation;
  summaryUi = null;
  document.getElementById('cover').hidden = name !== 'memory';
  for (const control of nav) {
    if (control.dataset.page === name) control.setAttribute('aria-current', 'page');
    else control.removeAttribute('aria-current');
  }
  message('');
  page.replaceChildren(muted('正在读取…'));
  page.setAttribute('aria-busy', 'true');
  syncSummaryView();
  try {
    await views[name](current);
    if (name === 'memory' && current === generation) {
      if (startupCheck) { await rpc('models', {offline:true}); await rpc('usage'); }
      await invoke('report_startup_ready', { error: null });
    }
  }
  catch (error) {
    if (current !== generation) return;
    if (name === 'memory') await invoke('report_startup_ready', { error: String(error) }).catch(() => {});
    const retry = name === 'setup' ? button('重试', () => navigate(name)) : button('重新连接', async () => {
      await invoke('reconnect_backend');
      if (current !== generation) return;
      connection(true);
      await navigate(name);
    });
    page.replaceChildren(heading(nav.find(control => control.dataset.page === name)?.querySelector('span')?.textContent || '管理器'),
      section('无法读取页面', muted(String(error)), actions(retry, name !== 'setup' && button('打开安装与环境', () => navigate('setup')))));
  } finally {
    if (current === generation) page.setAttribute('aria-busy', 'false');
  }
}
for (const control of nav) control.addEventListener('click', () => navigate(control.dataset.page));
for (const control of document.querySelectorAll('[data-cover-page]')) {
  control.addEventListener('click', () => navigate(control.dataset.coverPage));
}
window.addEventListener('keydown', event => {
  const idx = Number(event.key) - 1;
  if (event.ctrlKey && !event.altKey && !event.shiftKey && nav[idx]) {
    event.preventDefault();
    nav[idx].focus();
    navigate(nav[idx].dataset.page);
  }
});
invoke('runtime_flags').then(async flags => {
  startupCheck = flags.startupCheck === true;
  await navigate('memory');
  if (!startupCheck) {
    invoke('startup_services').then(result => {
      if (result.checkin?.claimedCredit != null) message('WorkBuddy 今日签到已领取 ' + money(result.checkin.claimedCredit, 'credits') + '。');
      else if (result.checkinError) message(result.checkinError, true);
      else if (result.loggedIn === false) message('WorkBuddy 自动签到未执行：请先在官方客户端或原插件中登录。');
    }).catch(() => message('WorkBuddy 启动检查未完成，可在 AI 连接中重试。', true));
  }
}).catch(error => message('启动状态读取失败：' + String(error), true));
