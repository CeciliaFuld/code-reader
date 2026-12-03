# Windows 桌面管理器

Rust/Tauri 2 程序，HTML/CSS/JavaScript 编译进程序，由本机 WebView2 绘制，不需要额外的前端服务器。

管理器负责安装与环境、AI 连接和角色、知识/教学文本、项目框架以及原始对话管理。日常代码阅读在 VS Code 侧栏完成，管理器可以关闭；它们使用同一资料目录和后台。

安装、配置、运行和升级步骤见[项目 README](../README.md)与[配置说明](../docs/configuration.md)。源码构建使用 `scripts/desktop-build.ps1 -Task build`。启动诊断见[人工验收](../docs/manual-test.md)。
