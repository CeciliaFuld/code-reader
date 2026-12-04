# 第三方组件与素材

项目代码与本项目绘制的架构图采用 MIT License，见 `LICENSE`。以下组件或素材遵循各自权利人的许可，代码的 MIT 授权不改变它们的许可。

## 依赖许可

`THIRD_PARTY_LICENSES.txt` 收录两个 Cargo 工作区在 Windows x64 目标下的 normal/build 依赖及 VS Code 扩展运行时 npm 依赖的原始许可声明。清单保守包含构建依赖，不代表它们全部链接进 Windows EXE。其他平台应根据对应依赖树重新核对。

主要组件包括 Rust/Tokio/Axum、Tauri 与 WebView2 绑定、Tree-sitter 及语言语法、SQLite/rusqlite、reqwest/rustls、markdown-it、highlight.js 和 ws。版本以 `Cargo.lock`、`desktop/Cargo.lock`、`extension/package-lock.json` 为准。扩展构建同时保留 esbuild 输出的法律注释文件。

Microsoft Edge WebView2、Visual Studio Code、Node.js、Qoder CLI 和远程模型服务不随本便携包分发；安装、账户和使用条款分别由其提供方决定。

## WorkBuddy 组件

`vendor/workbuddy/workbuddy-core.mjs` 是从 MIT 项目 [dsh-connect-workbuddy](https://github.com/dingminhua/dsh-connect-workbuddy) 5.31.3 独立上游模块生成的固定快照，仅保留 Node 内置依赖。原许可见该目录的 `LICENSE`，也收入本包 `THIRD_PARTY_LICENSES.txt`。不包含其 DSH 宿主、模型代理或账号池自动切换。WorkBuddy 客户端及账户不随包分发。

WorkBuddy 固定快照包含 Code Reader 的 Windows 注册表编码适配补丁：UTF-8 严格解码失败时按 GB18030 解码，以保留中文安装路径；修改不改变原 MIT 许可。

## 图片

`desktop/web/assets/cover.png` 与 `desktop/icons/` 下的封面、像素角色及其图标是为本项目提供的视觉素材，**不纳入代码 MIT 许可**。这些素材不表示本项目持有原角色或品牌的独占权；另行转载、修改或商业使用应核对原始素材授权。`docs/architecture.svg`、PNG 和 Mermaid 是本项目生成的技术图，随项目代码采用 MIT 许可。
