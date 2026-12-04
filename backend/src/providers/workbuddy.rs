use super::{
    chat_messages, qoder, request_failure, ProviderChoice, ProviderConfig, ProviderEvent, Usage,
};
use anyhow::{ensure, Result};
use serde_json::{json, Value};
use std::{path::Path, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::Command,
    sync::mpsc::UnboundedSender,
};
use tokio_util::sync::CancellationToken;

const WORKER: &str = include_str!("../../../vendor/workbuddy/worker.mjs");
const CORE: &str = include_str!("../../../vendor/workbuddy/workbuddy-core.mjs");

pub(super) fn is_chinese_model(model: &str) -> bool {
    static FAMILIES: std::sync::LazyLock<Vec<String>> = std::sync::LazyLock::new(|| {
        serde_json::from_str(include_str!(
            "../../../profiles/workbuddy-model-families.json"
        ))
        .expect("内置模型系列列表有效")
    });
    let model = model.to_ascii_lowercase();
    FAMILIES.iter().any(|family| {
        model.strip_prefix(family.as_str()).is_some_and(|rest| {
            rest.chars()
                .next()
                .is_none_or(|c| c.is_ascii_digit() || "-_.:/".contains(c))
        })
    })
}

#[cfg(test)]
mod model_filter_tests {
    use super::*;
    #[test]
    fn only_recognized_chinese_families_are_selectable() {
        for model in [
            "deepseek-v4.1-flash",
            "qwen4-max",
            "kimi-k3.1-pro",
            "glm-5.4",
            "minimax-m4",
            "hy4flash-free",
            "step-5",
        ] {
            assert!(is_chinese_model(model), "{model}");
        }
        for model in [
            "gpt-6.2-sol",
            "gemini-4-hydrogen",
            "claude-opus",
            "grok-4.7",
            "fast-model",
            "balanced-model",
            "primary-model",
            "max-model",
            "hybrid-gpt",
            "unknown",
        ] {
            assert!(!is_chinese_model(model), "{model}");
        }
    }
}

async fn execute(
    request: Value,
    directory: &Path,
    cancel: CancellationToken,
    tx: Option<&UnboundedSender<ProviderEvent>>,
) -> Result<Value> {
    let dir = qoder::WorkDir::new(directory)?;
    std::fs::write(dir.0.join("worker.mjs"), WORKER)?;
    std::fs::write(dir.0.join("workbuddy-core.mjs"), CORE)?;
    let node = std::env::var_os("CODE_READER_NODE_PATH")
        .map(std::path::PathBuf::from)
        .or_else(|| qoder::on_path("node"))
        .ok_or_else(|| {
            anyhow::anyhow!(
                "WorkBuddy 接入需要现有 Node.js 20+，请配置 PATH 或 CODE_READER_NODE_PATH"
            )
        })?;
    let job = qoder::ProcessJob::new()?;
    let mut command = Command::new(node);
    command
        .arg(qoder::cli_path(&dir.0.join("worker.mjs")))
        .current_dir(qoder::cli_path(&dir.0))
        .env_remove("NODE_OPTIONS")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
    let mut child = qoder::spawn_managed(&mut command, &job)?;
    let mut input = child.stdin.take().expect("piped stdin");
    input.write_all(&serde_json::to_vec(&request)?).await?;
    drop(input);
    let mut reader = BufReader::new(child.stdout.take().expect("piped stdout"));
    let mut usage = Usage {
        currency: Some("credits".into()),
        ..Usage::default()
    };
    let operation = async {
        let mut result = None;
        let mut text_bytes = 0;
        loop {
            let mut line = String::new();
            let bytes = (&mut reader)
                .take(1024 * 1024 + 1)
                .read_line(&mut line)
                .await?;
            if bytes == 0 {
                break;
            }
            ensure!(bytes <= 1024 * 1024, "WorkBuddy 工作进程响应过大");
            let packet: Value = serde_json::from_str(&line)?;
            match packet["type"].as_str() {
                Some("text") => {
                    if let Some(text) = packet["text"].as_str() {
                        text_bytes += text.len();
                        ensure!(text_bytes <= 512 * 1024, "WorkBuddy 回答超过大小限制");
                        if let Some(tx) = tx {
                            let _ = tx.send(ProviderEvent::Text(text.into()));
                        }
                    }
                }
                Some("usage") => {
                    usage = serde_json::from_value(packet["data"].clone())?;
                }
                Some("result") => result = Some(packet["data"].clone()),
                Some("error") => anyhow::bail!(
                    "WorkBuddy 查询或生成未完成，请核对当前登录、地区与网络；未自动重试或换号"
                ),
                _ => {}
            }
        }
        let status = child.wait().await?;
        ensure!(
            status.success(),
            "WorkBuddy 工作进程失败，请在官方客户端核对登录状态"
        );
        let mut value = result.ok_or_else(|| anyhow::anyhow!("WorkBuddy 未返回完成记录"))?;
        value["usage"] = serde_json::to_value(&usage)?;
        Ok(value)
    };
    let limit = if request["operation"] == "generate" {
        120
    } else {
        30
    };
    let result = tokio::select! {
        biased;
        _=cancel.cancelled()=>Err(anyhow::anyhow!("请求已取消")),
        result=tokio::time::timeout(Duration::from_secs(limit), operation)=>result.unwrap_or_else(|_| Err(anyhow::anyhow!("WorkBuddy 工作进程超时，未自动重试"))),
    };
    let _ = child.start_kill();
    drop(job);
    result.map_err(|error| request_failure(error.to_string(), usage))
}

pub(super) async fn run(
    config: &ProviderConfig,
    choice: &ProviderChoice,
    prompt: &str,
    messages: &[super::ChatMessage],
    work: &Path,
    cancel: CancellationToken,
    tx: UnboundedSender<ProviderEvent>,
) -> Result<Usage> {
    let value = execute(json!({"operation":"generate","region":choice.route,"dshDataDir":config.workbuddy.dsh_data_dir,"model":choice.model,"messages":chat_messages(prompt,messages),"maxOutputTokens":config.max_output_tokens}), work, cancel, Some(&tx)).await?;
    serde_json::from_value(value["usage"].clone()).map_err(Into::into)
}

pub(super) async fn account_action(
    config: &ProviderConfig,
    data: &Path,
    operation: &str,
    region: &str,
) -> Result<Value> {
    ensure!(config.workbuddy.enabled, "WorkBuddy 连接尚未启用");
    ensure!(matches!(region, "cn" | "global"), "未知的 WorkBuddy 地区");
    ensure!(
        matches!(operation, "models" | "inspect" | "checkin" | "startup"),
        "未知的 WorkBuddy 账户操作"
    );
    if operation == "checkin" {
        ensure!(
            region == "cn",
            "国际版没有国内签到接口，不会通过聊天伪造活跃"
        );
    }
    let receipt_path = data.join("workbuddy-checkin.json");
    let date = (chrono::Utc::now() + chrono::Duration::hours(8))
        .format("%Y-%m-%d")
        .to_string();
    if operation == "startup" {
        if region != "cn" {
            return Ok(json!({"skipped":true,"reason":"该地区不提供国内签到"}));
        }
        if !config.workbuddy.auto_checkin {
            return Ok(json!({"skipped":true,"reason":"自动签到未启用"}));
        }
        let last = std::fs::read(&receipt_path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
        if last.as_ref().is_some_and(|value| value["date"] == date) {
            return Ok(json!({"skipped":true,"reason":"今天已核对过签到"}));
        }
    }
    let action = if operation == "startup" {
        "checkin"
    } else {
        operation
    };
    let mut value = execute(
        json!({"operation":action,"region":region,"dshDataDir":config.workbuddy.dsh_data_dir}),
        &data.join("workbuddy-work"),
        CancellationToken::new(),
        None,
    )
    .await?;
    // 筛选新目录；不明确厂商的 Auto/Fast/Max 等路由不会作为中国模型展示。
    if let Some(models) = value["models"].as_array_mut() {
        models.retain(|model| model["id"].as_str().is_some_and(is_chinese_model));
    }
    if value["checkin"]["todayCheckedIn"] == true && matches!(operation, "checkin" | "startup") {
        std::fs::write(
            &receipt_path,
            serde_json::to_vec_pretty(
                &json!({"date":date,"accountKey":value["accountKey"],"region":region}),
            )?,
        )?;
    }
    value
        .as_object_mut()
        .map(|object| object.remove("accountKey"));
    std::fs::write(
        data.join("workbuddy-usage.json"),
        serde_json::to_vec_pretty(&value)?,
    )?;
    Ok(value)
}
