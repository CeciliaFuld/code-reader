# Code Reader 代码伴读

把本地项目变成可以持续追问、回看和检验理解的阅读材料。Code Reader 由 **VS Code 伴读侧栏、Windows 桌面管理器和共享 Rust 后台**组成：先建立代码索引，再围绕选区或完整函数解释、追问、出题和反馈。

**当前本地试用版本：0.2.12，Windows x64；公开预览版仍为 0.2.7。** 新增独立阅读页、项目总览记忆库创建按钮，并修复项目/模型切换后的配置与计价问题。 需要自行配置模型服务；安装和建立本地索引不会自动发起 AI 生成。首次项目知识框架由用户手动建立，并可能产生模型费用。

[下载已发布版本](https://github.com/CeciliaFuld/code-reader/releases/tag/v0.2.7) · [完整配置说明](docs/configuration.md) · [人工验收流程](docs/manual-test.md) · [架构说明](docs/architecture.md) · [版本记录](CHANGELOG.md)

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

### 2. 解压并安装侧栏

1. 下载 Release 中的 `code-reader-desktop-win32-x64-0.2.12.zip`，解压到自己可读写的固定目录。
2. 保留 `code-reader-manager.exe`、`code-reader-backend.exe` 和 `code-reader.vsix` 在同一目录，运行管理器。
3. 进入 **安装与环境**，核对 VS Code 路径、此包的 VSIX 和日常使用的 VS Code 配置文件，点击 **确认安装**。也可在 VS Code 扩展菜单中选择 **从 VSIX 安装…**。
4. 默认资料目录是 `%LOCALAPPDATA%/CodeReader/data`。管理器与侧栏必须使用同一资料目录；自定义位置和故障处理见[配置说明](docs/configuration.md#资料目录与两端连接)。

这是未签名的便携预览版，Windows 可能显示“未知发布者”或信誉提示。先核对仓库、Release 和 `SHA256SUMS.txt`；是否运行由你决定。软件不修改 Windows 安全策略，也不保证消除所有提示。

需要桌面快捷方式时，在解压目录运行 `scripts/create-shortcut.ps1`，或为管理器手动创建快捷方式。脚本使用包内像素图标，只创建当前用户的快捷方式。

### 3. 配置模型

打开管理器 **AI 连接**，选择下列一种方式。首次建议先配置日常模型，测试模型列表，再用短选区验证一次讲解。

| 方式 | 要配置什么 | 注意事项 |
| --- | --- | --- |
| Qoder CLI | 已安装且登录的官方 CLI 入口、地区、模型；读取目录后保存角色 | 使用现有 Qoder 账户；实际 credits 由 Qoder 计费，事前费用可能未知 |
| DeepSeek 官方 | 官方地址、准确模型 ID、币种及每百万 tokens 单价、官方密钥 | 模型和价格以[官方文档](https://api-docs.deepseek.com/)为准 |
| DeepSeek 中转 | 中转商提供的 HTTPS Base URL、模型 ID、单价、该站密钥 | 代码与认证会发送给该中转服务；它的模型命名、价格和账单可能不同 |
| 自定义 API | 协议、HTTPS Base URL、模型、价格和密钥 | 服务必须兼容所选协议；并非所有站点都支持模型列表接口 |

在 **任务与模型分工** 中分别选择 **AI 通道** 和 **模型**。即使尚未配置模型，DeepSeek 官方/中转通道也会显示配置提示。可在对应连接点击 **读取模型目录并添加待定价项**；补齐价格后，点击 **保存地址、模型与价格**。**保存密钥** 是另一个操作，不必反复填写已存密钥。最后选择项目/日常角色并点击 **保存角色**；读取目录不会代替角色保存。

进入连接页会自动读取 Qoder 目录；**刷新可用模型目录** 会跳过旧缓存，读取服务实际提供的新型号及倍率。连接页和侧栏费用页都能刷新 Qoder 套餐、叠加包的剩余积分。模型倍率只是参考，实际 credits 在生成完成后按上游回报记录，缺失时保留为未知。

密钥在密码框输入并保存，不要写进项目、截图或 issue。测试模型列表会用密钥向所配置的 HTTPS 服务发送认证请求，不上传项目代码、不生成回答；点击讲解或项目规划后，相关代码上下文才会发送给所选服务。详见[逐步配置](docs/configuration.md)。

### 4. 在 VS Code 里伴读

1. 打开项目，点击活动栏 **Code Reader → 打开独立阅读页**，或点击编辑器标题栏的阅读图标。
2. 阅读页默认在右侧编辑器组打开，有独立的 Code Reader 标签。它与 VS Code 原生聊天分开，可拖动标签调整位置。
3. 打开代码文件，选几行后点击 **解释选区**；或将光标放在函数中点击 **解释完整函数**。前者按所选行讲，后者定位函数的完整范围。
4. 展开 **教学选项**，分别设置语法讲解深度、语法与应用题、代码逻辑题。设置随当前文件对话保留。
5. 在输入框追问；有题目时填写自己的答案，点击 **获取反馈**。点击代码引用可查看来源。
6. 切到另一个文件再返回，继续原对话。**新对话** 会归档旧对话，**文件历史** 可恢复。

日常请求默认 **点击即提交**，会产生所选模型服务的费用；不会再逐次弹窗。当前通道和模型显示在侧栏，报价在 **模型 → 最近请求与费用**，实际用量显示在对应轮次。需要二次确认可开启 **模型 → 每次发送前确认**。预算、模型匹配、源码变化检查仍然生效；不会因失败自动重试或换用其他模型。

### 5. 建立项目知识框架（可选）

在阅读页点击醒目的 **项目总览记忆库创建**，自动更新本地索引，使用管理器中保存的项目梳理模型。点击即提交，项目、模型和费用显示在页面内；开启“每次发送前确认”时再弹窗。也可在管理器的知识页面创建（管理器保留独立确认）。结果进入项目记忆，并生成资料目录内的 `项目知识框架.md`。

框架包括项目用途、模块与代码区块索引、入口和数据流、建议阅读顺序及待核实问题。输入是有界的静态地图、符号索引和部分代表性代码，**不是对全仓库逐行阅读或完整审计**。项目变化后可重新索引、检查记忆是否失效，并手动更新框架。

## 更新模型与升级软件

新模型无需等待软件改版：手动刷新模型目录，或按服务商文档添加准确模型 ID；核对价格后保存，并重新绑定角色。现有模型不会自动切换，价格也不会自动更新。协议发生变化时可能需要软件适配。

升级前关闭管理器及正在使用伴读的 VS Code 窗口，等待约 30 秒让旧后台退出。备份原资料目录，把新包解压到新的程序目录，保留原资料，再安装新版 VSIX。显式设置的 `codeReader.dataDir`、`codeReader.backendPath`、`codeReader.managerPath` 会覆盖自动发现配置，需要同步核对。仅替换程序不能保证运行中的旧后台已更新。

## 费用、隐私与当前边界

- 模型服务费用由用户自行承担。API 可按模型分别填写输入、输出价格；空白价格不会按免费处理。中转或自定义 API 可显式选择“按倍率收费 / 费用未知”，每次发送必须确认，且不能使用金额预算控制未知费用。报价是估算，最终以服务商账单为准。本地账本只记录本应用，账户总余额以实时查询或服务商账单为准。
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
  -Vsix ./extension/code-reader-win32-x64-0.2.12.vsix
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


## DeepSeek 思考与回答长度（0.2.12）

在管理器 **AI 连接 → 已有 DeepSeek 连接 → 模型思考强度**，为官方和中转分别选择关闭、低、高、最高，再保存。默认关闭思考以直接回答；阅读页显示当前强度。模型须支持 DeepSeek 的 `thinking` / `reasoning_effort` 参数，中转兼容性以上游为准。

**生成与费用** 可调回答长度（1–65536 tokens，默认 30000）。思考与正文共享这段长度；原 1800 上限在默认高强度思考下可能只产生思考、正文为空。使用高/最高强度时可增加长度。金额预算默认留空，表示不限制金额；“参考费用估算”不是扣费上限，实际用量由服务方结算。
