use super::{
    request_failure, valid_model, CreditModelInfo, ModelUsage, ProviderChoice, ProviderConfig,
    ProviderEvent, Usage, UsageReading, MAX_FRAME_BYTES, MAX_MODEL_OUTPUT_BYTES,
};
use anyhow::{bail, ensure, Result};
use serde_json::Value;
use std::{
    collections::HashMap,
    ffi::{OsStr, OsString},
    path::{Path, PathBuf},
    process::Stdio,
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};
#[cfg(windows)]
use tokio::io::AsyncReadExt;
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::Command,
    sync::mpsc::UnboundedSender,
};
use tokio_util::sync::CancellationToken;

const PROBE_TIMEOUT: Duration = Duration::from_secs(8);
const LIST_TIMEOUT: Duration = Duration::from_secs(20);
// 高强度思考的单轮生成可能接近十分钟；与 WorkBuddy 生成保持同一等待上限。
const RUN_TIMEOUT: Duration = Duration::from_secs(600);
const MODEL_TTL: Duration = Duration::from_secs(15 * 60);
const SETTINGS: &str = r#"{"disableAllHooks":true,"hooksConfig":{"enabled":false},"enabledPlugins":{},"security":{"folderTrust":{"enabled":false}}}"#;
const EMPTY_MCP: &str = r#"{"mcpServers":{}}"#;

struct CommandSpec {
    program: PathBuf,
    script: Option<PathBuf>,
    cwd: PathBuf,
    args: Vec<OsString>,
}

pub(super) fn cli_path(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        let mut parts = path.components();
        if let Some(Component::Prefix(prefix)) = parts.next() {
            if let Prefix::VerbatimDisk(drive) = prefix.kind() {
                // Node/Qoder 在扩展长度格式的 cwd 下会在 --help 后崩溃；磁盘路径仍指向同一目录。
                return PathBuf::from(format!("{}:", char::from(drive))).join(parts.as_path());
            }
        }
    }
    path.to_owned()
}

impl CommandSpec {
    fn new(config: &ProviderConfig, cwd: &Path) -> Result<Self> {
        let path = Path::new(&config.qoder_path);
        let executable = if path.is_absolute() {
            ensure!(path.is_file(), "找不到配置的 Qoder CLI 文件");
            path.to_owned()
        } else {
            ensure!(
                path.components().count() == 1,
                "请填写 Qoder CLI 的绝对路径或 PATH 命令名"
            );
            let name = if config.qoder_region == "cn" && config.qoder_path == "qodercli" {
                "qoderclicn"
            } else {
                &config.qoder_path
            };
            on_path(name).ok_or_else(|| {
                anyhow::anyhow!("找不到 Qoder CLI，请配置官方可执行文件或 npm 包内的 JS 入口")
            })?
        };
        let executable = npm_entry(&executable, &config.qoder_region)?;
        let is_script = executable
            .extension()
            .and_then(OsStr::to_str)
            .is_some_and(|extension| {
                matches!(
                    extension.to_ascii_lowercase().as_str(),
                    "js" | "cjs" | "mjs"
                )
            });
        let (program, script) = if is_script {
            let node = match std::env::var_os("CODE_READER_NODE_PATH") {
                Some(value) => {
                    let node = PathBuf::from(value);
                    ensure!(
                        node.is_absolute() && node.is_file(),
                        "CODE_READER_NODE_PATH 须指向 Node 可执行文件的绝对路径"
                    );
                    node
                }
                None => on_path("node")
                    .ok_or_else(|| anyhow::anyhow!("Qoder npm 入口需要 PATH 中的 node.exe"))?,
            };
            #[cfg(windows)]
            ensure!(
                node.extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("exe")),
                "Node 路径须指向 EXE"
            );
            (node, Some(executable))
        } else {
            #[cfg(windows)]
            ensure!(
                executable
                    .extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("exe")),
                "请配置 Qoder 官方 EXE 或 npm JS 入口"
            );
            (executable, None)
        };
        Ok(Self {
            program,
            script,
            cwd: cli_path(cwd),
            args: Vec::new(),
        })
    }

    fn arg(&mut self, value: impl AsRef<OsStr>) {
        self.args.push(value.as_ref().to_owned());
    }

    fn isolate(&mut self, mcp_config: &Path) {
        self.arg("--cwd");
        self.args.push(self.cwd.as_os_str().to_owned());
        for arg in [
            "--setting-sources=",
            "--settings",
            SETTINGS,
            "--strict-mcp-config",
            "--mcp-config",
        ] {
            self.arg(arg);
        }
        self.arg(cli_path(mcp_config));
        for arg in [
            "--disallowed-tools",
            "mcp_call,mcp_get,mcp_list",
            "--tools",
            "",
            "--permission-mode",
            "dont_ask",
            "--max-model-request-retries",
            "0",
        ] {
            self.arg(arg);
        }
    }

    fn command(&self) -> Command {
        let mut cmd = Command::new(&self.program);
        cmd.args(self.script.iter())
            .args(&self.args)
            .current_dir(&self.cwd)
            .env_remove("NODE_OPTIONS")
            .kill_on_drop(true);
        #[cfg(windows)]
        cmd.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
        cmd
    }
}

pub(super) fn on_path(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .filter(|dir| dir.is_absolute())
        .find_map(|dir| {
            let candidate = dir.join(name);
            #[cfg(windows)]
            if candidate.extension().is_none() {
                return ["exe", "cmd"]
                    .into_iter()
                    .map(|ext| candidate.with_extension(ext))
                    .find(|file| file.is_file());
            }
            candidate.is_file().then_some(candidate)
        })
}

fn npm_entry(executable: &Path, region: &str) -> Result<PathBuf> {
    let Some(ext) = executable.extension() else {
        return Ok(executable.to_owned());
    };
    if !(ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat")) {
        return Ok(executable.to_owned());
    }
    let shim_dir = executable
        .parent()
        .expect("absolute executable has a parent");
    let package = if region == "cn" {
        "qoderclicn"
    } else {
        "qodercli"
    };
    let paths = [
        shim_dir
            .join("node_modules")
            .join("@qoder-ai")
            .join(package)
            .join("bundle/qodercli.js"),
        shim_dir
            .join("..")
            .join("@qoder-ai")
            .join(package)
            .join("bundle/qodercli.js"),
    ];
    paths
        .into_iter()
        .find(|path| path.is_file())
        .ok_or_else(|| {
            anyhow::anyhow!("无法在 Qoder npm shim 旁定位实际 JS 入口，请直接配置该入口")
        })
}

pub(super) struct WorkDir(pub(super) PathBuf);

impl WorkDir {
    pub(super) fn new(parent: &Path) -> Result<Self> {
        std::fs::create_dir_all(parent)
            .map_err(|_| anyhow::anyhow!("无法打开 Qoder 私有工作目录"))?;
        let path =
            std::path::absolute(parent)?.join(format!("code-reader-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&path).map_err(|_| anyhow::anyhow!("无法创建 Qoder 私有工作目录"))?;
        Ok(Self(path))
    }

    fn for_conversation(parent: &Path) -> Result<Self> {
        let path = std::path::absolute(parent)?.join("isolated");
        std::fs::create_dir_all(&path)
            .map_err(|_| anyhow::anyhow!("无法打开 Qoder 对话隔离目录"))?;
        for entry in std::fs::read_dir(&path)? {
            let entry = entry?;
            // 异常退出可能留下已知的空 MCP 文件，其他内容不交给 CLI。
            ensure!(
                entry.file_name() == "code-reader-mcp.json"
                    && entry.file_type()?.is_file()
                    && entry.metadata()?.len() == EMPTY_MCP.len() as u64
                    && std::fs::read_to_string(entry.path())? == EMPTY_MCP,
                "Qoder 对话隔离目录中有未知内容"
            );
        }
        Ok(Self(path))
    }
}

fn empty_mcp_config(dir: &Path) -> Result<PathBuf> {
    let path = dir.join("code-reader-mcp.json");
    std::fs::write(&path, EMPTY_MCP)
        .map_err(|_| anyhow::anyhow!("无法写入 Qoder 的空 MCP 配置"))?;
    Ok(path)
}

impl Drop for WorkDir {
    fn drop(&mut self) {
        // 只清理本应用写入的已知文件；未知内容不删，目录因此保留，避免误删用户文件。
        for name in [
            "code-reader-mcp.json",
            "worker.mjs",
            "workbuddy-core.mjs",
        ] {
            let _ = std::fs::remove_file(self.0.join(name));
        }
        let _ = std::fs::remove_dir(&self.0);
    }
}

#[cfg(windows)]
pub(super) struct ProcessJob(std::os::windows::io::OwnedHandle);

#[cfg(windows)]
impl ProcessJob {
    pub(super) fn new() -> Result<Self> {
        use std::{
            mem::size_of,
            os::windows::io::{AsRawHandle, FromRawHandle},
            ptr,
        };
        use windows_sys::Win32::System::JobObjects::{
            CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };
        // Job 唯一持有者关闭时终止 CLI 及子进程，包括超时、取消和后台退出。
        let handle = unsafe { CreateJobObjectW(ptr::null(), ptr::null()) };
        ensure!(!handle.is_null(), "不能创建 Windows Qoder 进程组");
        let handle = unsafe { std::os::windows::io::OwnedHandle::from_raw_handle(handle) };
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let result = unsafe {
            SetInformationJobObject(
                handle.as_raw_handle(),
                JobObjectExtendedLimitInformation,
                (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        };
        ensure!(result != 0, "不能配置 Windows Qoder 进程组");
        Ok(Self(handle))
    }

    fn attach(&self, process: Option<std::os::windows::io::RawHandle>) -> Result<()> {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::System::JobObjects::AssignProcessToJobObject;
        let process = process.ok_or_else(|| anyhow::anyhow!("Qoder 未提供可管理的进程句柄"))?;
        let result = unsafe { AssignProcessToJobObject(self.0.as_raw_handle(), process) };
        ensure!(result != 0, "不能将 Qoder 启动进程纳入 Windows 进程组");
        Ok(())
    }
}

#[cfg(not(windows))]
pub(super) struct ProcessJob;

#[cfg(not(windows))]
impl ProcessJob {
    pub(super) fn new() -> Result<Self> {
        bail!("Qoder CLI 适配需要 Windows 进程组支持")
    }
}

pub(super) fn spawn_managed(cmd: &mut Command, job: &ProcessJob) -> Result<tokio::process::Child> {
    #[cfg(windows)]
    {
        let mut child = cmd
            .spawn()
            .map_err(|_| anyhow::anyhow!("无法启动 Qoder CLI"))?;
        if let Err(error) = job.attach(child.raw_handle()) {
            let _ = child.start_kill();
            return Err(error);
        }
        Ok(child)
    }
    #[cfg(not(windows))]
    {
        let _ = (cmd, job);
        bail!("Qoder CLI 适配需要 Windows 进程组支持")
    }
}

async fn probe(spec: &CommandSpec, timeout: Duration) -> Result<String> {
    let job = ProcessJob::new()?;
    let mut cmd = spec.command();
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let child = spawn_managed(&mut cmd, &job)?;
    let output = tokio::time::timeout(timeout, child.wait_with_output())
        .await
        .map_err(|_| anyhow::anyhow!("Qoder CLI 探测超时"))?
        .map_err(|_| anyhow::anyhow!("无法读取 Qoder CLI 探测结果"))?;
    ensure!(
        output.status.success(),
        "Qoder CLI 探测失败（{}），请核对 CLI 路径与版本",
        output.status
    );
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

type HelpCache = HashMap<PathBuf, (std::time::SystemTime, u64, String)>;
static HELP: LazyLock<Mutex<HelpCache>> = LazyLock::new(|| Mutex::new(HashMap::new()));

async fn capability_help(
    config: &ProviderConfig,
    cwd: &Path,
    cancel: &CancellationToken,
) -> Result<String> {
    let mut spec = CommandSpec::new(config, cwd)?;
    let entry = spec.script.as_ref().unwrap_or(&spec.program).clone();
    let metadata = std::fs::metadata(&entry)?;
    let modified = metadata.modified()?;
    let length = metadata.len();
    let cached = HELP
        .lock()
        .unwrap()
        .get(&entry)
        .filter(|(time, size, _)| *time == modified && *size == length)
        .map(|(_, _, help)| help.clone());
    if let Some(help) = cached {
        return Ok(help);
    }
    // 同时验证隐藏的逐字事件参数；不支持的 CLI 在生成前明确失败。
    spec.arg("--include-partial-messages");
    spec.arg("--help");
    let help = tokio::select! {
        biased;
        _=cancel.cancelled()=>bail!("请求已取消"),
        output=probe(&spec,PROBE_TIMEOUT)=>output?,
    };
    // 入口文件变更即失效；避免每次解释额外冷启动一次Node，缓存也不无限增长。
    let mut cache = HELP.lock().unwrap();
    if cache.len() >= 8 {
        cache.clear();
    }
    cache.insert(entry, (modified, length, help.clone()));
    Ok(help)
}

type ModelCache = HashMap<(String, String), (Instant, Vec<String>)>;
static MODELS: LazyLock<Mutex<ModelCache>> = LazyLock::new(|| Mutex::new(HashMap::new()));
static MODEL_DETAILS: LazyLock<Mutex<HashMap<(String, String), Vec<CreditModelInfo>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

pub(super) fn invalidate_models(config: &ProviderConfig) {
    MODELS
        .lock()
        .unwrap()
        .remove(&(config.qoder_path.clone(), config.qoder_region.clone()));
    MODEL_DETAILS
        .lock()
        .unwrap()
        .remove(&(config.qoder_path.clone(), config.qoder_region.clone()));
}

pub(super) fn model_details(config: &ProviderConfig) -> Vec<CreditModelInfo> {
    MODEL_DETAILS
        .lock()
        .unwrap()
        .get(&(config.qoder_path.clone(), config.qoder_region.clone()))
        .cloned()
        .unwrap_or_default()
}

pub(super) async fn list_models(config: &ProviderConfig) -> Result<Vec<String>> {
    let key = (config.qoder_path.clone(), config.qoder_region.clone());
    let cached = MODELS
        .lock()
        .unwrap()
        .get(&key)
        .filter(|(stored, _)| stored.elapsed() < MODEL_TTL)
        .map(|(_, models)| models.clone());
    if let Some(models) = cached {
        return Ok(models);
    }
    let response = control_query(
        config,
        &std::env::temp_dir(),
        "daemon.get_models",
        serde_json::json!({"fetchStrategy":"live"}),
    )
    .await?;
    let details = parse_model_details(&response);
    let models = details
        .iter()
        .map(|model| model.name.clone())
        .collect::<Vec<_>>();
    ensure!(
        !models.is_empty(),
        "Qoder CLI 未返回可用模型，请检查登录状态与 SDK daemon v2 支持"
    );
    MODEL_DETAILS.lock().unwrap().insert(key.clone(), details);
    let mut cache = MODELS.lock().unwrap();
    cache.retain(|_, (stored, _)| stored.elapsed() < MODEL_TTL);
    cache.insert(key, (Instant::now(), models.clone()));
    Ok(models)
}

fn parse_model_details(value: &Value) -> Vec<CreditModelInfo> {
    value
        .get("models")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|model| {
            if model.get("isEnabled").and_then(Value::as_bool) == Some(false) {
                return None;
            }
            let id = model.get("value").or_else(|| model.get("id"))?.as_str()?;
            let name = model
                .get("displayName")
                .and_then(Value::as_str)
                .unwrap_or(id);
            if !valid_model(id) || !valid_model(name) {
                return None;
            }
            Some(CreditModelInfo {
                id: id.into(),
                name: name.into(),
                credit_multiplier: nonnegative(model.get("priceFactor").and_then(Value::as_f64)),
                is_free: model.get("isFree").and_then(Value::as_bool),
            })
        })
        .collect()
}

async fn control_query(
    config: &ProviderConfig,
    workdir: &Path,
    method: &str,
    params: Value,
) -> Result<Value> {
    let cwd = WorkDir::new(workdir)?;
    let mcp = empty_mcp_config(&cwd.0)?;
    let mut spec = CommandSpec::new(config, &cwd.0)?;
    spec.isolate(&mcp);
    for argument in [
        "--sdk",
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--no-session-persistence",
    ] {
        spec.arg(argument);
    }
    let job = ProcessJob::new()?;
    let mut command = spec.command();
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut child = spawn_managed(&mut command, &job)?;
    let mut writer = child.stdin.take().expect("piped stdin");
    let mut reader = BufReader::new(child.stdout.take().expect("piped stdout"));
    let operation = async {
        for (kind, arguments) in [
            (
                "daemon.initialize",
                serde_json::json!({"daemon_protocol_version":2,"sdk_version":"code-reader","sdk_language":"rust","capabilities":["multi_session_v2"],"auth":{"type":"qodercli"}}),
            ),
            (method, params),
        ] {
            let id = uuid::Uuid::new_v4().to_string();
            let mut request = arguments;
            request["type"] = serde_json::json!(kind);
            let frame =
                serde_json::json!({"type":"control_request","request_id":id,"request":request});
            writer.write_all(format!("{frame}\n").as_bytes()).await?;
            let mut total = 0;
            loop {
                let mut line = String::new();
                let bytes = (&mut reader)
                    .take((MAX_FRAME_BYTES - total + 1) as u64)
                    .read_line(&mut line)
                    .await?;
                ensure!(
                    bytes != 0,
                    "Qoder 控制连接提前退出，请使用支持 SDK daemon v2 的已登录 CLI"
                );
                total += bytes;
                ensure!(total <= MAX_FRAME_BYTES, "Qoder 控制响应超过大小限制");
                let Ok(packet) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                let response = &packet["response"];
                if packet["type"] != "control_response" || response["request_id"] != id {
                    continue;
                }
                // 控制错误可能带账户信息，不回传原始错误或远端响应。
                ensure!(
                    response["subtype"] == "success",
                    "Qoder 控制查询失败，请核对登录状态与 CLI 版本"
                );
                if kind == method {
                    return Ok(response["response"].clone());
                }
                break;
            }
        }
        anyhow::bail!("Qoder 控制响应未完成")
    };
    let result = tokio::time::timeout(LIST_TIMEOUT, operation)
        .await
        .unwrap_or_else(|_| Err(anyhow::anyhow!("Qoder 目录/额度查询超时；未发起生成")));
    let _ = child.start_kill();
    drop(job);
    let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
    result
}

fn parse_control_usage(value: &Value) -> Result<UsageReading> {
    let usage = &value["usage"];
    let number = |bucket: &str, key: &str| nonnegative(usage[bucket][key].as_f64());
    ensure!(
        ["userQuota", "addOnQuota", "orgResourcePackage"]
            .iter()
            .any(|bucket| usage[*bucket].is_object()),
        "Qoder 未提供账户额度，不能用本次会话消耗推算账户余额"
    );
    Ok(UsageReading {
        source: "qoderControl".into(),
        timestamp: chrono::Utc::now().to_rfc3339(),
        raw: "Qoder SDK daemon v2 实时账户额度；不由本应用账本推算".into(),
        plan: usage["userType"].as_str().map(str::to_owned),
        plan_used: number("userQuota", "used"),
        plan_total: number("userQuota", "total"),
        add_on_used: number("addOnQuota", "used"),
        add_on_total: number("addOnQuota", "total"),
        plan_remaining: number("userQuota", "remaining"),
        add_on_remaining: number("addOnQuota", "remaining"),
        org_remaining: number("orgResourcePackage", "remaining"),
    })
}

#[derive(Default)]
struct QoderStream {
    text_bytes: usize,
    partial_text: bool,
    result: Option<Usage>,
}

impl QoderStream {
    fn line(&mut self, value: Value, tx: &UnboundedSender<ProviderEvent>) -> Result<()> {
        match value.get("type").and_then(Value::as_str) {
            Some("system") => {
                if value.get("subtype").and_then(Value::as_str) == Some("init") {
                    if let Some(tools) = value.get("tools").and_then(Value::as_array) {
                        let extras = tools.iter().filter_map(|tool| {
                            tool.as_str()
                                .or_else(|| tool.get("name").and_then(Value::as_str))
                        });
                        ensure!(
                            extras
                                .into_iter()
                                .all(|name| matches!(name, "mcp_call" | "mcp_get" | "mcp_list")),
                            "Qoder 初始化出现了未允许的工具"
                        );
                    }
                    let _ = tx.send(ProviderEvent::Status("Qoder 已初始化".into()));
                }
            }
            Some("stream_event") => {
                let event = &value["event"];
                match event["type"].as_str() {
                    Some("message_start") => self.partial_text = false,
                    Some("content_block_delta") if event["delta"]["type"] == "text_delta" => {
                        if let Some(text) = event["delta"]["text"]
                            .as_str()
                            .filter(|text| !text.is_empty())
                        {
                            self.emit(text, tx)?;
                            self.partial_text = true;
                        }
                    }
                    _ => {}
                }
            }
            Some("assistant") => {
                // partial events 后还会发送完整 assistant，不能再次追加整篇正文。
                if self.partial_text {
                    self.partial_text = false;
                    return Ok(());
                }
                let blocks = value
                    .pointer("/message/content")
                    .or_else(|| value.get("content"))
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten();
                for block in blocks {
                    if block.get("type").and_then(Value::as_str) == Some("text") {
                        if let Some(text) = block
                            .get("text")
                            .and_then(Value::as_str)
                            .filter(|text| !text.is_empty())
                        {
                            self.emit(text, tx)?;
                        }
                    }
                }
            }
            Some("result") => {
                let subtype = value
                    .get("subtype")
                    .and_then(Value::as_str)
                    .unwrap_or("success");
                let failed = value
                    .get("is_error")
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
                    || subtype.starts_with("error");
                // CLI 的错误结果可能以 0 填充未结算用量，无法用它确认这次未扣费。
                let credits = nonnegative(value.get("total_credits").and_then(Value::as_f64))
                    .filter(|credits| !failed || *credits > 0.0);
                let model_usage = parse_model_usage(&value);
                let tokens = &value["usage"];
                self.result = Some(Usage {
                    credits,
                    input_tokens: tokens["input_tokens"].as_u64(),
                    output_tokens: tokens["output_tokens"].as_u64(),
                    cache_hit_tokens: tokens["cache_read_input_tokens"].as_u64(),
                    cache_miss_tokens: tokens["prompt_cache_miss_tokens"].as_u64(),
                    model_usage,
                    duration_ms: value.get("duration_ms").and_then(Value::as_u64),
                    currency: Some("credits".into()),
                    known: credits.is_some(),
                    ..Usage::default()
                });
                ensure!(
                    !failed,
                    "Qoder 返回生成错误，请查看登录状态、额度和所选模型"
                );
                if self.text_bytes == 0 {
                    if let Some(text) = value
                        .get("result")
                        .and_then(Value::as_str)
                        .filter(|text| !text.is_empty())
                    {
                        self.emit(text, tx)?;
                    }
                }
            }
            Some("error") => bail!("Qoder 返回生成错误，请查看登录状态、额度和所选模型"),
            _ => {}
        }
        Ok(())
    }

    fn emit(&mut self, text: &str, tx: &UnboundedSender<ProviderEvent>) -> Result<()> {
        self.text_bytes += text.len();
        ensure!(
            self.text_bytes <= MAX_MODEL_OUTPUT_BYTES,
            "Qoder 正文超过大小限制"
        );
        tx.send(ProviderEvent::Text(text.to_owned()))
            .map_err(|_| anyhow::anyhow!("接收方已关闭"))?;
        Ok(())
    }
}

fn nonnegative(number: Option<f64>) -> Option<f64> {
    number.filter(|number| number.is_finite() && *number >= 0.0)
}

pub(super) async fn run(
    config: &ProviderConfig,
    choice: &ProviderChoice,
    prompt: &str,
    work_dir: &Path,
    stable: bool,
    cancel: CancellationToken,
    tx: UnboundedSender<ProviderEvent>,
) -> Result<Usage> {
    let cwd = if stable {
        WorkDir::for_conversation(work_dir)?
    } else {
        WorkDir::new(work_dir)?
    };
    let mcp = empty_mcp_config(&cwd.0)?;
    let mut spec = CommandSpec::new(config, &cwd.0)?;
    let help = capability_help(config, &cwd.0, &cancel).await?;
    for flag in [
        "--tools",
        "--strict-mcp-config",
        "--mcp-config",
        "--setting-sources",
        "--settings",
        "--max-model-request-retries",
        "--max-output-tokens",
        "--no-session-persistence",
    ] {
        ensure!(
            help.contains(flag),
            "Qoder CLI 版本缺少隔离或限制参数 {flag}"
        );
    }
    spec.isolate(&mcp);
    spec.arg("--include-partial-messages");
    for arg in [
        "--max-turns",
        "1",
        "--no-session-persistence",
        "--max-output-tokens",
    ] {
        spec.arg(arg);
    }
    spec.arg(config.max_output_tokens.to_string());
    if help.contains("--thinking") {
        spec.arg("--thinking");
        spec.arg("disabled");
    }
    spec.arg("--model");
    spec.arg(&choice.model);
    for arg in ["--output-format", "stream-json", "-p"] {
        spec.arg(arg);
    }
    ensure!(!cancel.is_cancelled(), "请求已取消");
    let job = ProcessJob::new()?;
    let mut command = spec.command();
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut child = spawn_managed(&mut command, &job)?;
    let mut stream = QoderStream::default();
    let mut stdin = child.stdin.take().expect("piped stdin");
    let mut reader = BufReader::new(child.stdout.take().expect("piped stdout"));
    let operation = async {
        let write = async {
            stdin
                .write_all(prompt.as_bytes())
                .await
                .map_err(|_| anyhow::anyhow!("Qoder CLI 未接收提示词"))?;
            drop(stdin);
            Ok::<_, anyhow::Error>(())
        };
        let read = async {
            let mut line = Vec::new();
            loop {
                let buffer = reader
                    .fill_buf()
                    .await
                    .map_err(|_| anyhow::anyhow!("读取 Qoder CLI 输出失败"))?;
                if buffer.is_empty() {
                    if let Ok(packet) = serde_json::from_slice::<Value>(&line) {
                        stream.line(packet, &tx)?;
                    }
                    break;
                }
                let newline = buffer.iter().position(|byte| *byte == b'\n');
                let read = newline.map_or(buffer.len(), |position| position + 1);
                ensure!(
                    line.len() + read <= MAX_FRAME_BYTES,
                    "Qoder JSON 行超过大小限制"
                );
                line.extend_from_slice(&buffer[..read]);
                reader.consume(read);
                if newline.is_some() {
                    if let Ok(packet) = serde_json::from_slice::<Value>(&line) {
                        stream.line(packet, &tx)?;
                    }
                    line.clear();
                }
            }
            Ok::<_, anyhow::Error>(())
        };
        tokio::try_join!(write, read)?;
        let status = child
            .wait()
            .await
            .map_err(|_| anyhow::anyhow!("无法读取 Qoder CLI 退出状态"))?;
        ensure!(
            status.success(),
            "Qoder CLI 退出失败，请检查登录状态或 CLI 版本"
        );
        ensure!(
            stream.result.is_some(),
            "Qoder CLI 未返回结果事件，消耗未知"
        );
        ensure!(stream.text_bytes > 0, "Qoder CLI 未返回可显示的正文");
        Ok::<_, anyhow::Error>(())
    };
    let result = tokio::select! {
        biased;
        _ = cancel.cancelled() => Err(anyhow::anyhow!("已取消 Qoder 请求")),
        result = tokio::time::timeout(RUN_TIMEOUT, operation) => {
            result.unwrap_or_else(|_| Err(anyhow::anyhow!("Qoder 请求超时")))
        }
    };
    drop(job);
    let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
    let usage = stream.result.unwrap_or_else(|| Usage {
        currency: Some("credits".into()),
        ..Usage::default()
    });
    result
        .map(|_| usage.clone())
        .map_err(|error| request_failure(error.to_string(), usage))
}

fn strip_terminal(output: &str) -> String {
    static ESCAPES: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[()][A-Za-z])")
            .expect("terminal escapes pattern")
    });
    ESCAPES.replace_all(output, "").into_owned()
}

fn parse_usage(output: &str) -> Option<UsageReading> {
    static PLAN: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(r"(?i)\bQoder(?: CLI)? Plan\s*[:│|]?\s*([^\r\n│|]+)").unwrap()
    });
    static CREDITS: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(r"(?i)(Plan Credits Used|Add-on Credits Used)[\s:│|]*([0-9][0-9,.]*)\s*/\s*([0-9][0-9,.]*)").unwrap()
    });
    let output = strip_terminal(output);
    let plan = PLAN
        .captures_iter(&output)
        .last()
        .and_then(|capture| capture.get(1))
        .map(|text| text.as_str().trim().to_owned());
    let mut plan_credits = None;
    let mut addon_credits = None;
    for capture in CREDITS.captures_iter(&output) {
        let parse = |index: usize| nonnegative(capture[index].replace(',', "").parse().ok());
        let pair = parse(2).zip(parse(3));
        if capture[1].eq_ignore_ascii_case("Plan Credits Used") {
            plan_credits = pair;
        } else {
            addon_credits = pair;
        }
    }
    if plan_credits.is_none() && addon_credits.is_none() {
        return None;
    }
    let mut raw = Vec::new();
    if let Some(plan) = &plan {
        raw.push(format!("Qoder Plan: {plan}"));
    }
    for (label, values) in [
        ("Plan Credits Used", plan_credits),
        ("Add-on Credits Used", addon_credits),
    ] {
        if let Some((used, total)) = values {
            raw.push(format!("{label}: {used}/{total}"));
        }
    }
    Some(UsageReading {
        source: "qoderCli".into(),
        timestamp: chrono::Utc::now().to_rfc3339(),
        raw: raw.join("\n"),
        plan,
        plan_used: plan_credits.map(|(used, _)| used),
        plan_total: plan_credits.map(|(_, total)| total),
        add_on_used: addon_credits.map(|(used, _)| used),
        add_on_total: addon_credits.map(|(_, total)| total),
        ..UsageReading::default()
    })
}

fn parse_model_usage(value: &Value) -> HashMap<String, ModelUsage> {
    value
        .get("modelUsage")
        .or_else(|| value.get("model_usage"))
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
        .filter(|(model, _)| valid_model(model))
        .map(|(model, usage)| {
            (
                model.clone(),
                ModelUsage {
                    credits: nonnegative(usage["credits"].as_f64()),
                    original_credits: nonnegative(usage["original_credits"].as_f64()),
                    input_tokens: usage["inputTokens"]
                        .as_u64()
                        .or_else(|| usage["input_tokens"].as_u64()),
                    output_tokens: usage["outputTokens"]
                        .as_u64()
                        .or_else(|| usage["output_tokens"].as_u64()),
                },
            )
        })
        .collect()
}

#[cfg(windows)]
pub(super) fn usage_in_pty(config: &ProviderConfig, workdir: &Path) -> Result<UsageReading> {
    use portable_pty::{native_pty_system, CommandBuilder, PtySize};
    use std::io::{Read, Write};
    use std::sync::mpsc;

    let cwd = std::path::absolute(workdir)?;
    ensure!(
        std::fs::read_dir(&cwd)?.next().is_none(),
        "Qoder 额度读取需要私有空目录"
    );
    let mcp = empty_mcp_config(&cwd)?;
    let mut spec = CommandSpec::new(config, &cwd)?;
    spec.isolate(&mcp);
    let pair = native_pty_system()
        .openpty(PtySize {
            rows: 35,
            cols: 120,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|_| anyhow::anyhow!("Windows 终端启动失败，请手动录入额度"))?;
    let mut cmd = CommandBuilder::new(&spec.program);
    cmd.cwd(&spec.cwd);
    for arg in spec
        .script
        .iter()
        .map(|entry| entry.as_os_str())
        .chain(spec.args.iter().map(OsString::as_os_str))
    {
        cmd.arg(arg);
    }
    cmd.env_remove("NODE_OPTIONS");
    let job = ProcessJob::new()?;
    let mut child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|_| anyhow::anyhow!("无法启动 Qoder 交互模式，请手动录入额度"))?;
    if let Err(error) = job.attach(child.as_raw_handle()) {
        let _ = child.kill();
        return Err(error);
    }
    drop(pair.slave);
    let mut reader = pair.master.try_clone_reader()?;
    let mut writer = pair.master.take_writer()?;
    let (tx, rx) = mpsc::sync_channel(12);
    std::thread::spawn(move || {
        let mut buffer = [0u8; 4096];
        while let Ok(count) = reader.read(&mut buffer) {
            if count == 0 || tx.send(buffer[..count].to_vec()).is_err() {
                break;
            }
        }
    });
    let deadline = Instant::now() + Duration::from_secs(15);
    let mut boot = Vec::new();
    let mut report = Vec::new();
    let mut sent = false;
    let mut last_output = Instant::now();
    while Instant::now() < deadline {
        match rx.recv_timeout(Duration::from_millis(150)) {
            Ok(chunk) => {
                let buffer = if sent { &mut report } else { &mut boot };
                ensure!(
                    buffer.len() + chunk.len() < 256 * 1024,
                    "Qoder 终端输出异常，请手动录入额度"
                );
                buffer.extend_from_slice(&chunk);
                last_output = Instant::now();
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
            Err(mpsc::RecvTimeoutError::Timeout) => {}
        }
        if !sent {
            let ready = strip_terminal(&String::from_utf8_lossy(&boot)).to_ascii_lowercase();
            if ready.contains("for shortcuts")
                || ready.contains("type a message")
                || (ready.contains("qoder") && ready.contains("/help"))
            {
                writer.write_all(b"/usage\r")?;
                writer.flush()?;
                sent = true;
            }
        } else if last_output.elapsed() >= Duration::from_millis(350) {
            if let Some(usage) = parse_usage(&String::from_utf8_lossy(&report)) {
                return Ok(usage);
            }
        }
    }
    parse_usage(&String::from_utf8_lossy(&report)).ok_or_else(|| {
        anyhow::anyhow!("未从 Qoder /usage 读到实际额度，请查看 CLI 登录状态或手动录入")
    })
}

pub(super) async fn read_usage(config: &ProviderConfig, workdir: &Path) -> Result<UsageReading> {
    let response = control_query(
        config,
        workdir,
        "daemon.get_usage_info",
        serde_json::json!({}),
    )
    .await?;
    parse_control_usage(&response)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn structured_quota_preserves_remaining_and_does_not_invent_account_quota() {
        let reading = parse_control_usage(&json!({"usage":{"userType":"test","userQuota":{"total":0,"used":0,"remaining":0},"addOnQuota":{"total":100,"used":25,"remaining":75}}})).unwrap();
        assert_eq!(reading.plan_remaining, Some(0.0));
        assert_eq!(reading.add_on_remaining, Some(75.0));
        assert!(parse_control_usage(&json!({"session":{"total_credits":3.0}})).is_err());
    }

    #[test]
    fn live_models_and_result_usage_keep_names_factors_and_cumulative_scope_separate() {
        let models = parse_model_details(
            &json!({"models":[{"value":"kmodel_latest","displayName":"Kimi-K3.1-Pro","priceFactor":1.0},{"value":"qmodel_latest","displayName":"Qwen4-Max","priceFactor":0.4},{"value":"disabled","isEnabled":false}]}),
        );
        assert_eq!(models.len(), 2);
        assert_eq!(models[1].credit_multiplier, Some(0.4));
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        let mut stream = QoderStream::default();
        for _ in 0..2 {
            stream.line(json!({"type":"result","result":"ok","total_credits":0.37,"modelUsage":{"kmodel_latest":{"credits":0.37,"inputTokens":41,"outputTokens":9}},"usage":{"input_tokens":41,"output_tokens":9,"cache_creation_input_tokens":5}}), &tx).unwrap();
        }
        let usage = stream.result.unwrap();
        assert_eq!(usage.credits, Some(0.37));
        assert_eq!(usage.model_usage["kmodel_latest"].input_tokens, Some(41));
        assert_eq!(usage.cache_miss_tokens, None, "缓存写入不等于缓存未命中");
    }

    #[cfg(windows)]
    #[test]
    fn cli_uses_regular_disk_paths_for_node_processes() {
        let original = Path::new(r"\\?\D:\资料\qoder-work\isolated");
        let converted = cli_path(original);
        assert_eq!(converted, PathBuf::from(r"D:\资料\qoder-work\isolated"));
        assert_eq!(cli_path(&converted), converted);
    }

    #[test]
    fn partial_text_ignores_thinking_and_skips_completed_message_duplicate() {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let mut parser = QoderStream::default();
        for packet in [
            json!({"type":"stream_event","event":{"type":"message_start"}}),
            json!({"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"私有推理"}}}),
            json!({"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"讲"}}}),
            json!({"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"解"}}}),
            json!({"type":"assistant","message":{"content":[{"type":"text","text":"讲解"}]}}),
            json!({"type":"result","subtype":"success","result":"讲解","total_credits":0.01}),
        ] {
            parser.line(packet, &tx).unwrap();
        }
        assert!(matches!(rx.try_recv(), Ok(ProviderEvent::Text(text)) if text == "讲"));
        assert!(matches!(rx.try_recv(), Ok(ProviderEvent::Text(text)) if text == "解"));
        assert!(rx.try_recv().is_err());
        assert_eq!(parser.result.unwrap().credits, Some(0.01));
    }

    #[test]
    fn qoder_stream_filters_thinking_and_duplicate_result() {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let mut parser = QoderStream::default();
        parser
            .line(
                json!({"type":"system","subtype":"init","tools":["mcp_call"]}),
                &tx,
            )
            .unwrap();
        parser
            .line(
                json!({"type":"assistant","message":{"content":[
                    {"type":"thinking","thinking":"私有推理"},
                    {"type":"text","text":"讲解"}
                ]}}),
                &tx,
            )
            .unwrap();
        parser.line(json!({"type":"result","subtype":"success","result":"讲解","total_credits":0.0416,"duration_ms":4700}), &tx).unwrap();
        assert_eq!(parser.result.unwrap().credits, Some(0.0416));
        assert!(matches!(rx.try_recv(), Ok(ProviderEvent::Status(_))));
        assert!(matches!(rx.try_recv(), Ok(ProviderEvent::Text(text)) if text == "讲解"));
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn usage_requires_observed_credit_values_and_drops_terminal_noise() {
        assert!(parse_usage("Qoder Plan: Free").is_none());
        let usage = parse_usage(
            "\x1b[2JQoder Plan: Free\r\nPlan Credits Used: 0/0\r\nAdd-on Credits Used: 30/400",
        )
        .unwrap();
        assert_eq!(usage.plan.as_deref(), Some("Free"));
        assert_eq!(usage.plan_used, Some(0.0));
        assert_eq!(usage.add_on_total, Some(400.0));
        assert!(!usage.raw.contains('\x1b'));
    }

    #[test]
    fn work_dir_drop_removes_worker_files_and_only_known_files() {
        let parent = tempfile::tempdir().unwrap();
        let path = {
            let dir = WorkDir::new(parent.path()).unwrap();
            for name in ["code-reader-mcp.json", "worker.mjs", "workbuddy-core.mjs"] {
                std::fs::write(dir.0.join(name), "fixture").unwrap();
            }
            dir.0.clone()
        };
        assert!(!path.exists(), "已知工作文件清理后目录应被删除");

        // 未知内容不能被清理，目录也因此保留。
        let remaining = {
            let dir = WorkDir::new(parent.path()).unwrap();
            std::fs::write(dir.0.join("worker.mjs"), "fixture").unwrap();
            std::fs::write(dir.0.join("unknown.txt"), "keep").unwrap();
            dir.0.clone()
        };
        assert!(!remaining.join("worker.mjs").exists());
        assert_eq!(
            std::fs::read_to_string(remaining.join("unknown.txt")).unwrap(),
            "keep"
        );
        std::fs::remove_dir_all(&remaining).unwrap();
    }

    #[test]
    fn long_generations_can_wait_ten_minutes() {
        assert_eq!(RUN_TIMEOUT, Duration::from_secs(600));
    }
}
