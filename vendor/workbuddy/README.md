# WorkBuddy 上游组件

本目录中的 `workbuddy-core.mjs` 来自 MIT 项目 [dsh-connect-workbuddy](https://github.com/dingminhua/dsh-connect-workbuddy) 5.31.3 的独立上游模块，保留其许可。它只依赖 Node.js 内置模块，不包含 DSH 模型、宿主、账号池切换或任务委派。

本地适配修正了中文 Windows 的注册表输出编码：严格 UTF-8 解码失败时按 GB18030 解码，保留 CP936 中文安装路径；不修改系统代码页或全局环境。补丁由 `discovery.test.mjs` 覆盖。

Code Reader 使用它解析 **WorkBuddy 当前登录文件**，在后台认证并查询目录、倍率、积分和国内签到状态。也可复用用户显式指定 DSH 目录内的单个 WorkBuddy 登录；多账号不会自动挑选。认证数据不返回界面、不写入学习数据库，不扫描原生账号备份，也不创建 DSH 会话。模型和签到依赖非官方开放接口，可能随上游版本变化；服务拒绝时会报告失败，不承诺固定到账数量。

Code Reader 的调用与输出过滤在 `worker.mjs`，仅在用户启用 WorkBuddy 连接后生效。国内版支持真实签到状态检查；国际版不调用国内签到接口，也不自动发送聊天来制造活跃奖励。
