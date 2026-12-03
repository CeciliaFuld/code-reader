const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');

exports.run = async () => {
  const extension = vscode.extensions.getExtension('code-reader-local.code-reader');
  assert.ok(extension, '已发现开发扩展');
  assert.ok(extension.packageJSON.activationEvents.every(event => event.startsWith('onView:') || event.startsWith('onCommand:')),
    '扩展只在打开侧栏或运行命令时激活');
  const root = vscode.workspace.workspaceFolders?.[0];
  assert.ok(root, '烟测隔离项目已打开');
  const dataDir = path.join(__dirname, 'backend-data');
  await vscode.workspace.getConfiguration('codeReader').update('dataDir', dataDir, vscode.ConfigurationTarget.Global);
  const uri = vscode.Uri.joinPath(root.uri, 'sample.py');
  const document = await vscode.workspace.openTextDocument(uri);
  await vscode.window.showTextDocument(document);
  await vscode.commands.executeCommand('codeReader.open');
  assert.equal(extension.isActive, true, '打开侧栏会激活扩展');
  const commands = await vscode.commands.getCommands();
  for (const command of ['explainSelection', 'explainFunction', 'ask', 'open', 'settings', 'indexProject', 'manager', 'reader.focus']) {
    assert.ok(commands.includes(`codeReader.${command}`), `已注册 ${command}`);
  }
  const editorPanels = () => vscode.window.tabGroups.all.flatMap(group => group.tabs).filter(tab =>
    tab.label === 'Code Reader' && tab.input instanceof vscode.TabInputWebview);
  assert.equal(editorPanels().length, 0, '阅读侧栏不占编辑器标签页');
  await vscode.commands.executeCommand('codeReader.settings');
  assert.equal(editorPanels().length, 0, '设置仍在侧栏显示');

  const backendPath = path.join(extension.extensionPath, 'bin', 'code-reader-backend.exe');
  if (await fs.stat(backendPath).then(() => true, () => false)) {
    await vscode.commands.executeCommand('codeReader.indexProject');
    const entries = await fs.readdir(dataDir, { recursive: true });
    assert.ok(entries.some(entry => path.basename(entry) === 'project-map.md'), '通过索引命令生成项目地图');
  }

  await vscode.commands.executeCommand('workbench.action.closeSidebar');
  await vscode.commands.executeCommand('codeReader.reader.focus');
  assert.equal(editorPanels().length, 0, '重新打开侧栏仍不占编辑器标签页');
  const report = `${vscode.version} registered-7 view-activation sidebar-focus settings-reuse no-editor-panel`;
  await fs.writeFile(path.join(__dirname, 'result.txt'), report);
  console.log(report);
};
