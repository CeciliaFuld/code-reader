import { randomBytes } from 'node:crypto';
import { Uri, type Webview } from 'vscode';
import type { Route } from './protocol';

export function panelHtml(webview: Webview, root: Uri): string {
  const nonce = randomBytes(18).toString('base64');
  const js = webview.asWebviewUri(Uri.joinPath(root, 'dist', 'webview.js'));
  const css = webview.asWebviewUri(Uri.joinPath(root, 'media', 'panel.css'));
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src ${webview.cspSource}; base-uri 'none'; form-action 'none';">
  <link rel="stylesheet" href="${css}">
  <title>Code Reader</title>
</head>
<body>

  <header class="sidebar-head">
    <div class="file-head">
      <span id="project" class="muted">未打开项目</span>
      <h1 id="file">代码伴读</h1>
      <span id="conversation-title" class="muted" hidden></span>
    </div>
    <div class="toolbar" aria-label="对话操作">
      <button type="button" class="quiet" data-action="new">新对话</button>
      <button type="button" class="quiet" data-action="archive" hidden>归档</button>
    </div>
    <nav aria-label="侧栏">
      <button type="button" data-tab="read" aria-current="page">对话</button>
      <button type="button" data-tab="history">文件历史</button>
      <button type="button" data-tab="usage">费用</button>
      <button type="button" data-tab="settings">设置</button>
    </nav>
  </header>
  <section id="reference" class="notice" hidden>
    <p id="reference-location"></p>
    <div class="actions">
      <button type="button" class="secondary" data-action="enterReference">进入该文件对话</button>
      <button type="button" class="quiet" data-action="returnToFile">返回原文件</button>
    </div>
  </section>
  <section id="active" class="notice" hidden>
    <span id="active-status" role="status"></span>
    <button type="button" class="quiet" data-action="cancel">取消请求</button>
  </section>
  <section id="backend-connection" class="notice" hidden>
    <p id="backend-issue" class="error" role="alert" hidden></p>
    <div class="actions"><button type="button" class="secondary" data-action="reconnect">重新连接后台</button></div>
  </section>
  <p id="error" class="error message-status" role="alert" hidden></p>
  <p id="status" class="muted message-status" role="status" hidden></p>
  <main>
    <section id="read">
      <div id="scroll" class="log" aria-label="当前文件对话">
        <div id="older-row" hidden><button type="button" class="quiet" data-action="older">加载较早的消息</button></div>
        <p id="empty" class="empty muted">在编辑器中打开一个项目文件开始。</p>
        <div id="turns"></div>
        <details id="index-report" hidden><summary>项目索引</summary><p id="index-text"></p><ul id="index-warnings"></ul></details>
      </div>
      <footer id="composer" class="composer" hidden>
        <form id="question-form">
          <label class="sr-only" for="question">向当前文件提问</label>
          <textarea id="question" rows="2" maxlength="3000" placeholder="向当前文件提问…" required></textarea>
          <div class="composer-actions">
            <button type="button" class="quiet" data-mode="selection" title="只解释你选中的代码行">解释选区</button>
            <button type="button" class="quiet" data-mode="function" title="定位光标所在的完整函数，解释整个函数">解释完整函数</button>
            <button type="submit" id="ask-button">发送</button>
          </div>
        </form>
        <details id="model-options"><summary>模型 <span id="selected-model" class="muted"></span></summary>
          <div class="fields">
            <label>服务<select id="provider"></select></label>
            <label>模型<select id="model"></select></label>
          </div>
          <button type="button" data-action="models" class="secondary">刷新模型目录</button>
          <p id="models-warning" class="muted" hidden></p>
          <label class="check"><input id="confirm-before-send" type="checkbox"> 每次发送前确认</label>
          <p class="muted">关闭时，点击讲解、发送或获取反馈即提交到当前服务，并按服务规则计费。</p>
          <details id="request-info" hidden><summary>最近请求与费用</summary><p id="request-info-text" class="muted request-info"></p></details>
        </details>
        <details id="teaching-options"><summary>教学选项</summary>
          <form id="teaching-form">
            <div class="fields">
              <label>语法讲解<select name="syntax"><option value="auto">按需解释</option><option value="detailed">详细解释</option><option value="off">跳过语法</option></select></label>
              <label>讲解语言<select name="language"><option value="zh">中文</option><option value="en">English</option></select></label>
            </div>
            <label>讲解重点<input name="task" list="tasks" maxlength="250" placeholder="请输入或选择讲解重点" required></label>
            <datalist id="tasks"><option value="代码逻辑"></option><option value="语法重点"></option><option value="项目上下文"></option><option value="边界条件"></option></datalist>
            <label class="check"><input type="checkbox" name="syntaxQuiz"> 出语法与应用题</label>
            <label class="check"><input type="checkbox" name="logicQuiz"> 出代码逻辑题</label>
            <p class="muted">各自独立开关；两项都开启时各出一道小题，同组作答；都关闭时不出题。</p>
            <button type="submit" class="secondary">保存教学选项</button>
          </form>
        </details>
      </footer>
    </section>
    <section id="history" class="page" hidden><div id="history-list"></div>
      <button type="button" class="quiet" data-action="moreHistory" hidden>加载更多对话</button>
    </section>
    <section id="usage" class="page" hidden>
      <div class="heading"><h2>Qoder 额度</h2><button type="button" class="secondary" data-action="refreshUsage">刷新额度</button></div>
      <p id="qoder-usage" class="muted"></p>
      <details><summary>手动录入额度</summary>
        <form id="manual-form" class="settings-form">
          <label>套餐<input name="plan" type="text" maxlength="100"></label>
          <div class="fields">
            <label>套餐已用<input name="planUsed" type="number" min="0" step="any"></label>
            <label>套餐总额<input name="planTotal" type="number" min="0" step="any"></label>
            <label>叠加包已用<input name="addOnUsed" type="number" min="0" step="any"></label>
            <label>叠加包总额<input name="addOnTotal" type="number" min="0" step="any"></label>
          </div>
          <button type="submit">保存读数</button>
        </form>
      </details>
      <h2>本月账本</h2><div id="usage-ledger"></div>
    </section>
    <section id="settings" class="page" hidden>
      <form id="settings-form" class="settings-form">
        <fieldset id="settings-fields" disabled>
          <legend>服务配置</legend>
          <div class="actions"><button type="button" class="secondary" data-action="manager">打开管理器</button><button type="button" class="quiet" data-action="index">重新索引项目</button></div>
          <details open><summary>Qoder CLI</summary>
            <label>程序路径<input name="qoderPath" type="text" placeholder="qodercli 或本机绝对路径"></label>
            <div class="fields">
              <label>区域<select name="qoderRegion"><option value="international">国际</option><option value="cn">中国大陆</option></select></label>
              <label>默认模型<input name="qoderModel" type="text" required></label>
            </div>
          </details>
          ${routeFields('official', 'DeepSeek 官方')}
          ${routeFields('relay', 'DeepSeek 中转')}
          <div class="fields">
            <label>当日费用上限<input name="dailyLimit" type="number" min="0" step="any"></label>
            <label>当月费用上限<input name="monthlyLimit" type="number" min="0" step="any"></label>
            <label>最大输出 tokens<input name="maxOutputTokens" type="number" min="1" step="1" required></label>
          </div>
          <label id="policy-field">当前项目访问策略<select name="policy">
            <option value="normal">允许已配置的通道</option><option value="officialOnly">仅官方通道</option><option value="localOnly">只在本地处理</option>
          </select></label>
          <p class="muted">费用上限应用于本地账本，实际消耗由服务方记录。每次提交前会在 VS Code 中显示报价。</p>
          <button type="submit">保存设置</button>
        </fieldset>
      </form>
    </section>
  </main>
  <script nonce="${nonce}" src="${js}"></script>
</body>
</html>`;
}

function routeFields(route: Route, label: string) {
  return `<details><summary>${label}</summary>
    <label>服务地址<input name="${route}-baseUrl" type="url" placeholder="https://"></label>
    <div class="fields">
      <label>默认模型<input name="${route}-model" type="text"></label>
      <label>币种<input name="${route}-currency" type="text" placeholder="USD 或 CNY" maxlength="10"></label>
    </div>
    <div class="fields">
      <label>每百万输入 tokens 单价<input name="${route}-inputPerMillion" type="number" min="0" step="any"></label>
      <label>每百万输出 tokens 单价<input name="${route}-outputPerMillion" type="number" min="0" step="any"></label>
    </div>
    <div class="actions">
      <button type="button" class="secondary" data-secret="${route}">设置 API Key</button>
      <button type="button" class="secondary" data-clear-secret="${route}" disabled>清除 API Key</button>
      <span id="${route}-key" class="muted"></span>
      <button type="button" class="secondary" data-test="${route}">测试已保存配置</button>
    </div>
  </details>`;
}
