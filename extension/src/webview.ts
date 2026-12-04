
import { renderMarkdown } from './markdown';
import { choiceLabel, defaultTeaching, pricedModel, pricedModels, isChineseWorkBuddyModel } from './protocol';
import type { Choice, Config, PanelState, PanelTurn, ProjectPolicy, QoderManual, RequestUsage, Route, RouteConfig, Tab, TeachingOptions } from './protocol';

declare function acquireVsCodeApi(): { postMessage(message: object): void };
const vscode = acquireVsCodeApi();
const tabs: Tab[] = ['read', 'history', 'usage', 'settings'];
const routes: Route[] = ['official', 'relay'];
const provider = element<HTMLSelectElement>('provider');
const model = element<HTMLSelectElement>('model');
const question = element<HTMLTextAreaElement>('question');
const settingsForm = element<HTMLFormElement>('settings-form');
const teachingForm = element<HTMLFormElement>('teaching-form');
const log = element('scroll');
const turns = element('turns');
const rendered = new Map<string, string>();
const nodes = new Map<string, { node: HTMLElement; values: Map<string, string> }>();
const scrolls = new Map<string, number>();
const answerDrafts = new Map<string, string>();
const tasks: Record<string, string> = { logic: '代码逻辑', syntax: '语法重点', project: '项目上下文', boundaries: '边界条件' };
let state: PanelState | undefined;
let draftEdit = 0;
let streamId: string | undefined;

function element<T extends HTMLElement = HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

function post(type: string, props: object = {}) { vscode.postMessage({ type, key: state?.key, ...props }); }

function changed(id: string, value: unknown, values = rendered): boolean {
  const key = typeof value === 'string' ? value : JSON.stringify(value ?? null);
  if (values.get(id) === key) return false;
  values.set(id, key);
  return true;
}

function display(id: string, visible: boolean) { element(id).hidden = !visible; }

function text(id: string, value: string) {
  if (changed(id, value)) element(id).textContent = value;
}

function status(id: string, value: string) {
  text(id, value);
  display(id, Boolean(value));
}

function items(values: string[]) {
  return values.map(value => {
    const item = document.createElement('li');
    item.textContent = value;
    return item;
  });
}

function button(label: string, onclick: () => void, className: string): HTMLButtonElement {
  const node = document.createElement('button');
  node.type = 'button';
  node.textContent = label;
  node.className = className;
  node.addEventListener('click', onclick);
  return node;
}

function remember<T>(map: Map<string, T>, key: string, value: T, cap: number) {
  map.delete(key);
  map.set(key, value);
  if (map.size > cap) map.delete(map.keys().next().value!);
}

function channelOf(choice: Choice) {
  return choice.provider === 'api' ? `api:${choice.route}` : choice.provider === 'workbuddy' ? `workbuddy:${choice.route}` : choice.provider === 'qoder' ? 'qoder' : choice.route;
}

function channelChoice(channel: string, selected: string): Choice {
  if (channel.startsWith('api:')) return { provider: 'api', route: channel.slice(4), model: selected };
  if (channel.startsWith('workbuddy:')) return {provider:'workbuddy',route:channel.endsWith(':global')?'global':'cn',model:selected};
  return { provider: channel === 'qoder' ? 'qoder' : 'deepseek', route: channel === 'relay' ? 'relay' : 'official', model: selected };
}

function modelOptions(channel: string, selected: string, view: PanelState, pickDefault = false) {
  const qoder = channel === 'qoder';
  const workbuddy = channel.startsWith('workbuddy:');
  const configured = qoder ? view.settings?.config.qoderModel || 'Efficient' :
    pricedModel(view.settings?.config, channelChoice(channel, selected));
  const available = workbuddy ? [...new Set([selected, ...(view.models?.workbuddy?.[channel.slice(10)] ?? []).map(item => item.id)].filter(isChineseWorkBuddyModel))] : qoder ?
    [...new Set([selected, configured, ...(view.models?.qoder || [])].filter(Boolean))] :
    pricedModels(view.settings?.config, channelChoice(channel, selected));
  const fallback = pickDefault || qoder ? configured : '';
  const value = available.includes(selected) ? selected : fallback;
  if (changed('models', [channel, value, available])) {
    model.replaceChildren(...available.map(name => {
      const detail = qoder ? view.models?.qoderDetails?.find(item => item.id === name || item.name === name) : workbuddy ? view.models?.workbuddy?.[channel.slice(10)]?.find(item => item.id === name) : undefined;
      return new Option(detail ? detail.name + (detail.creditMultiplier == null ? '' : ' · x' + detail.creditMultiplier + ' 参考倍率') : name, name);
    }));
    if (!value) model.prepend(new Option(available.length ? '请选择模型' : workbuddy ? '请先读取 WorkBuddy 模型目录' : '请先设置模型和价格', ''));
    model.value = value;
  }
}

function pickChoice() { post('choice', { choice: channelChoice(provider.value, model.value) }); }

function paint(view: PanelState) {
  const previous = state;
  const switched = previous?.key !== view.key || previous?.conversation?.id !== view.conversation?.id;
  const wasRead = previous?.tab === 'read';
  if (previous?.key && wasRead && (switched || view.tab !== 'read')) remember(scrolls, previous.key, log.scrollTop, 8);
  const previousFirst = turns.firstElementChild;
  const previousAnchor = previousFirst?.getBoundingClientRect().top;
  const stick = log.scrollHeight - log.clientHeight - log.scrollTop < 48;
  state = view;
  text('project', view.root.split(/[\\/]/).filter(Boolean).at(-1) || '未打开项目');
  element('project').title = view.root;
  text('file', view.file?.path || '代码伴读');
  element('file').title = view.file?.path || '';
  status('conversation-title', view.conversation ? '当前对话 · ' + view.conversation.title : '');
  status('error', view.error);
  display('backend-connection', Boolean(view.backendIssue || view.reconnecting));
  status('backend-issue', view.backendIssue || '');
  const reconnect = actionButton('reconnect');
  reconnect.disabled = Boolean(view.reconnecting);
  const reconnectText = view.reconnecting ? '正在重新连接…' : '重新连接后台';
  if (reconnect.textContent !== reconnectText) reconnect.textContent = reconnectText;
  status('status', view.status);
  element<HTMLInputElement>('confirm-before-send').checked = view.confirmBeforeSend === true;
  status('request-info-text', view.requestInfo || '');
  display('request-info', Boolean(view.requestInfo));
  text('reference-location', view.reference ? `正在查看引用 ${view.reference.path}:${view.reference.startLine}` : '');
  display('reference', Boolean(view.reference));
  for (const tab of tabs) {
    display(tab, tab === view.tab);
    const nav = document.querySelector(`[data-tab="${tab}"]`);
    if (tab === view.tab) nav?.setAttribute('aria-current', 'page');
    else nav?.removeAttribute('aria-current');
  }
  paintActive(view);
  if (view.tab === 'read') {
    paintComposer(view, !wasRead || previous?.key !== view.key);
    paintTurns(view);
    display('index-report', Boolean(view.index));
    if (view.index) {
      const { files, symbols, skipped, durationMs, truncated, warnings } = view.index;
      const label = truncated ? '项目索引 · 达到预算上限' : '项目索引';
      const summary = element('index-report').querySelector('summary')!;
      if (summary.textContent !== label) summary.textContent = label;
      text('index-text', `${files} 个源码文件，${symbols} 个符号，跳过 ${skipped} 项，用时 ${durationMs} ms。`);
      if (changed('index-warnings', warnings)) element('index-warnings').replaceChildren(...items(warnings));
    }
    if (switched || !wasRead) log.scrollTop = (view.key ? scrolls.get(view.key) : undefined) ?? log.scrollHeight;
    else if (previousFirst && turns.contains(previousFirst) && previousFirst !== turns.firstElementChild && previousAnchor !== undefined) {
      log.scrollTop += previousFirst.getBoundingClientRect().top - previousAnchor;
    } else if (stick) log.scrollTop = log.scrollHeight;
  } else if (view.tab === 'history') paintHistory(view);
  else if (view.tab === 'settings') paintSettings(view);
  else if (view.tab === 'usage') paintUsage(view);
}

function paintActive(view: PanelState) {
  const active = view.active;
  const sameFile = Boolean(active && active.file.root === view.file?.root && active.file.path === view.file.path);
  display('active', Boolean(active));
  text('active-status', active ? `${sameFile ? '' : active.file.path + ' · '}${active.status}` : '');
  actionButton('cancel').disabled = Boolean(active?.ending);
  actionButton('new').disabled = !view.file || view.loading === true || view.changing === true || sameFile;
  actionButton('archive').hidden = !view.conversation || view.tab !== 'read';
  actionButton('archive').disabled = view.changing === true || sameFile;
  const disabled = view.busy || Boolean(active);
  actionButton('index').disabled = disabled;
  element<HTMLButtonElement>('ask-button').disabled = disabled || !view.choice.model || !view.file || Boolean(view.loading || view.changing || view.reference);
  for (const item of Array.from(document.querySelectorAll<HTMLButtonElement>('[data-mode]'))) {
    item.disabled = element<HTMLButtonElement>('ask-button').disabled;
  }
  if (changed('grade-disabled', disabled)) {
    turns.querySelectorAll<HTMLButtonElement>('[data-grade]').forEach(item => { item.disabled = disabled || item.dataset.ready !== 'true'; });
  }
}

function paintComposer(view: PanelState, switched: boolean) {
  display('composer', Boolean(view.file));
  question.disabled = Boolean(view.loading || view.changing);
  if (switched || draftEdit <= view.draftEdit) {
    if (question.value !== view.draft) question.value = view.draft;
    draftEdit = view.draftEdit;
  }
  const channel = channelOf(view.choice);
  const services = [
    ['qoder', 'Qoder CLI'], ['official', 'DeepSeek 官方'], ['relay', 'DeepSeek 中转'],
    ...(view.settings?.config.workbuddy?.enabled ? [['workbuddy:cn','WorkBuddy 国内版'],['workbuddy:global','WorkBuddy 国际版']] : []),
    ...(view.settings?.config.connections || []).map(item => [`api:${item.id}`, item.name]),
  ];
  if (changed('services', services)) provider.replaceChildren(...services.map(([value, name]) => new Option(name, value)));
  provider.value = channel;
  modelOptions(channel, view.choice.model, view);
  text('selected-model', [choiceLabel(view.choice, view.settings?.config.connections), view.choice.model].filter(Boolean).join(' · '));
  actionButton('models').hidden = false;
  const pricingMessage = channel === 'qoder' || view.choice.model ? '' :
    channel.startsWith('workbuddy:') ? '请选择一个中国厂商模型。' :
    channel.startsWith('api:') ? '请在管理器的 AI 连接中设置模型和输入、输出单价。' :
      '请在侧栏设置中填写模型和输入、输出单价。';
  status('models-warning', channel === 'qoder' ? view.models?.warnings.join('\n') || '' : pricingMessage);
  const teaching = { ...defaultTeaching, ...view.conversation?.teaching };
  if (changed('teaching', [view.key, view.conversation?.id, teaching])) {
    field(teachingForm, 'syntax').value = teaching.syntax;
    field(teachingForm, 'language').value = teaching.language;
    field(teachingForm, 'task').value = tasks[teaching.task] || teaching.task;
    (field(teachingForm, 'syntaxQuiz') as HTMLInputElement).checked = teaching.quiz && teaching.syntaxQuiz === true;
    (field(teachingForm, 'logicQuiz') as HTMLInputElement).checked = teaching.quiz && teaching.logicQuiz !== false;
  }
}

function paintTurns(view: PanelState) {
  const snapshot = view.conversation?.turns || [];
  const active = view.live;
  streamId = active?.id;
  const sequence = active && !snapshot.some(turn => turn.id === active.id) ? [...snapshot, active] : snapshot;
  const ids = new Set(sequence.map(turn => turn.id));
  for (const [id, entry] of nodes) {
    if (!ids.has(id)) { entry.node.remove(); nodes.delete(id); }
  }
  let anchor = turns.firstElementChild;
  for (const item of sequence) {
    const node = patchTurn(active?.id === item.id ? active : item, view);
    if (node !== anchor) turns.insertBefore(node, anchor);
    anchor = node.nextElementSibling;
  }
  display('older-row', Boolean(view.conversation?.hasMore));
  paintEmpty(view);
}

function paintEmpty(view: PanelState) {
  status('empty', nodes.size ? '' : view.loading ? '正在加载此文件的对话…' : view.file ?
    '可以解释选区、函数，或就这个文件提问。' : '在编辑器中打开一个项目文件开始。');
}

function paintStream(message: { key?: string; active?: PanelState['active']; live?: PanelTurn }) {
  if (!state || state.tab !== 'read' || message.key !== state.key) return;
  const stick = log.scrollHeight - log.clientHeight - log.scrollTop < 48;
  state = { ...state, active: message.active, live: message.live };
  const live = message.live;
  if (streamId && streamId !== live?.id && !state.conversation?.turns.some(turn => turn.id === streamId)) {
    nodes.get(streamId)?.node.remove();
    nodes.delete(streamId);
  }
  streamId = live?.id;
  if (live) {
    const node = patchTurn(live, state);
    if (!node.parentElement) turns.append(node);
  }
  paintActive(state);
  paintEmpty(state);
  if (stick) log.scrollTop = log.scrollHeight;
}


function createTurn(id: string) {
  const node = document.createElement('article');
  node.className = 'turn';
  node.innerHTML = `
    <p class="asked" data-part="question"></p>
    <div class="turn-meta muted" data-part="model"></div>
    <div class="source-links" data-part="sources" aria-label="代码引用"></div>
    <ul class="warnings" data-part="warnings"></ul>
    <div class="markdown" data-part="answer" aria-label="代码讲解"></div>
    <p class="turn-usage muted" data-part="usage" hidden></p>
    <section class="quiz" data-part="quiz" hidden>
      <h2>检验理解</h2>
      <div class="markdown" data-part="quiz-question"></div>
      <form data-part="grade">
        <label>你的答案<textarea rows="2" maxlength="4000" required></textarea></label>
        <div class="actions">
          <button type="submit" data-grade>获取反馈</button>
          <button type="button" class="quiet" data-part="reveal">查看参考答案</button>
        </div>
      </form>
      <div class="markdown" data-part="feedback"></div>
      <p class="muted" data-part="verdict"></p>
      <p class="turn-usage muted" data-part="grade-usage" hidden></p>
      <div class="markdown" data-part="solution"></div>
    </section>`;
  const entry = { node, values: new Map<string, string>() };
  const field = node.querySelector('textarea')!;
  field.addEventListener('input', () => remember(answerDrafts, id, field.value, 24));
  node.querySelector('form')!.addEventListener('submit', event => {
    event.preventDefault();
    if (field.value.trim()) post('grade', { id, answer: field.value });
  });
  node.querySelector('[data-part="reveal"]')!.addEventListener('click', () => post('reveal', { id }));
  nodes.set(id, entry);
  return entry;
}

function usageLabel(usage: RequestUsage | null | undefined, provider: Choice['provider']): string {
  const count = (value: number | null | undefined) => value?.toLocaleString('zh-CN') ?? '未提供';
  const cost = usage?.cost != null && usage.currency
    ? [usage.cost.toLocaleString('zh-CN', { maximumSignificantDigits: 8 }), usage.currency].join(' ')
    : '未提供';
  const tokens = (value: number | null | undefined) => value == null ? '未提供' : count(value) + ' tokens';
  const actual = provider === 'qoder' || provider === 'workbuddy' ? '实际 credits ' + count(usage?.credits) : '实际费用 ' + cost;
  return [
    actual,
    '输入 ' + tokens(usage?.inputTokens),
    '输出 ' + tokens(usage?.outputTokens),
    '缓存命中 ' + tokens(usage?.cacheHitTokens),
    '缓存未命中 ' + tokens(usage?.cacheMissTokens),
    ...Object.entries(usage?.modelUsage ?? {}).map(([model, part]) => `上游模型 ${model}：${count(part.credits)} credits`),
  ].join(' · ');
}

function patchTurn(turn: PanelTurn, view: PanelState) {
  const { node, values } = nodes.get(turn.id) || createTurn(turn.id);
  const part = (name: string) => node.querySelector<HTMLElement>(`[data-part="${name}"]`)!;
  const update = (name: string, value: string, markdown = false) => {
    if (!changed(name, value, values)) return;
    const target = part(name);
    if (markdown) target.innerHTML = renderMarkdown(value);
    else target.textContent = value;
    target.hidden = !value;
  };
  update('question', turn.question || '');
  const badge = turn.status === 'completed' ? '' : turn.status === 'streaming' || turn.status === 'running' ? '进行中' :
    turn.status === 'cancelled' ? '已取消' : '未完成';
  update('model', [choiceLabel(turn.choice, view.settings?.config.connections), turn.choice.model,
    turn.dirty ? '含本地修改' : '', badge].filter(Boolean).join(' · '));
  const sources = [turn, ...(turn.sources || [])].filter((source, index, all) =>
    all.findIndex(item => item.path === source.path && item.startLine === source.startLine && item.endLine === source.endLine) === index);
  if (changed('sources', sources.map(({ path, startLine, endLine }) => [path, startLine, endLine]), values)) {
    part('sources').replaceChildren(...sources.map(({ path, startLine, endLine }) => {
      const lines = startLine === endLine ? String(startLine) : `${startLine}–${endLine}`;
      return button(`${path}:${lines}`, () => post('jump', { id: turn.id, path, startLine, endLine }), 'chip');
    }));
  }
  if (changed('warnings', turn.warnings || [], values)) {
    part('warnings').replaceChildren(...items(turn.warnings || []));
    part('warnings').hidden = !turn.warnings?.length;
  }
  update('answer', turn.body, true);
  const finished = ['completed', 'failed', 'cancelled'].includes(turn.status);
  update('usage', turn.usage || finished ? usageLabel(turn.usage, turn.choice.provider) : '');
  part('quiz').hidden = !turn.quiz;
  if (turn.quiz) {
    update('quiz-question', turn.quiz.question, true);
    const answer = node.querySelector('textarea')!;
    if (!values.has('studentAnswer') || changed('submittedAnswer', turn.studentAnswer, values)) {
      values.set('studentAnswer', '1');
      answer.value = answerDrafts.get(turn.id) ?? turn.studentAnswer ?? '';
    }
    const grade = node.querySelector<HTMLButtonElement>('[data-grade]')!;
    grade.disabled = view.busy || Boolean(view.active) || turn.status !== 'completed';
    grade.dataset.ready = String(turn.status === 'completed');
    const reveal = part('reveal');
    reveal.hidden = !(turn.answered || turn.feedback) || Boolean(turn.solution) || turn.status !== 'completed' || turn.gradeStatus === 'running';
    const revealLabel = turn.revealed ? '显示已揭晓的答案' : '查看参考答案';
    if (reveal.textContent !== revealLabel) reveal.textContent = revealLabel;
    update('feedback', turn.feedback || '', true);
    const gradeStatuses = { running: '正在评分。', cancelled: '评分已取消。', failed: '评分未完成，可再次提交。' };
    const gradeStatus = turn.gradeStatus && turn.gradeStatus !== 'completed' ? gradeStatuses[turn.gradeStatus] : '';
    update('verdict', gradeStatus || (turn.correct === true ? '答对了。' : turn.correct === false ? '请结合反馈再检查答案。' :
      turn.gradeStatus === 'completed' ? '已收到反馈，未能判定答案是否正确。' : turn.answered ? '已提交答案。' : ''));
    const graded = turn.gradeStatus ? turn.gradeStatus !== 'running' : Boolean(turn.feedback);
    update('grade-usage', turn.gradeUsage || graded ? '评分 · ' + usageLabel(turn.gradeUsage, turn.choice.provider) : '');
    if (turn.solution) {
      const { answer: solution, rubric } = turn.solution;
      const notes = Array.isArray(rubric) ? rubric.map(item => `- ${item}`).join('\n') : rubric;
      update('solution', `### 参考答案\n\n${solution}\n\n### 评分要点\n\n${notes}`, true);
    } else update('solution', '');
  }
  return node;
}

function paintHistory(view: PanelState) {
  const target = element('history-list');
  const history = view.history;
  actionButton('moreHistory').hidden = !history?.hasMore;
  if (!changed('history-list', [history, view.key, view.active?.file, view.changing])) return;
  if (!history?.items.length) {
    target.textContent = !view.file ? '请打开一个项目文件。' : history ? '此文件暂无对话历史。' : '正在加载此文件的历史…';
    return;
  }
  target.replaceChildren(...history.items.map(item => {
    const row = document.createElement('div');
    row.className = 'history-item';
    const label = document.createElement('strong');
    label.textContent = item.title;
    const info = document.createElement('span');
    info.className = 'muted';
    info.textContent = `${item.turnCount} 轮 · ${localTime(item.updated)}`;
    const action = item.archived ? button('恢复为当前对话', () => post('restore', { id: item.id }), 'secondary') :
      button('查看当前对话', () => post('tab', { tab: 'read' }), 'quiet');
    action.disabled = item.archived && (view.changing === true ||
      (view.active?.file.root === item.root && view.active.file.path === item.path));
    row.append(label, info, action);
    return row;
  }));
}

function paintSettings(view: PanelState) {
  const settings = view.settings;
  element<HTMLFieldSetElement>('settings-fields').disabled = !settings || view.busy;
  display('policy-field', Boolean(view.root));
  if (!settings || !changed('settings-values', [settings, view.root, view.projectPolicy])) return;
  const { config, keyStatus } = settings;
  for (const name of ['qoderPath', 'qoderRegion', 'qoderModel', 'dailyLimit', 'monthlyLimit', 'maxOutputTokens'] as const) {
    field(settingsForm, name).value = String(config[name] ?? '');
  }
  field(settingsForm, 'policy').value = view.projectPolicy || 'normal';
  for (const route of routes) {
    for (const name of ['baseUrl', 'model', 'currency', 'inputPerMillion', 'outputPerMillion'] as const) {
      field(settingsForm, `${route}-${name}`).value = String(config.routes[route][name] ?? '');
    }
    text(`${route}-key`, keyStatus[route] ? '已配置' : '未配置');
    const clear = document.querySelector<HTMLButtonElement>(`[data-clear-secret="${route}"]`);
    if (clear) clear.disabled = !keyStatus[route];
  }
}

function paintUsage(view: PanelState) {
  actionButton('refreshUsage').disabled = view.busy;
  if (!changed('usage-values', view.usage)) return;
  const usage = view.usage;
  if (!usage) {
    text('qoder-usage', '正在读取已保存额度…');
    return;
  }
  const qoder = usage.qoder;
  const remaining = (value: number | null | undefined, total: number | null, used: number | null) => value ?? (total != null && used != null ? Math.max(0, total - used) : '未知');
  const info = qoder ? [qoder.plan, `套餐剩余 ${remaining(qoder.planRemaining, qoder.planTotal, qoder.planUsed)}`,
    `叠加包剩余 ${remaining(qoder.addOnRemaining, qoder.addOnTotal, qoder.addOnUsed)}`,
    qoder.orgRemaining == null ? '' : `企业包剩余 ${qoder.orgRemaining}`,
    `${qoder.source === 'manual' ? '手动记录' : 'CLI 读数'} ${localTime(qoder.timestamp)}`].filter(Boolean).join(' · ') : '暂无额度读数。';
  text('qoder-usage', [info, usage.qoderError].filter(Boolean).join(' '));
  const ledger = usage.ledger;
  if (!ledger) return;
  const caption = document.createElement('p');
  caption.className = 'muted';
  caption.textContent = `${ledger.month} · ${ledger.timezone}${ledger.scope ? ` · ${ledger.scope}` : ''}`;
  const table = document.createElement('table');
  const header = table.createTHead().insertRow();
  for (const label of ['通道', '已用', '预留', '费用未知次数']) {
    const cell = document.createElement('th');
    cell.scope = 'col';
    cell.textContent = label;
    header.append(cell);
  }
  const rows = table.createTBody();
  for (const entry of ledger.entries) {
    const label = entry.provider === 'api' ? view.settings?.config.connections?.find(item => item.id === entry.route)?.name || entry.route :
      entry.provider === 'qoder' ? 'Qoder CLI' : entry.provider === 'workbuddy' ? (entry.route === 'cn' ? 'WorkBuddy 国内版' : 'WorkBuddy 国际版') : entry.route === 'relay' ? 'DeepSeek 中转' : 'DeepSeek 官方';
    const row = rows.insertRow();
    for (const value of [label, `${entry.spent} ${entry.unit}`, `${entry.reserved} ${entry.unit}`, String(entry.unknownRequests)]) {
      row.insertCell().textContent = value;
    }
  }
  const target = element('usage-ledger');
  if (ledger.entries.length) {
    const detail = document.createElement('table');
    const title = document.createElement('p');title.className='muted';title.textContent='按本次选择的模型统计实际结算；Auto 的上游分项见对应轮次，缺失费用不按 0 计。';
    const headings = detail.createTHead().insertRow();
    for (const name of ['通道与模型','已知结算','费用未知次数']) { const cell=document.createElement('th');cell.textContent=name;headings.append(cell); }
    const body=detail.createTBody();
    for (const entry of ledger.byModel ?? []) {
      const channel=entry.provider==='qoder'?'Qoder CLI':entry.provider==='workbuddy'?(entry.route==='cn'?'WorkBuddy 国内版':'WorkBuddy 国际版'):entry.provider==='api'?(view.settings?.config.connections?.find(item=>item.id===entry.route)?.name??entry.route):(entry.route==='relay'?'DeepSeek 中转':'DeepSeek 官方');
      const row=body.insertRow();for(const value of [channel+' · '+entry.model,entry.spent+' '+entry.unit,String(entry.unknownRequests)]) row.insertCell().textContent=value;
    }
    target.replaceChildren(caption, table, ...((ledger.byModel?.length??0)>0?[title,detail]:[]));
  } else {
    caption.textContent += ' · 暂无记录';
    target.replaceChildren(caption);
  }
}

function localTime(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('zh-CN');
}

function field(form: HTMLFormElement, name: string) {
  return form.elements.namedItem(name) as HTMLInputElement | HTMLSelectElement;
}

function number(value: FormDataEntryValue | null) { return value === '' || value === null ? null : Number(value); }

function actionButton(name: string) {
  return document.querySelector<HTMLButtonElement>(`[data-action="${name}"]`)!;
}



provider.addEventListener('change', () => {
  if (state) modelOptions(provider.value, '', state, true);
  pickChoice();
});
model.addEventListener('change', pickChoice);
element<HTMLInputElement>('confirm-before-send').addEventListener('change', event => {
  post('confirmationPreference', { enabled: (event.currentTarget as HTMLInputElement).checked });
});
question.addEventListener('input', () => {
  draftEdit++;
  post('draft', { draft: question.value, edit: draftEdit });
});
question.addEventListener('keydown', event => {
  if (event.isComposing || event.key !== 'Enter' || (!event.ctrlKey && !event.metaKey)) return;
  event.preventDefault();
  if (!element<HTMLButtonElement>('ask-button').disabled) element<HTMLFormElement>('question-form').requestSubmit();
});
element<HTMLFormElement>('question-form').addEventListener('submit', event => {
  event.preventDefault();
  const prompt = question.value.trim();
  if (prompt) post('explain', { mode: 'ask', question: prompt, edit: draftEdit });
});
teachingForm.addEventListener('submit', event => {
  event.preventDefault();
  const task = field(teachingForm, 'task').value.trim();
  const teaching: TeachingOptions = {
    syntax: field(teachingForm, 'syntax').value as TeachingOptions['syntax'],
    language: field(teachingForm, 'language').value as TeachingOptions['language'],
    task: Object.keys(tasks).find(key => tasks[key] === task) || task,
    syntaxQuiz: (field(teachingForm, 'syntaxQuiz') as HTMLInputElement).checked,
    logicQuiz: (field(teachingForm, 'logicQuiz') as HTMLInputElement).checked,
    quiz: (field(teachingForm, 'syntaxQuiz') as HTMLInputElement).checked || (field(teachingForm, 'logicQuiz') as HTMLInputElement).checked,
  };
  post('teaching', { teaching });
});
element<HTMLFormElement>('manual-form').addEventListener('submit', event => {
  event.preventDefault();
  const form = new FormData(event.currentTarget as HTMLFormElement);
  const manual: QoderManual = {
    plan: String(form.get('plan') || '').trim(),
    planUsed: number(form.get('planUsed')), planTotal: number(form.get('planTotal')),
    addOnUsed: number(form.get('addOnUsed')), addOnTotal: number(form.get('addOnTotal')),
  };
  post('usage', { manual });
});

settingsForm.addEventListener('submit', event => {
  event.preventDefault();
  if (!state?.settings) return;
  const form = new FormData(settingsForm);
  const raw = (name: string) => String(form.get(name) || '').trim();
  const route = (name: Route): RouteConfig => ({
    baseUrl: raw(`${name}-baseUrl`), model: raw(`${name}-model`), currency: raw(`${name}-currency`),
    inputPerMillion: number(form.get(`${name}-inputPerMillion`)), outputPerMillion: number(form.get(`${name}-outputPerMillion`)),
  });
  const config: Config = {
    qoderPath: raw('qoderPath'), qoderRegion: raw('qoderRegion'), qoderModel: raw('qoderModel'),
    routes: { official: route('official'), relay: route('relay') },
    dailyLimit: number(form.get('dailyLimit')), monthlyLimit: number(form.get('monthlyLimit')),
    maxOutputTokens: Number(form.get('maxOutputTokens')),
    projectPolicies: state.root ? { [state.root]: raw('policy') as ProjectPolicy } : {},
  };
  post('settings', { config, root: state.root });
});

document.addEventListener('click', event => {
  if (!(event.target instanceof Element)) return;
  const link = event.target.closest('a');
  if (link) {
    event.preventDefault();
    const url = link.getAttribute('href');
    if (url && /^https:\/\//i.test(url)) post('link', { url });
    return;
  }
  const button = event.target.closest('button');
  if (!button) return;
  const { tab, action, mode, secret, test, clearSecret } = button.dataset;
  if (tab) post('tab', { tab });
  if (mode) post('explain', { mode });
  if (action === 'refreshUsage') post('usage', { refresh: true });
  else if (action === 'cancel') post(action, { id: state?.active?.id });
  else if (action) post(action);
  if (secret) post('secret', { route: secret });
  if (clearSecret) post('clearSecret', { route: clearSecret });
  if (test) post('testConnection', { route: test });
});


window.addEventListener('message', event => {
  if (event.data?.type === 'state') paint(event.data.state as PanelState);
  else if (event.data?.type === 'stream') paintStream(event.data);
});
post('ready');
