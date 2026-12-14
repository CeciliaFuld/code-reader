#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod backend;
mod setup;

use anyhow::{bail, ensure, Context, Result};
use backend::Connection;
use serde_json::{json, Value};
use std::{
    env, fs,
    path::{Path, PathBuf},
    process::ExitCode,
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};
use tauri::{ipc::Channel, AppHandle, Manager, State, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_dialog::{DialogExt, FilePath, MessageDialogButtons};
use tokio::{
    sync::{watch, Mutex},
    time::timeout,
};

struct Session {
    connection: Option<Connection>,
    migrated: bool,
    start_error: Option<String>,
}

struct Desktop {
    startup_check: bool,
    data_dir: Result<PathBuf>,
    backend_exe: Option<PathBuf>,
    launch_error: Option<String>,
    session: Mutex<Session>,
    summary_active: AtomicBool,
    // 取消是锁存状态：通知早于等待点也不会丢失，准备阶段和生成阶段都能读取。
    cancel_summary: watch::Sender<bool>,
}

struct SummaryGuard<'a> {
    active: &'a AtomicBool,
    cancel: &'a watch::Sender<bool>,
}

impl Drop for SummaryGuard<'_> {
    fn drop(&mut self) {
        // 先清掉取消锁存再释放占用标记，避免下一轮任务刚启动就被上一轮的清理覆盖。
        self.cancel.send_replace(false);
        self.active.store(false, Ordering::Release);
    }
}

fn args() -> Vec<std::ffi::OsString> {
    env::args_os().skip(1).collect()
}

fn argument(args: &[std::ffi::OsString], flag: &str) -> Option<PathBuf> {
    args.windows(2)
        .find(|pair| pair[0] == flag)
        .map(|pair| PathBuf::from(&pair[1]))
}

impl Desktop {
    fn new() -> Self {
        let args = args();
        let startup_check = args.iter().any(|arg| arg == "--startup-check");
        let explicit_data_dir = argument(&args, "--data-dir");
        let explicit_backend = argument(&args, "--backend");
        let config = if explicit_data_dir.is_some() && explicit_backend.is_some() {
            Ok(setup::Bootstrap::default())
        } else {
            setup::Bootstrap::load()
        };
        let launch_error = config.as_ref().err().map(ToString::to_string);
        let config = config.unwrap_or_default();
        // 显式指定的资料库独立使用。由 VS Code 打开时，旧数据由扩展从自己的配置文件迁移。
        let skip_legacy_import = explicit_data_dir.is_some();
        let data_dir = explicit_data_dir
            .or(config.data_dir)
            .map(Ok)
            .unwrap_or_else(|| setup::home().map(|home| home.join("data")));
        let backend_exe = explicit_backend
            .or(config.backend_path)
            .or_else(|| setup::nearby(None, "code-reader-backend.exe"));
        Self {
            startup_check,
            data_dir,
            backend_exe,
            launch_error,
            session: Mutex::new(Session {
                connection: None,
                migrated: skip_legacy_import,
                start_error: None,
            }),
            summary_active: AtomicBool::new(false),
            cancel_summary: watch::channel(false).0,
        }
    }

    async fn connect(&self, session: &mut Session) -> Result<()> {
        if session.connection.is_some() {
            return Ok(());
        }
        if let Some(error) = &session.start_error {
            bail!("{error}");
        }
        match self.open_connection(session).await {
            Ok(connection) => {
                session.connection = Some(connection);
                Ok(())
            }
            Err(error) => {
                let message = ui_error(error);
                session.start_error = Some(message.clone());
                bail!("{message}");
            }
        }
    }

    async fn open_connection(&self, session: &mut Session) -> Result<Connection> {
        if let Some(error) = &self.launch_error {
            bail!("{error}");
        }
        let data = self.data_path()?;
        ensure!(data.is_absolute(), "应用数据目录需要绝对路径");
        let exe = self
            .backend_exe
            .as_deref()
            .context("找不到本地后台。请在「安装与环境」中选择后台文件")?;
        setup::validate_file(exe, "exe")?;
        let mut connection = Connection::open(exe, data).await?;
        if !session.migrated {
            let target = std::fs::canonicalize(data)?;
            for source in setup::legacy_dirs() {
                if std::fs::canonicalize(&source)? != target {
                    let migrated = timeout(
                        Duration::from_secs(90),
                        connection.call("manager.migrateLegacy", json!({ "source": source })),
                    )
                    .await
                    .context("读取 VS Code 原有对话超时")??;
                    backend::result(migrated)?;
                }
            }
            session.migrated = true;
        }
        Ok(connection)
    }

    fn data_path(&self) -> Result<&Path> {
        self.data_dir
            .as_deref()
            .map_err(|err| anyhow::anyhow!("{err}"))
    }
}

fn ui_error(error: anyhow::Error) -> String {
    format!("{error:#}")
}

/// 确认框金额与阅读页一致：保留至多 6 位小数并去掉尾零，0 直接显示 0。
fn format_amount(amount: f64) -> String {
    let rounded = format!("{amount:.6}");
    let trimmed = rounded.trim_end_matches('0').trim_end_matches('.');
    if trimmed.is_empty() || trimmed == "-0" {
        "0".into()
    } else {
        trimmed.to_owned()
    }
}

/// 等待取消锁存。watch 的 `wait_for` 会返回持有读锁的 Ref，不能跨 await 持有，
/// 否则 Tauri 命令的 Future 不再是 Send；这里在函数内消费掉 Ref。
async fn wait_cancel(cancel: &mut watch::Receiver<bool>) {
    let _ = cancel.wait_for(|cancelled| *cancelled).await;
}

#[tauri::command]
async fn reconnect_backend(state: State<'_, Desktop>) -> Result<(), String> {
    let mut session = state.session.lock().await;
    session.start_error = None;
    state.connect(&mut session).await.map_err(ui_error)
}

#[tauri::command]
async fn backend_call(
    state: State<'_, Desktop>,
    method: String,
    params: Value,
) -> Result<Value, String> {
    if !matches!(
        method.as_str(),
        "manager.overview"
            | "manager.paths.get"
            | "manager.paths.set"
            | "memory.list"
            | "memory.import"
            | "memory.update"
            | "memory.export"
            | "conversation.list"
            | "conversation.get"
            | "conversation.archive"
            | "conversation.restore"
            | "conversation.new"
            | "settings.get"
            | "settings.set"
            | "secret.set"
            | "connection.test"
            | "models"
            | "usage"
            | "workbuddy"
            | "opencode.import"
    ) {
        return Err("管理器不支持这项操作".into());
    }
    let mut session = state.session.lock().await;
    state.connect(&mut session).await.map_err(ui_error)?;
    let result = timeout(
        Duration::from_secs(90),
        session.connection.as_mut().unwrap().call(&method, params),
    )
    .await;
    let reason = match result {
        Ok(Ok(value)) => return backend::result(value).map_err(ui_error),
        Ok(Err(error)) => ui_error(error),
        Err(_) => "等待本地后台响应超时".into(),
    };
    session.connection = None;
    session.start_error = Some(reason.clone());
    Err(reason)
}

#[tauri::command]
fn runtime_flags(state: State<'_, Desktop>) -> Value {
    json!({"startupCheck":state.startup_check})
}

#[tauri::command]
async fn startup_services(state: State<'_, Desktop>) -> Result<Value, String> {
    if state.startup_check {
        return Ok(json!({"skipped":true,"reason":"启动诊断不执行账户动作"}));
    }
    backend_call(
        state,
        "workbuddy".into(),
        json!({"operation":"startup","region":"cn"}),
    )
    .await
}

fn ask(window: &WebviewWindow, title: &str, message: String, confirm: &str) -> bool {
    window
        .dialog()
        .message(message)
        .title(title)
        .parent(window)
        .buttons(MessageDialogButtons::OkCancelCustom(
            confirm.to_owned(),
            "取消".into(),
        ))
        .blocking_show()
}

#[tauri::command]
async fn choose_path(window: WebviewWindow, kind: String) -> Result<Vec<PathBuf>, String> {
    let picker = window.dialog().file().set_parent(&window);
    let files = match kind.as_str() {
        "directory" => picker.blocking_pick_folder().into_iter().collect(),
        "documents" => picker
            .add_filter("Markdown 和文本", &["md", "txt"])
            .blocking_pick_files()
            .unwrap_or_default(),
        "vsix" => picker
            .add_filter("VS Code 扩展包", &["vsix"])
            .blocking_pick_file()
            .into_iter()
            .collect(),
        "executable" => picker
            .add_filter("Windows 应用程序", &["exe"])
            .blocking_pick_file()
            .into_iter()
            .collect(),
        "qoder" => picker
            .add_filter("Qoder CLI", &["exe", "cmd", "js", "mjs", "cjs"])
            .blocking_pick_file()
            .into_iter()
            .collect(),
        _ => return Err("不支持的文件类型".into()),
    };
    files
        .into_iter()
        .map(|file: FilePath| file.into_path().map_err(|error| error.to_string()))
        .collect()
}

#[tauri::command]
async fn environment(
    app: AppHandle,
    state: State<'_, Desktop>,
    vscode_path: Option<PathBuf>,
) -> Result<Value, String> {
    let chosen = vscode_path.is_some();
    let code = vscode_path.or_else(setup::vscode_path);
    let (version, version_error) = match &code {
        Some(code) => match setup::code_version(code).await {
            Ok(version) => (Some(version), None),
            Err(error) if chosen => return Err(ui_error(error)),
            Err(error) => (None, Some(ui_error(error))),
        },
        None => (None, None),
    };
    Ok(json!({
        "dataDir": state.data_path().ok(),
        "backendPath": state.backend_exe,
        "bootstrapError": state.launch_error,
        "managerPath": env::current_exe().ok(),
        "vscodePath": code,
        "vscodeVersion": version,
        "vscodeError": version_error,
        "vscodeProfiles": setup::vscode_profiles(),
        "vsixPath": setup::nearby(app.path().resource_dir().ok().as_deref(), "code-reader.vsix"),
        "qoderDetected": setup::qoder(),
    }))
}

#[tauri::command]
async fn store_paths(
    window: WebviewWindow,
    state: State<'_, Desktop>,
    data_dir: PathBuf,
    backend_path: PathBuf,
) -> Result<Value, String> {
    let store = async {
        ensure!(data_dir.is_absolute(), "共享数据目录需要绝对路径");
        setup::validate_file(&backend_path, "exe")?;
        let source = state.data_path().ok();
        let changes_dir =
            source.is_none_or(|path| comparable_path(path) != comparable_path(&data_dir));
        if changes_dir {
            let message = format!(
                "新目录：{}\n\n已有资料会校验后复制到新目录，原目录保留。请先关闭使用 Code Reader 的 VS Code 窗口，迁移后重新打开管理器和 VS Code。若 VS Code 单独设置了 codeReader.dataDir，请把该设置更新为新目录或清空后重载。",
                data_dir.display()
            );
            if !ask(&window, "切换 Code Reader 数据目录", message, "确认切换") {
                return Ok(json!({"saved": false}));
            }
        }

        let mut session = state.session.lock().await;
        let existing = match source.filter(|_| changes_dir) {
            Some(path)
                if path
                    .join("sessions.sqlite")
                    .try_exists()
                    .context("无法检查现有数据目录")? =>
            {
                Some(path)
            }
            _ => None,
        };
        let manager_path = env::current_exe()?;
        let migration = if let Some(source) = existing {
            if session.connection.is_none() {
                session.connection = Some(Connection::open(&backend_path, source).await?);
            }
            // 后台要求当前客户端是唯一连接，沿用管理器已打开的连接。
            let reply = session
                .connection
                .as_mut()
                .unwrap()
                .call("manager.moveData", json!({"target": data_dir}))
                .await;
            let reply = match reply {
                Ok(value) => backend::result(value)?,
                Err(error) => {
                    session.connection = None;
                    return Err(error.context("等待迁移结果时与后台断开，已保留原共享路径"));
                }
            };
            ensure!(
                reply["moved"] == true,
                "后台未确认完成数据迁移，已保留原共享路径"
            );
            Some(reply)
        } else {
            std::fs::create_dir_all(&data_dir).context("无法创建所选数据目录")?;
            let check = data_dir.join(format!(".code-reader-write-{}", uuid::Uuid::new_v4()));
            std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&check)
                .context("所选数据目录不可写")?;
            std::fs::remove_file(check)?;
            None
        };
        let config = setup::Bootstrap {
            data_dir: Some(data_dir),
            backend_path: Some(backend_path),
            manager_path: Some(manager_path),
        };
        if migration.is_some() {
            config
                .save()
                .context("已校验并复制数据，但共享路径写入失败；原共享路径仍可在重启后使用")?;
        } else {
            config.save()?;
        }
        Ok(json!({"saved": true, "migration": migration, "restartRequired": true}))
    };
    store.await.map_err(ui_error)
}

#[tauri::command]
async fn install_extension(
    window: WebviewWindow,
    vscode_path: PathBuf,
    vsix_path: PathBuf,
    profile: String,
) -> Result<Value, String> {
    setup::validate_file(&vsix_path, "vsix").map_err(ui_error)?;
    setup::vscode_cli(&vscode_path).map_err(ui_error)?;
    let message = format!(
        "扩展包：{}\nVS Code：{}\n配置文件：{}",
        vsix_path.display(),
        vscode_path.display(),
        profile
    );
    if !ask(&window, "安装 Code Reader 扩展", message, "安装扩展") {
        return Ok(json!({"installed": false}));
    }
    let detail = setup::install(&vscode_path, &vsix_path, &profile)
        .await
        .map_err(ui_error)?;
    let mut config = setup::Bootstrap::load().map_err(ui_error)?;
    config.manager_path = Some(env::current_exe().map_err(|error| error.to_string())?);
    config.save().map_err(ui_error)?;
    Ok(json!({"installed": true, "detail": detail}))
}

enum Prepared {
    Approval(Value),
    Finished(Value),
}

#[tauri::command]
async fn project_summary(
    window: WebviewWindow,
    state: State<'_, Desktop>,
    root: String,
    progress: Channel<Value>,
) -> Result<Value, String> {
    // 总述使用自己的连接。读库、切页与项目总结流相互独立。
    let run = async {
        ensure!(
            !state.summary_active.swap(true, Ordering::AcqRel),
            "已有一个桌面项目总述任务在处理"
        );
        // 新任务开始时清掉上一轮残留的取消锁存；watch 订阅者在此后建立，取消不会丢。
        state.cancel_summary.send_replace(false);
        let _active = SummaryGuard {
            active: &state.summary_active,
            cancel: &state.cancel_summary,
        };
        let mut cancel = state.cancel_summary.subscribe();
        let exe = state
            .backend_exe
            .as_deref()
            .context("找不到 Code Reader 本地后台")?;
        let mut connection = Connection::open(exe, state.data_path()?).await?;
        let already_cancelled = *cancel.borrow();
        if already_cancelled {
            return Ok(json!({"status":"cancelled"}));
        }

        // 开始前强制刷新项目索引，避免沿用旧符号目录；等待索引时也响应取消。
        let _ = progress.send(json!({"type":"status","data":{"message":"正在更新项目索引…"}}));
        let index_id = connection.send("index", json!({ "root": root })).await?;
        let indexed = timeout(Duration::from_secs(120), async {
            loop {
                tokio::select! {
                    biased;
                    _ = wait_cancel(&mut cancel) => {
                        let _ = connection.send("cancel", json!({"requestId": index_id})).await;
                        return Ok::<_, anyhow::Error>(None);
                    }
                    reply = connection.receive() => {
                        let reply = reply?;
                        if reply["id"] != index_id { continue; }
                        match reply["type"].as_str() {
                            Some("error") => bail!(
                                "更新项目索引失败：{}",
                                reply["data"]["message"].as_str().unwrap_or("后台未返回错误详情")
                            ),
                            Some("result" | "done") => return Ok(Some(reply["data"].clone())),
                            _ => { let _ = progress.send(reply); }
                        }
                    }
                }
            }
        })
        .await;
        match indexed {
            Ok(Ok(Some(_))) => {}
            Ok(Ok(None)) => return Ok(json!({"status":"cancelled"})),
            Ok(Err(error)) => return Err(error),
            Err(_) => {
                let _ = connection.send("cancel", json!({"requestId": index_id})).await;
                bail!("更新项目索引超时，已请求取消；本次尚未生成项目总述，费用以用量账本为准");
            }
        }
        if *cancel.borrow() {
            return Ok(json!({"status":"cancelled"}));
        }

        let id = connection
            .send("project.summarize", json!({ "root": root }))
            .await?;
        let prepare = timeout(Duration::from_secs(120), async {
            loop {
                tokio::select! {
                    biased;
                    _ = wait_cancel(&mut cancel) => {
                        let _ = connection.send("cancel", json!({"requestId": id})).await;
                        return Ok::<Prepared, anyhow::Error>(Prepared::Finished(json!({"status":"cancelled"})));
                    }
                    reply = connection.receive() => {
                        let reply = reply?;
                        if reply["id"] != id { continue; }
                        match reply["type"].as_str() {
                            Some("approvalRequired") => return Ok(Prepared::Approval(reply["data"].clone())),
                            // 报价前取消或失败会直接收到 done，必须立刻返回而不是等超时。
                            Some("done") => return Ok(Prepared::Finished(reply["data"].clone())),
                            Some("error") => bail!(
                                "{}",
                                reply["data"]["message"].as_str().unwrap_or("准备项目总述失败")
                            ),
                            _ => { let _ = progress.send(reply); }
                        }
                    }
                }
            }
        })
        .await;
        let approval = match prepare {
            Ok(Ok(Prepared::Approval(approval))) => approval,
            Ok(Ok(Prepared::Finished(result))) => return Ok(result),
            Ok(Err(error)) => return Err(error),
            Err(_) => {
                let _ = connection.send("cancel", json!({"requestId": id})).await;
                bail!("等待项目总述报价超时，已请求取消；若请求已发送，费用可能未知，请以用量账本为准");
            }
        };
        ensure!(approval["requestId"] == id, "项目总述报价不属于当前请求");
        let quote = &approval["quote"];
        let provider = quote["provider"]
            .as_str()
            .context("项目总述报价缺少服务商")?;
        let route = quote["route"]
            .as_str()
            .context("项目总述报价缺少连接通道")?;
        let destination = quote["destination"]
            .as_str()
            .unwrap_or(match (provider, route) {
                ("qoder", _) => "Qoder CLI（由已配置地区和账户决定）",
                ("deepseek", "official") => "DeepSeek 官方",
                ("deepseek", "relay") => "DeepSeek 第三方中转",
                _ => "服务商未提供详细地址",
            });
        let note = quote["note"].as_str().context("项目总述报价缺少计费说明")?;
        let cost = match quote["estimatedMaxCost"].as_f64().filter(|amount| amount.is_finite()) {
            Some(amount) => {
                let amount = format_amount(amount);
                match quote["currency"].as_str().filter(|currency| !currency.is_empty()) {
                    Some(currency) => format!("{amount} {currency}"),
                    None => amount,
                }
            }
            None => "按服务方额度结算".into(),
        };
        let message = format!(
            "项目：{root}\n服务商 / 通道：{provider} / {route}\n发送目标：{destination}\n模型：{}\n预计输入：{} 令牌\n最大输出：{} 令牌\n参考费用估算（按最大输出计算）：{cost}\n\n{note}\n\n确认后会向上述服务发送项目上下文。",
            quote["model"].as_str().unwrap_or("模型未命名"), quote["estimatedInputTokens"], quote["maxOutputTokens"]
        );
        if !ask(&window, "确认生成项目总述", message, "确认发送") {
            let _ = connection.send("cancel", json!({"requestId": id})).await;
            return Ok(json!({"status":"cancelled"}));
        }
        // 用户在确认框停留期间可能已点过停止；先取消，避免继续发送。
        let already_cancelled = *cancel.borrow();
        if already_cancelled {
            let _ = connection.send("cancel", json!({"requestId": id})).await;
            return Ok(json!({"status":"cancelled"}));
        }
        let approval_id = connection.send("approve", json!({"requestId": id})).await?;
        let generation = async {
            let mut cancel_sent = false;
            loop {
                tokio::select! {
                    biased;
                    _ = wait_cancel(&mut cancel), if !cancel_sent => {
                        cancel_sent = true;
                        // 取消后保持连接并继续等 done，才能拿到最终状态和用量。
                        connection.send("cancel", json!({"requestId": id})).await?;
                        let _ = progress.send(json!({"type":"status","data":{"message":"正在取消生成，等待最终状态…"}}));
                    }
                    reply = connection.receive() => {
                        let reply = reply?;
                        if reply["id"] != id && reply["id"] != approval_id { continue; }
                        match reply["type"].as_str() {
                            Some("error") => bail!("{}", reply["data"]["message"].as_str().unwrap_or("项目总述生成失败")),
                            Some("done") if reply["id"] == id => return Ok::<Value, anyhow::Error>(reply["data"].clone()),
                            _ => { let _ = progress.send(reply); }
                        }
                    }
                }
            }
        };
        match timeout(Duration::from_secs(660), generation).await {
            Ok(result) => result,
            Err(_) => {
                let _ = connection.send("cancel", json!({"requestId": id})).await;
                bail!("等待项目总述超时，已请求取消；本次费用可能未知，请以用量账本为准");
            }
        }
    };
    run.await.map_err(ui_error)
}

#[tauri::command]
fn cancel_project_summary(state: State<'_, Desktop>) {
    state.cancel_summary.send_replace(true);
}

#[tauri::command]
fn report_startup_ready(
    app: AppHandle,
    state: State<'_, Desktop>,
    error: Option<String>,
) -> Result<(), String> {
    if !state.startup_check {
        return Ok(());
    }
    let data = state.data_path().map_err(ui_error)?;
    let report = json!({
        "version": env!("CARGO_PKG_VERSION"), "dataDir": data,
        "nativeWindowCreated": true, "frontendExecuted": true,
        "processId":std::process::id(), "catalogRpcPassed":error.is_none(), "usageRpcPassed":error.is_none(),
        "knowledgePageLoaded": error.is_none(), "backendConnected": error.is_none(),
        "error": error, "paidRequests": 0
    });
    fs::write(
        data.join("manager-startup-check.json"),
        serde_json::to_vec_pretty(&report).unwrap(),
    )
    .map_err(|error| format!("无法保存启动诊断结果：{error}"))?;
    app.exit(if report["error"].is_null() { 0 } else { 1 });
    Ok(())
}

fn prepare_directory(path: &Path, label: &str) -> Result<()> {
    fs::create_dir_all(path).with_context(|| format!("无法创建{label} {}", path.display()))?;
    // 曾出现目录存在但无法写入；在创建界面前用本进程核对实际权限。
    let probe = path.join(format!(".code-reader-write-{}", uuid::Uuid::new_v4()));
    let file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe)
        .with_context(|| format!("{label}不可写 {}", path.display()))?;
    drop(file);
    fs::remove_file(&probe)
        .with_context(|| format!("无法清理{label}的检查文件 {}", probe.display()))?;
    Ok(())
}

fn prepare_window_data(desktop: &Desktop) -> Result<PathBuf> {
    let data = desktop.data_path()?;
    ensure!(data.is_absolute(), "应用数据目录需要绝对路径");
    let temp = data.join("tmp");
    prepare_directory(&temp, "应用临时目录")?;
    let webview = data.join("webview");
    prepare_directory(&webview, "界面缓存目录")?;
    // 在启动工作线程和 WebView2 之前修改本进程的临时目录。
    env::set_var("TEMP", &temp);
    env::set_var("TMP", temp);
    Ok(webview)
}

fn show_startup_error(data: Option<&Path>, error: impl std::fmt::Display) {
    let detail = format!(
        "Code Reader 管理器 {} 启动失败\n{error:#}\n",
        env!("CARGO_PKG_VERSION")
    );
    let exe = env::current_exe().ok();
    let exe_dir = exe.as_deref().and_then(Path::parent);
    let log = data
        .into_iter()
        .chain(exe_dir)
        .filter(|path| path.is_absolute())
        .find_map(|dir| {
            let path = dir.join("code-reader-manager-startup.log");
            fs::write(&path, &detail).ok().map(|()| path)
        });
    let mut message = detail;
    if let Some(path) = log {
        message.push_str(&format!("\n诊断日志\n{}", path.display()));
    }
    if args().iter().any(|arg| arg == "--startup-check") {
        eprintln!("{message}");
        return;
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK};

        let title: Vec<u16> = "Code Reader 管理器".encode_utf16().chain([0]).collect();
        let message: Vec<u16> = message.encode_utf16().chain([0]).collect();
        // 窗口创建失败时没有可作为父窗口的 WebView，直接显示原生错误。
        unsafe {
            MessageBoxW(
                std::ptr::null_mut(),
                message.as_ptr(),
                title.as_ptr(),
                MB_OK | MB_ICONERROR,
            )
        };
    }
    #[cfg(not(windows))]
    eprintln!("{message}");
}

fn main() -> ExitCode {
    let desktop = Desktop::new();
    let startup_check = desktop.startup_check;
    let diagnostic_dir = desktop.data_path().ok().map(Path::to_path_buf);
    let webview_dir = match prepare_window_data(&desktop) {
        Ok(path) => path,
        Err(error) => {
            show_startup_error(diagnostic_dir.as_deref(), error);
            return ExitCode::FAILURE;
        }
    };
    let window_diagnostics = diagnostic_dir.clone();
    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(error) => {
            show_startup_error(diagnostic_dir.as_deref(), error);
            return ExitCode::FAILURE;
        }
    };
    tauri::async_runtime::set(runtime.handle().clone());
    let builder = tauri::Builder::default();
    // 隐藏诊断使用独立资料目录，不参与日常窗口的单实例转发或抢焦点。
    let builder = if startup_check {
        builder
    } else {
        builder.plugin(tauri_plugin_single_instance::init(|app, args, _| {
            let Some(window) = app.get_webview_window("main") else {
                return;
            };
            let _ = window.show();
            let _ = window.unminimize();
            let _ = window.set_focus();
            let args: Vec<_> = args.into_iter().map(std::ffi::OsString::from).collect();
            let Some(requested) = argument(&args, "--data-dir") else {
                return;
            };
            let Some(state) = app.try_state::<Desktop>() else {
                return;
            };
            let Ok(current) = state.data_path() else {
                return;
            };
            if comparable_path(&requested) != comparable_path(current) {
                let message = format!(
                    "当前窗口使用 {}。请先关闭当前管理器，再从 VS Code 打开 {}。",
                    current.display(),
                    requested.display()
                );
                window
                    .dialog()
                    .message(message)
                    .title("Code Reader 已打开")
                    .parent(&window)
                    .show(|_| {});
            }
        }))
    };
    let app = builder
        .plugin(tauri_plugin_dialog::init())
        .setup(move |app| {
            app.manage(desktop);
            if startup_check {
                let handle = app.handle().clone();
                let diagnostics = window_diagnostics.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_secs(20)).await;
                    show_startup_error(
                        diagnostics.as_deref(),
                        "启动诊断在20秒内未收到界面完成通知",
                    );
                    handle.exit(2);
                });
            }
            let build_window = || -> Result<()> {
                let config = app
                    .config()
                    .app
                    .windows
                    .iter()
                    .find(|window| window.label == "main")
                    .context("找不到管理器的窗口配置")?;
                WebviewWindowBuilder::from_config(app.handle(), config)?
                    .data_directory(webview_dir.clone())
                    .visible(!startup_check)
                    .build()
                    .map_err(|error| {
                        anyhow::anyhow!(
                            "管理窗口初始化失败，已准备的界面缓存目录为 {}；底层错误：{error:?}",
                            webview_dir.display()
                        )
                    })?;
                Ok(())
            };
            if let Err(error) = build_window() {
                show_startup_error(window_diagnostics.as_deref(), error);
                app.handle().exit(1);
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            backend_call,
            reconnect_backend,
            choose_path,
            environment,
            store_paths,
            install_extension,
            project_summary,
            cancel_project_summary,
            report_startup_ready,
            runtime_flags,
            startup_services
        ])
        .build(tauri::generate_context!());
    let status = match app {
        Ok(app) => app.run_return(|_, _| {}),
        Err(error) => {
            show_startup_error(diagnostic_dir.as_deref(), error);
            1
        }
    };
    runtime.shutdown_timeout(Duration::from_secs(2));
    if status == 0 {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}

fn comparable_path(path: &Path) -> PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| path.to_owned())
}
