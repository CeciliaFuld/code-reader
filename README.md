# Code Reader 代码伴读

把本地项目变成可以持续追问、回看和检验理解的阅读材料。Code Reader 由 **VS Code 独立阅读页、Windows 桌面管理器和共享 Rust 后台**组成：先建立代码索引，再围绕选区或完整函数解释、追问、出题和反馈。

**当前公开预览版本：0.2.13，Windows x64。** 需要自行配置模型服务；安装和建立本地索引不会自动发起 AI 生成。首次项目知识框架由用户手动建立，并可能产生模型费用。

[下载 Windows 便携包](https://github.com/CeciliaFuld/code-reader/releases/download/v0.2.13/code-reader-desktop-win32-x64-0.2.13.zip) · [查看 0.2.13 Release](https://github.com/CeciliaFuld/code-reader/releases/tag/v0.2.13) · [完整配置说明](docs/configuration.md) · [版本记录](CHANGELOG.md)

## 下载与版本

| 你要做什么 | 入口 |
| --- | --- |
| 首次安装并使用 | [Windows x64 便携 ZIP](https://github.com/CeciliaFuld/code-reader/releases/download/v0.2.13/code-reader-desktop-win32-x64-0.2.13.zip)，包含管理器、后台和 VSIX |
| 已有同版本管理器与后台，安装 VS Code 扩展 | [独立 VSIX](https://github.com/CeciliaFuld/code-reader/releases/download/v0.2.13/code-reader-win32-x64-0.2.13.vsix) |
| 核对下载文件 | [SHA256SUMS.txt](https://github.com/CeciliaFuld/code-reader/releases/download/v0.2.13/SHA256SUMS.txt) · [发布清单](https://github.com/CeciliaFuld/code-reader/releases/download/v0.2.13/release-manifest.json) |
| 阅读或自行构建源码 | [main 分支](https://github.com/CeciliaFuld/code-reader/tree/main) · [0.2.13 源码快照](https://github.com/CeciliaFuld/code-reader/tree/v0.2.13) |

源码已提交到 `main`，发布附件位于 Release 页的 **Assets**。`Source code (zip/tar.gz)` 是源码归档；直接使用软件请下载上表的便携 ZIP。当前发布标记为 **Pre-release（预览版）**，请使用带版本号的链接进入下载页。

## 0.2.13 新增与改进

以下包含 0.2.13 的修复与 0.2.10–0.2.12 的既有能力：

| 功能 | 使用方式 |
| --- | --- |
| 会话终态与计费归类 | 断连、取消、失败或重启后不再停在“等待确认/进行中”；未发送、被拒绝或发送前取消的请求不计入预算与未知费用 |
| 金额预算提前拦截 | 开启日/月金额预算时，Qoder、WorkBuddy 与按倍率/费用未知通道在报价阶段即提示被阻止；需取消金额预算或改用有明确单价的通道 |
| 缓存命中单价与估算口径 | 模型价格行可另填“缓存命中/百万 tokens”；未填时按未命中价保守估算，费用统一标为估算（Qoder/WorkBuddy 仍显示实际 credits） |
| 项目访问策略 | 管理器 **AI 连接 → 项目访问策略** 按项目设置正常 / 仅官方通道 / 仅本地处理；阅读页显示当前策略 |
| 项目总述生命周期 | 管理器创建前刷新索引；切页后顶部横幅仍可停止；准备与生成阶段均可取消，单次生成最长约十分钟 |
| 旧轮评分与模型选择 | 加载最近 30 轮以外的旧轮次后评分不再回退；管理器改日常角色后项目自定义模型跟随更新；切换对话期间不丢草稿 |
| 迁移与检索 | 旧资料迁移保留记忆库、对话归档/草稿/教学选项与模型账本；中文短关键词可检索；`data/models/build` 等目录源码可正常讲解 |
| 独立阅读页 | 从 Code Reader 活动栏或编辑器标题栏打开，在独立标签中阅读、追问和查看文件历史 |
| 项目总览记忆库 | 点击醒目的 **项目总览记忆库创建**，用项目梳理模型生成用途、模块职责、入口数据流和阅读路线 |
| 项目与模型切换 | 按项目保存日常模型选择；发送前同步共享配置，保存连接时保留已选角色 |
| 配置集中维护 | 连接、密钥、价格、任务模型、预算和项目访问策略统一在桌面管理器中设置；阅读页提供 **同步配置** |
| DeepSeek 思考强度 | 官方与中转分别选择 **关闭 / 低 / 高 / 最高**，默认关闭；阅读页显示当前强度 |
| 更长回答与可选预算 | 默认输出上限 **30000 tokens**，软件可设置为 1–65536；日/月金额预算默认留空，也可一键 **不限制金额** |

同时改进 DeepSeek 空正文、输出截断和上下文超限的错误提示；长请求最长等待十分钟，Qoder 与 WorkBuddy 生成同样适用。0.2.13 重点修复审阅发现的会话终态、计费归类、预算拦截、迁移保留、旧轮评分与客户端状态同步问题。模型与中转服务仍须支持对应参数和输出长度。完整变更见 [CHANGELOG](CHANGELOG.md)。

![Code Reader 架构图](docs/architecture.png)

## 软件特点

- **围绕正在读的代码工作**：解释选区、定位完整函数、引用真实文件和行号；Python、JavaScript、TypeScript、JSX、TSX、C/C++ 支持语法索引，其余文本文件可作为补充材料。
- **按文件延续对话**：A → B → A 恢复原来的对话、草稿和答题状态；新对话、归档、历史恢复独立管理。
- **项目框架与日常伴读分开选模型**：项目规划可选择能力较强的模型，日常解释和反馈可选择更经济的模型；以服务商实际提供的模型 ID 为准。
- **教学可以自己调**：语法讲解深度，以及“语法与应用题”“代码逻辑题”分别开关。两类题都开时，同组各出一道短题；都关时只解释。逻辑题围绕条件、循环、状态、数据流和边界。
- **连接方式灵活**：Qoder CLI、DeepSeek 官方/中转，以及 OpenAI Chat Completions、OpenAI Responses、Anthropic Messages 协议；可导入 OpenCode 的连接配置。
- **可选 WorkBuddy 接入**：使用现有 Node.js 与当前登录读取国内/国际模型、倍率和积分；国内签到可设为打开管理器时检查并尝试领取，不切换账号池。首次需按[WorkBuddy 配置](docs/configuration.md#workbuddy可选)启用。
- **本地保存学习记录**：SQLite、FTS5、项目索引和 Markdown 框架文件保存在资料目录；API 密钥单独保存在 Windows 凭据管理器。
- **按需运行**：两个界面共用后台；全部客户端退出约 30 秒后，后台自动退出。读取学习项目，不自动修改或执行其中的业务代码。

## 安装并开始使用

### 1. 准备环境

- Windows 10/11 x64、已安装的 Microsoft Edge WebView2 Runtime。
- VS Code 1.96 或更新版本，使用本地、可信的项目工作区。
- 一个可用的模型服务账户。只使用 HTTPS API 时，不需要安装 Node.js 或 Rust；选择 npm 版 Qoder CLI 时需要现有的 Node.js 20+。

[WebView2 官方下载](https://developer.microsoft.com/en-us/microsoft-edge/webview2/) · [VS Code 手动安装 VSIX](https://code.visualstudio.com/docs/configure/extensions/extension-marketplace#_install-from-a-vsix)

### 2. 解压并安装扩展

1. 下载 Release 中的 `code-reader-desktop-win32-x64-0.2.13.zip`，解压到自己可读写的固定目录。
2. 保留 `code-reader-manager.exe`、`code-reader-backend.exe` 和 `code-reader.vsix` 在同一目录，运行管理器。
3. 进入 **安装与环境**，核对 VS Code 路径、此包的 VSIX 和日常使用的 VS Code 配置文件，点击 **确认安装**。也可在 VS Code 扩展菜单中选择 **从 VSIX 安装…**。
4. 默认资料目录是 `%LOCALAPPDATA%/CodeReader/data`。管理器与阅读页必须使用同一资料目录；自定义位置和故障处理见[配置说明](docs/configuration.md#资料目录与两端连接)。

这是未签名的便携预览版，Windows 可能显示“未知发布者”或信誉提示。先核对仓库、Release 和 `SHA256SUMS.txt`；是否运行由你决定。软件不修改 Windows 安全策略，也不保证消除所有提示。

需要桌面快捷方式时，在解压目录运行 `scripts/create-shortcut.ps1`，或为管理器手动创建快捷方式。脚本使用包内像素图标，只创建当前用户的快捷方式。

### 3. 配置模型

打开管理器 **AI 连接**，选择下列一种方式。首次建议先配置日常模型，测试模型列表，再用短选区验证一次讲解。

| 方式 | 要配置什么 | 注意事项 |
| --- | --- | --- |
| Qoder CLI | 已安装且登录的官方 CLI 入口、地区、模型；读取目录后保存角色 | 使用现有 Qoder 账户；实际 credits 由 Qoder 计费，事前费用可能未知 |
| DeepSeek 官方 | 官方地址、准确模型 ID、币种及每百万 tokens 单价、官方密钥 | 模型和价格以[官方文档](https://api-docs.deepseek.com/)为准 |
| DeepSeek 中转 | 中转商提供的 HTTPS Base URL、模型 ID、该站密钥；填写单价或选择费用未知 | 代码与认证会发送给该中转服务；按倍率收费且无法换算时可启用 **按倍率收费 / 费用未知** |
| 自定义 API | 协议、HTTPS Base URL、模型和密钥；填写价格或选择费用未知 | 服务必须兼容所选协议；并非所有站点都支持模型列表接口 |

在 **任务与模型分工** 中分别选择 **AI 通道** 和 **模型**。即使尚未配置模型，DeepSeek 官方/中转通道也会显示配置提示。可在对应连接点击 **读取模型目录并添加待定价项**；补齐价格后，点击 **保存地址、模型与价格**。**保存密钥** 是另一个操作，不必反复填写已存密钥。最后选择项目/日常角色并点击 **保存角色**；读取目录不会代替角色保存。

进入连接页会自动读取 Qoder 目录；**刷新可用模型目录** 会跳过旧缓存，读取服务实际提供的新型号及倍率。连接页和侧栏费用页都能刷新 Qoder 套餐、叠加包的剩余积分。模型倍率只是参考，实际 credits 在生成完成后按上游回报记录，缺失时保留为未知。

密钥在密码框输入并保存，不要写进项目、截图或 issue。测试模型列表会用密钥向所配置的 HTTPS 服务发送认证请求，不上传项目代码、不生成回答；点击讲解或项目规划后，相关代码上下文才会发送给所选服务。详见[逐步配置](docs/configuration.md)。

**项目访问策略**在管理器 **AI 连接** 页的 **项目访问策略** 区域按项目设置并保存：**正常**（`normal`，允许已配置的通道）、**仅官方通道**（`officialOnly`，只允许 DeepSeek 官方）、**仅本地处理**（`localOnly`，接入本地模型前会拒绝请求）。保存后阅读页会显示当前项目策略；`localOnly` 当前 M1 未接入本地模型，会阻止生成。

#### 思考强度、回答长度与金额预算

- **思考强度**：在管理器 **AI 连接 → 已有 DeepSeek 连接 → 模型思考强度**，为官方和中转分别选择关闭、低、高或最高，再保存。仅适用于支持对应 DeepSeek 参数的模型与接口。
- **回答长度**：在 **AI 连接 → 生成与费用** 设置输出上限，默认 **30000 tokens**，软件允许 1–65536 的整数。这是生成上限，模型可以提前结束；实际上限还受模型和服务商约束。DeepSeek 的思考与正文共用这段额度，高强度思考可能占去较多 tokens。
- **金额预算**：每日、每月预算留空表示本应用不限制金额，也可点击 **不限制金额**。**参考费用估算** 根据输入和输出上限计算，不是账户余额或单次扣费上限；最终以服务商账单为准。开启日/月金额预算后，无法估算费用的通道（按倍率/费用未知、Qoder 与 WorkBuddy 的 credits）会在报价阶段被阻止；需要取消金额预算，或改用有明确单价的通道。
- **缓存命中单价**：DeepSeek 官方/中转与自定义 API 的每个模型可另填可选的 **缓存命中/百万 tokens**；留空或上游未返回缓存明细时按未命中价保守估算。报价与账本中的金额均按配置单价估算，最终以服务商账单为准；Qoder 与 WorkBuddy 的 credits 以上游回报为准。
- **中转倍率**：无法换算为输入/输出单价时，选择 **按倍率收费 / 费用未知**；生成仍可使用，但每次必须确认，且不能同时启用无法核算的金额预算。

升级会保留已有设置。若之前保存过 1800 tokens 等较小上限，请在这里手动调整并保存；只更新软件不会覆盖你已保存的数值。

### 4. 在 VS Code 里伴读

1. 打开项目，点击活动栏 **Code Reader → 打开独立阅读页**，或点击编辑器标题栏的阅读图标。
2. 阅读页默认在右侧编辑器组打开，有独立的 Code Reader 标签。它与 VS Code 原生聊天分开，可拖动标签调整位置。
3. 打开代码文件，选几行后点击 **解释选区**；或将光标放在函数中点击 **解释完整函数**。前者按所选行讲，后者定位函数的完整范围。
4. 展开 **教学选项**，分别设置语法讲解深度、语法与应用题、代码逻辑题。设置随当前文件对话保留。
5. 在输入框追问；有题目时填写自己的答案，点击 **获取反馈**。点击代码引用可查看来源。
6. 切到另一个文件再返回，继续原对话。**新对话** 会归档旧对话，**文件历史** 可恢复。

阅读页中的日常模型选择按项目保留。管理器更改共享的日常角色后，阅读页重新读取配置时会跟随新角色；也可在 **配置与连接 → 同步配置** 立即读取管理器已保存的设置。

日常请求默认 **点击即提交**，会产生所选模型服务的费用；不会再逐次弹窗。当前通道和模型显示在阅读页，报价在 **模型 → 最近请求与费用**，轮次里显示估算费用或实际 credits 与用量。需要二次确认可开启 **模型 → 每次发送前确认**；按倍率/费用未知模式仍须逐次确认。已设置的金额预算、模型匹配和源码变化检查仍然生效；不会因失败自动重试或换用其他模型。

### 5. 建立项目知识框架（可选）

在阅读页点击醒目的 **项目总览记忆库创建**，自动更新本地索引，使用管理器中保存的项目梳理模型。点击即提交，项目、模型和费用显示在页面内；开启“每次发送前确认”时再弹窗。也可在管理器的知识页面创建（管理器保留独立确认）：创建时会先刷新本地索引，切换页面后顶部横幅仍显示运行状态并可停止。结果进入项目记忆，并生成资料目录内的 `项目知识框架.md`。

框架包括项目用途、模块与代码区块索引、入口和数据流、建议阅读顺序及待核实问题。输入是有界的静态地图、符号索引和部分代表性代码，**不是对全仓库逐行阅读或完整审计**。项目变化后可重新索引、检查记忆是否失效，并手动更新框架。

## 常见问题

| 现象 | 处理方式 |
| --- | --- |
| 只找到 tag 或源码压缩包，找不到可运行软件 | 打开 [0.2.13 Release](https://github.com/CeciliaFuld/code-reader/releases/tag/v0.2.13)，在 **Assets** 下载便携 ZIP；上方也提供了直接下载链接 |
| 初次打开和 VS Code 聊天混在一起 | 点击 **Code Reader → 打开独立阅读页**；活动栏提供入口，实际对话在独立编辑器标签中 |
| 换项目或模型后仍显示旧配置 | 在管理器保存连接和角色，回到阅读页 **配置与连接 → 同步配置**；核对当前项目、通道、模型及两端资料目录 |
| “没有返回可显示的正文” | 核对思考强度和输出上限；旧版较小额度可能只够思考。可先关闭或降低思考，再按需要调高上限；查看页面中的具体错误 |
| 创建项目记忆时总弹确认 | 阅读页关闭 **每次发送前确认** 后，已知费用请求点击即提交；按倍率/费用未知模式仍必须确认，管理器的创建操作保留独立确认 |
| 升级后仍看到旧界面或旧限制 | 关闭两端，等待旧后台退出，再启动同版本管理器与扩展；同时核对显式程序路径 |

更多排错见 [配置指南](docs/configuration.md#常见问题)；验证步骤见 [人工验收流程](docs/manual-test.md)。

## 更新模型与升级软件

新模型无需等待软件改版：手动刷新模型目录，或按服务商文档添加准确模型 ID；保存价格或明确选择费用未知模式，再绑定所需角色。现有模型不会自动切换，价格也不会自动更新。协议发生变化时可能需要软件适配。完整变更见 [版本记录](CHANGELOG.md)。

升级前关闭管理器及正在使用伴读的 VS Code 窗口，等待约 30 秒让旧后台退出。备份原资料目录，把新包解压到新的程序目录，保留原资料，再安装新版 VSIX。管理器或扩展首次连接资料目录时会自动导入旧版 VS Code 资料，迁移会保留旧资料中的记忆库，以及对话归档、草稿和教学选项；迁移只读旧目录，仍建议先备份原资料目录。显式设置的 `codeReader.dataDir`、`codeReader.backendPath`、`codeReader.managerPath` 会覆盖自动发现配置，需要同步核对。仅替换程序不能保证运行中的旧后台已更新。

## 费用、隐私与当前边界

- 模型服务费用由用户自行承担。API 可按模型分别填写输入、输出以及可选的缓存命中价格；空白价格不会按免费处理，未填缓存命中价时按未命中价保守估算并标为估算。中转或自定义 API 可显式选择“按倍率收费 / 费用未知”，每次发送必须确认；Qoder 与 WorkBuddy 按 credits 计费、费用未知，开启日/月金额预算时，这些无法估算费用的通道会在报价阶段被阻止，需取消金额预算或改用有明确单价的通道。DeepSeek 与自定义 API 的报价、账本金额都是估算；Qoder 与 WorkBuddy 的 credits 以上游回报为准。最终以服务商账单为准。本地账本只记录本应用，账户总余额以实时查询或服务商账单为准。
- Qoder 使用支持 SDK daemon v2 的现有 CLI（本次验证 1.1.101），通过不启动模型任务的控制请求读取额度。账户额度、本应用按所选模型的结算、上游返回的模型分项、参考倍率分别显示，不能相互代替；旧账本不会补猜模型。
- 本地保存不等于离线推理：解释、反馈、规划会发送必要代码和上下文。只向有权使用的服务发送有权分享的项目。OpenCode 只导入连接配置，不运行 OpenCode，也不会把教学文件安装为宿主全局指令。
- 本版的检查范围与限制见 [版本记录](CHANGELOG.md)；全新 Windows 机器安装、可见界面完整操作及真实模型计费仍需按[人工流程](docs/manual-test.md)验收。
- 不含 OCR、代码运行沙箱、自动业务代码修改、自动环境下载、远程 SSH/WSL 或 macOS/Linux 支持。AI 讲解和评分可能有误，应回到源码核对。
- WorkBuddy 组件来自 MIT 项目 `dsh-connect-workbuddy` 5.31.3 的独立上游模块，不启动 DSH 会话或调用 DeepSeek 模型。它使用客户端接口，可能随上游调整；国际版现有登录、模型与余额已只读验证，真实生成和签到到账尚未验证，不保证开启软件就能获得积分。

## 从源码构建

在 Windows x64 准备 Rust stable（MSVC）、Visual Studio C++ Build Tools/Windows SDK、Node.js 20+ 和 npm。脚本只使用现有工具，不安装全局依赖。

```powershell
npm --prefix extension ci
./scripts/build.ps1 -Task build -Release
./scripts/desktop-build.ps1 -Task build
npm --prefix extension run package
./scripts/desktop-build.ps1 -Task stage `
  -BackendExe ./target/release/code-reader-backend.exe `
  -Vsix ./extension/code-reader-win32-x64-0.2.13.vsix
```

原生管理器输出在 `desktop/target/release/`，便携包输出在 `artifacts/`。源码、工具链版本和平台会影响二进制哈希；本次发布资产的校验值见 Release 附件。

不调用真实模型的检查：

```powershell
./scripts/build.ps1 -Task test
npm --prefix extension run check
npm --prefix extension test
node ./desktop/tests/model-bindings.mjs
node ./scripts/integration.mjs
node ./scripts/conversation-integration.mjs
```

后两项使用 `tests/fixtures/fake-qoder.cjs` 和隔离的测试资料目录。基础集成默认需要 debug 后台；如只构建 release，可将环境变量 `CODE_READER_BACKEND` 指向 release EXE。真实宿主与原生窗口检查另见[人工验收](docs/manual-test.md)。

## 源码与许可

`backend/` 为共享 Rust 核心，`desktop/` 为 Tauri 管理器，`extension/` 为 VS Code 扩展，`profiles/` 为内置教学文本，`docs/` 为公开说明和架构图。

项目代码采用 [MIT License](LICENSE)。第三方依赖及随附图片的适用范围见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。公开仓库和发布包不包含使用者的密钥、真实项目、学习数据库、对话或本机配置。
