use super::{ApiProtocol, ProviderEvent, Usage, MAX_FRAME_BYTES, MAX_MODEL_OUTPUT_BYTES};
use anyhow::{bail, ensure, Result};
use futures_util::StreamExt;
use reqwest::{Client, RequestBuilder, StatusCode};
use serde_json::Value;
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        OnceLock,
    },
    time::Duration,
};
use tokio::sync::mpsc::UnboundedSender;
use tokio_util::sync::CancellationToken;

// 高强度思考可使用更长输出；旧两分钟超时会在正文出现前终止正常的长请求。
const REQUEST_TIMEOUT: Duration = Duration::from_secs(600);

pub(super) fn client() -> Result<&'static Client> {
    static CLIENT: OnceLock<std::result::Result<Client, reqwest::Error>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            Client::builder()
                .https_only(true)
                .redirect(reqwest::redirect::Policy::none())
                .retry(reqwest::retry::never())
                .connect_timeout(Duration::from_secs(8))
                .build()
        })
        .as_ref()
        .map_err(|_| anyhow::anyhow!("无法初始化模型 HTTPS 客户端"))
}

/// 流式请求失败时的计费确定性：发送前失败的请求没有送达上游，不计入“可能已扣费”。
#[derive(Debug)]
pub(super) struct StreamFailure {
    pub message: String,
    pub possibly_billed: bool,
}

impl StreamFailure {
    fn not_sent(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            possibly_billed: false,
        }
    }

    fn billed(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            possibly_billed: true,
        }
    }
}

impl std::fmt::Display for StreamFailure {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for StreamFailure {}

pub(super) fn check_status(
    status: StatusCode,
    label: &str,
) -> std::result::Result<(), StreamFailure> {
    if status.is_success() {
        return Ok(());
    }
    let reason = match status.as_u16() {
        401 | 403 => "密钥失效或权限不足",
        402 => "余额不足",
        404 => "接口或模型未找到",
        429 => "通道限流，可重新选择通道并确认费用",
        500..=599 => "服务暂不可用，可重新选择通道并确认费用",
        300..=399 => "接口返回重定向，密钥未转发",
        _ => "请求被拒绝",
    };
    // 非 2xx 表示上游明确拒绝，没有进入生成计费。
    Err(StreamFailure::not_sent(format!(
        "{label} HTTP {}，{reason}",
        status.as_u16()
    )))
}

/// 发送阶段失败：连接/构造错误尚未送达上游；其他发送中断保守按可能已扣费处理。
fn send_failure(label: &str, error: &reqwest::Error) -> StreamFailure {
    if error.is_connect() || error.is_builder() {
        StreamFailure::not_sent(format!("无法连接 {label}"))
    } else {
        StreamFailure::billed(format!("无法连接 {label}"))
    }
}

fn cancel_failure(label: &str, started: bool) -> StreamFailure {
    StreamFailure {
        message: format!("已取消 {label} 请求"),
        // 只有 send() 开始轮询后才可能已经把请求交给上游；发送前取消仍是未发送。
        possibly_billed: started,
    }
}

/// 已收到响应后的读取、SSE 解析、无效 JSON、提前断开与空正文都按可能已扣费处理。
fn body_failure(error: anyhow::Error) -> StreamFailure {
    StreamFailure::billed(error.to_string())
}

pub(super) async fn read_stream(
    request: RequestBuilder,
    decoder: &mut Sse,
    cancel: CancellationToken,
    tx: &UnboundedSender<ProviderEvent>,
) -> std::result::Result<(), StreamFailure> {
    let label = decoder.label;
    let started = AtomicBool::new(false);
    let operation = async {
        let sending = request
            .header(reqwest::header::ACCEPT, "text/event-stream")
            .send();
        // 操作被轮询即已开始发送；之后再取消只能保守地按可能已扣费处理。
        started.store(true, Ordering::SeqCst);
        let response = sending
            .await
            .map_err(|error| send_failure(label, &error))?;
        check_status(response.status(), label)?;
        let mut stream = response.bytes_stream();
        while let Some(bytes) = stream.next().await {
            let bytes =
                bytes.map_err(|_| body_failure(anyhow::anyhow!("{label} 响应流读取失败")))?;
            decoder.push(&bytes, tx).map_err(body_failure)?;
            if decoder.done {
                break;
            }
        }
        decoder.finish(tx).map_err(body_failure)
    };
    tokio::select! {
        biased;
        _ = cancel.cancelled() => Err(cancel_failure(label, started.load(Ordering::SeqCst))),
        result = tokio::time::timeout(REQUEST_TIMEOUT, operation) => {
            result.unwrap_or_else(|_| Err(StreamFailure::billed(format!("{label} 请求超时"))))
        }
    }
}

pub(super) struct Sse {
    protocol: ApiProtocol,
    label: &'static str,
    remainder: Vec<u8>,
    data: Vec<u8>,
    event_error: bool,
    skip_lf: bool,
    done: bool,
    text_bytes: usize,
    pub usage: Usage,
    anthropic_uncached: Option<u64>,
    pub cache_write_tokens: Option<u64>,
    /// 上游给出的结束原因。只用来区分“输出长度额度耗尽/上下文超限/正常结束”，
    /// 不改变何时算结束（仍以 [DONE]、message_stop、response.completed 为准）。
    stop: StopReason,
    /// 是否出现过推理/思考增量。只记一个布尔：推理文本既不保存、不进入 usage，也不会被组装成正文。
    saw_reasoning: bool,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
enum StopReason {
    /// 上游没有给出结束原因（部分兼容网关会省略）
    #[default]
    Unknown,
    Normal,
    /// 输出长度额度耗尽：Chat 的 finish_reason=length、Responses 的 max_output_tokens、Anthropic 的 max_tokens。
    OutputLimit,
    /// 输入超过模型上下文窗口（Anthropic 的 model_context_window_exceeded）。
    ContextLimit,
}

impl Sse {
    pub fn new(protocol: ApiProtocol, label: &'static str) -> Self {
        Self {
            protocol,
            label,
            remainder: Vec::new(),
            data: Vec::new(),
            event_error: false,
            skip_lf: false,
            done: false,
            text_bytes: 0,
            usage: Usage::default(),
            anthropic_uncached: None,
            cache_write_tokens: None,
            stop: StopReason::Unknown,
            saw_reasoning: false,
        }
    }

    pub fn push(&mut self, bytes: &[u8], tx: &UnboundedSender<ProviderEvent>) -> Result<()> {
        // 按字节保留不完整行，UTF-8 字符可能被 HTTP 切在两个块里。
        for &byte in bytes {
            if self.done {
                break;
            }
            if self.skip_lf {
                self.skip_lf = false;
                if byte == b'\n' {
                    continue;
                }
            }
            if matches!(byte, b'\r' | b'\n') {
                self.skip_lf = byte == b'\r';
                self.accept_line(tx)?;
            } else {
                ensure!(self.remainder.len() < MAX_FRAME_BYTES, "SSE 行超过大小限制");
                self.remainder.push(byte);
            }
        }
        Ok(())
    }

    fn accept_line(&mut self, tx: &UnboundedSender<ProviderEvent>) -> Result<()> {
        let line = std::mem::take(&mut self.remainder);
        let line = line.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&line);
        if line.is_empty() {
            return self.dispatch(tx);
        }
        if let Some(value) = line.strip_prefix(b"data:") {
            let value = value.strip_prefix(b" ").unwrap_or(value);
            ensure!(
                self.data.len() + value.len() < MAX_FRAME_BYTES,
                "SSE 事件超过大小限制"
            );
            if !self.data.is_empty() {
                self.data.push(b'\n');
            }
            self.data.extend_from_slice(value);
        } else if let Some(name) = line.strip_prefix(b"event:") {
            self.event_error = name.trim_ascii() == b"error";
        }
        Ok(())
    }

    fn dispatch(&mut self, tx: &UnboundedSender<ProviderEvent>) -> Result<()> {
        ensure!(
            !std::mem::take(&mut self.event_error),
            "{} 返回了流式错误",
            self.label
        );
        if self.data.is_empty() {
            return Ok(());
        }
        let data = std::mem::take(&mut self.data);
        if self.protocol == ApiProtocol::ChatCompletions && data.trim_ascii() == b"[DONE]" {
            self.done = true;
            return Ok(());
        }
        let payload: Value = serde_json::from_slice(&data)
            .map_err(|_| anyhow::anyhow!("{} 返回了无效的 SSE JSON", self.label))?;
        ensure!(
            payload.get("error").is_none_or(Value::is_null),
            "{} 返回了生成错误",
            self.label
        );
        match self.protocol {
            ApiProtocol::ChatCompletions => self.chat_completions(&payload, tx),
            ApiProtocol::Responses => self.responses(&payload, tx),
            ApiProtocol::Anthropic => self.anthropic(&payload, tx),
        }
    }

    fn chat_completions(
        &mut self,
        value: &Value,
        tx: &UnboundedSender<ProviderEvent>,
    ) -> Result<()> {
        if let Some(usage) = value.get("usage").filter(|usage| usage.is_object()) {
            self.usage.input_tokens = token(usage, "prompt_tokens");
            self.usage.output_tokens = token(usage, "completion_tokens");
            self.usage.cache_hit_tokens = token(usage, "prompt_cache_hit_tokens")
                .or_else(|| count(usage, "/prompt_tokens_details/cached_tokens"));
            self.usage.cache_miss_tokens = token(usage, "prompt_cache_miss_tokens")
                .or_else(|| subtract(self.usage.input_tokens, self.usage.cache_hit_tokens));
            self.cache_write_tokens = count(usage, "/prompt_tokens_details/cache_write_tokens");
        }
        self.emit(string(value, "/choices/0/delta/content"), tx)?;
        self.saw_reasoning |= ["/choices/0/delta/reasoning_content", "/choices/0/delta/reasoning"]
            .into_iter()
            .any(|pointer| string(value, pointer).is_some_and(|text| !text.is_empty()));
        match string(value, "/choices/0/finish_reason") {
            Some("length") => {
                self.stop = StopReason::OutputLimit;
                length_status(tx);
            }
            Some("stop") => self.stop = StopReason::Normal,
            Some(
                "content_filter" | "tool_calls" | "function_call" | "insufficient_system_resource",
            ) => {
                bail!("{} 未能完成文本讲解", self.label);
            }
            _ => {}
        }
        Ok(())
    }

    fn responses(&mut self, value: &Value, tx: &UnboundedSender<ProviderEvent>) -> Result<()> {
        match string(value, "/type") {
            Some("response.output_text.delta") => self.emit(string(value, "/delta"), tx)?,
            // 推理增量同样占用输出长度额度；只记标志，不保存也不转发其正文。
            Some("response.reasoning_text.delta" | "response.reasoning_summary_text.delta") => {
                self.saw_reasoning = true;
            }
            Some("response.completed" | "response.incomplete" | "response.failed") => {
                if let Some(usage) = value.pointer("/response/usage") {
                    self.usage.input_tokens = token(usage, "input_tokens");
                    self.usage.output_tokens = token(usage, "output_tokens");
                    self.usage.cache_hit_tokens =
                        count(usage, "/input_tokens_details/cached_tokens");
                    self.usage.cache_miss_tokens =
                        subtract(self.usage.input_tokens, self.usage.cache_hit_tokens);
                    self.cache_write_tokens =
                        count(usage, "/input_tokens_details/cache_write_tokens");
                }
                match string(value, "/type") {
                    Some("response.completed") => {
                        self.stop = StopReason::Normal;
                        self.done = true;
                    }
                    Some("response.incomplete")
                        if string(value, "/response/incomplete_details/reason")
                            == Some("max_output_tokens") =>
                    {
                        self.stop = StopReason::OutputLimit;
                        length_status(tx);
                        self.done = true;
                    }
                    _ => bail!("Responses API 未能完成文本讲解"),
                }
            }
            Some("error") => bail!("Responses API 返回了流式错误"),
            _ => {}
        }
        Ok(())
    }

    fn anthropic(&mut self, value: &Value, tx: &UnboundedSender<ProviderEvent>) -> Result<()> {
        if let Some(usage) = value
            .pointer("/message/usage")
            .or_else(|| value.get("usage"))
        {
            self.anthropic_uncached = token(usage, "input_tokens").or(self.anthropic_uncached);
            self.cache_write_tokens =
                token(usage, "cache_creation_input_tokens").or(self.cache_write_tokens);
            self.usage.cache_hit_tokens =
                token(usage, "cache_read_input_tokens").or(self.usage.cache_hit_tokens);
            self.usage.output_tokens = token(usage, "output_tokens").or(self.usage.output_tokens);
            // Anthropic 的 input_tokens 不含缓存读写，累计量需要另外相加。
            self.usage.input_tokens = self.anthropic_uncached.and_then(|input| {
                input
                    .checked_add(self.cache_write_tokens.unwrap_or(0))?
                    .checked_add(self.usage.cache_hit_tokens.unwrap_or(0))
            });
            self.usage.cache_miss_tokens = self.usage.cache_hit_tokens.and_then(|_| {
                self.anthropic_uncached?
                    .checked_add(self.cache_write_tokens.unwrap_or(0))
            });
        }
        match string(value, "/type") {
            Some("content_block_start") => match string(value, "/content_block/type") {
                Some("text") => self.emit(string(value, "/content_block/text"), tx)?,
                // thinking 块同样消耗输出长度额度；只记标志，不保存也不转发块内容。
                Some("thinking" | "redacted_thinking") => self.saw_reasoning = true,
                _ => {}
            },
            Some("content_block_delta") => match string(value, "/delta/type") {
                Some("text_delta") => self.emit(string(value, "/delta/text"), tx)?,
                Some("thinking_delta" | "signature_delta") => self.saw_reasoning = true,
                _ => {}
            },
            Some("message_delta") => match string(value, "/delta/stop_reason") {
                Some("max_tokens") => {
                    self.stop = StopReason::OutputLimit;
                    length_status(tx);
                }
                Some("model_context_window_exceeded") => {
                    self.stop = StopReason::ContextLimit;
                    context_status(tx);
                }
                Some("end_turn" | "stop_sequence") => self.stop = StopReason::Normal,
                Some("refusal" | "tool_use" | "pause_turn") => bail!("Anthropic 未能完成文本讲解"),
                _ => {}
            },
            Some("message_stop") => self.done = true,
            Some("error") => bail!("Anthropic 返回了流式错误"),
            _ => {}
        }
        Ok(())
    }

    fn emit(&mut self, text: Option<&str>, tx: &UnboundedSender<ProviderEvent>) -> Result<()> {
        if let Some(text) = text.filter(|text| !text.is_empty()) {
            self.text_bytes += text.len();
            ensure!(
                self.text_bytes <= MAX_MODEL_OUTPUT_BYTES,
                "{} 正文超过大小限制",
                self.label
            );
            tx.send(ProviderEvent::Text(text.to_owned()))
                .map_err(|_| anyhow::anyhow!("接收方已关闭"))?;
        }
        Ok(())
    }

    pub fn finish(&mut self, tx: &UnboundedSender<ProviderEvent>) -> Result<()> {
        if !self.done {
            if !self.remainder.is_empty() {
                self.accept_line(tx)?;
            }
            self.dispatch(tx)?;
        }
        ensure!(self.done, "{} 流在结束标记前断开", self.label);
        if self.text_bytes == 0 {
            bail!("{}", self.empty_body_message());
        }
        Ok(())
    }

    /// 结束却没有正文时按结束原因给可照做的提示。
    /// 只用“是否出现过推理”这一个布尔区分原因；推理原文从不保存，也不会被当成正文。
    fn empty_body_message(&self) -> String {
        let label = self.label;
        match (self.stop, self.saw_reasoning) {
            (StopReason::OutputLimit, true) => format!(
                "{label} 把输出长度额度用在了思考上：达到输出上限时没有任何正文。请调高最大输出（maxOutputTokens），或在管理器降低思考强度、缩小选区后重试；思考内容不会作为回答显示。"
            ),
            (StopReason::OutputLimit, false) => format!(
                "{label} 达到输出上限但没有返回正文。请调高最大输出（maxOutputTokens）后重试，或改用其他模型。"
            ),
            (StopReason::ContextLimit, _) => format!(
                "{label} 的输入超出模型上下文窗口，没有返回正文。请缩小选区，或减少携带的对话与记忆后重试。"
            ),
            (StopReason::Normal, true) => format!(
                "{label} 正常结束，但只返回了思考内容，没有正文；思考内容不会作为回答显示。请在管理器关闭或降低思考强度，或把问题拆小后重试。"
            ),
            (StopReason::Normal, false) => format!(
                "{label} 正常结束，但没有返回任何文本内容。请换用其他模型或稍后重试。"
            ),
            (StopReason::Unknown, true) => format!(
                "{label} 没有给出结束原因，且只返回了思考内容，没有正文。请调高最大输出（maxOutputTokens）或改用其他模型后重试；思考内容不会作为回答显示。"
            ),
            (StopReason::Unknown, false) => format!(
                "{label} 没有给出结束原因，也没有返回任何文本内容。请换用其他模型或稍后重试。"
            ),
        }
    }
}

fn token(value: &Value, name: &str) -> Option<u64> {
    value.get(name).and_then(Value::as_u64)
}

fn count(value: &Value, pointer: &str) -> Option<u64> {
    value.pointer(pointer).and_then(Value::as_u64)
}

fn string<'a>(value: &'a Value, pointer: &str) -> Option<&'a str> {
    value.pointer(pointer).and_then(Value::as_str)
}

fn subtract(total: Option<u64>, hit: Option<u64>) -> Option<u64> {
    total?.checked_sub(hit?)
}

fn length_status(tx: &UnboundedSender<ProviderEvent>) {
    let _ = tx.send(ProviderEvent::Status(
        "达到最大输出限制，回答可能不完整".into(),
    ));
}

/// 上下文窗口溢出与“输出长度额度耗尽”不是一回事，提示不能共用同一句。
fn context_status(tx: &UnboundedSender<ProviderEvent>) {
    let _ = tx.send(ProviderEvent::Status(
        "输入超出模型上下文窗口，回答可能不完整".into(),
    ));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn decode(protocol: ApiProtocol, fixture: &str) -> (Sse, String) {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let mut decoder = Sse::new(protocol, "fixture");
        for chunk in fixture.as_bytes().chunks(3) {
            decoder.push(chunk, &tx).unwrap();
        }
        decoder.finish(&tx).unwrap();
        let mut visible = String::new();
        while let Ok(event) = rx.try_recv() {
            if let ProviderEvent::Text(text) = event {
                visible.push_str(&text);
            }
        }
        (decoder, visible)
    }

    #[test]
    fn chat_usage_keeps_cache_unknown_when_omitted() {
        let (decoder, visible) = decode(
            ApiProtocol::ChatCompletions,
            concat!(
            "data: {\"choices\":[{\"delta\":{\"content\":\"正文\"}}]}\n\n",
            "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":30,\"completion_tokens\":4}}\n\n",
            "data: [DONE]"
        ),
        );
        assert_eq!(visible, "正文");
        assert_eq!(decoder.usage.input_tokens, Some(30));
        assert_eq!(decoder.usage.output_tokens, Some(4));
        assert_eq!(decoder.usage.cache_hit_tokens, None);
        assert_eq!(decoder.usage.cache_miss_tokens, None);
    }

    #[test]
    fn responses_uses_only_text_delta_and_terminal_usage() {
        let (decoder, visible) = decode(ApiProtocol::Responses, concat!(
            "event: response.reasoning_text.delta\r\ndata: {\"type\":\"response.reasoning_text.delta\",\"delta\":\"hidden\"}\r\n\r\n",
            "data: {\"type\":\"response.output_text.delta\",\"delta\":\"正文\"}\r\n\r\n",
            "data: {\"type\":\"response.output_text.done\",\"text\":\"正文\"}\r\n\r\n",
            "data: {\"type\":\"response.completed\",\"response\":{\"usage\":{\"input_tokens\":30,\"output_tokens\":4,\"input_tokens_details\":{\"cached_tokens\":12}}}}\r\n\r\n"
        ));
        assert_eq!(visible, "正文");
        assert_eq!(decoder.usage.input_tokens, Some(30));
        assert_eq!(decoder.usage.output_tokens, Some(4));
        assert_eq!(decoder.usage.cache_hit_tokens, Some(12));
        assert_eq!(decoder.usage.cache_miss_tokens, Some(18));
    }

    #[test]
    fn anthropic_merges_usage_and_filters_nontext() {
        let (decoder, visible) = decode(ApiProtocol::Anthropic, concat!(
            "data: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":5,\"cache_creation_input_tokens\":6,\"cache_read_input_tokens\":12,\"output_tokens\":1}}}\n\n",
            "data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"hidden\"}}\n\n",
            "data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"承接\"}}\n\n",
            "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":8}}\n\n",
            "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n"
        ));
        assert_eq!(visible, "承接");
        assert_eq!(decoder.usage.input_tokens, Some(23));
        assert_eq!(decoder.usage.output_tokens, Some(8));
        assert_eq!(decoder.usage.cache_hit_tokens, Some(12));
        assert_eq!(decoder.usage.cache_miss_tokens, Some(11));
        assert_eq!(decoder.cache_write_tokens, Some(6));
    }

    #[test]
    fn premature_eof_and_error_events_do_not_complete_a_request() {
        let (tx, _) = tokio::sync::mpsc::unbounded_channel();
        let mut decoder = Sse::new(ApiProtocol::Responses, "fixture");
        assert!(decoder.finish(&tx).is_err());
        assert!(decoder
            .push(
                b"event: error\ndata: {\"type\":\"error\",\"message\":\"private\"}\n\n",
                &tx
            )
            .unwrap_err()
            .to_string()
            .find("private")
            .is_none());
    }

    /// 按 3 字节切块推送整段流，返回（解码器、可见正文、状态消息、结束错误）。
    fn finish_fixture(
        protocol: ApiProtocol,
        fixture: &str,
    ) -> (Sse, String, Vec<String>, Option<String>) {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let mut decoder = Sse::new(protocol, "DeepSeek");
        for chunk in fixture.as_bytes().chunks(3) {
            decoder.push(chunk, &tx).unwrap();
        }
        let error = decoder.finish(&tx).err().map(|error| error.to_string());
        let (mut visible, mut statuses) = (String::new(), Vec::new());
        while let Ok(event) = rx.try_recv() {
            match event {
                ProviderEvent::Text(text) => visible.push_str(&text),
                ProviderEvent::Status(status) => statuses.push(status),
            }
        }
        (decoder, visible, statuses, error)
    }

    #[test]
    fn reasoning_only_reply_hits_output_limit_and_never_exposes_reasoning() {
        // 官方 thinking 默认开启：推理占满输出长度额度、finish_reason=length、正文为空。
        let (decoder, visible, statuses, error) = finish_fixture(
            ApiProtocol::ChatCompletions,
            concat!(
                "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"私密推理\"}}]}\n\n",
                "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"length\"}]}\n\n",
                "data: [DONE]"
            ),
        );
        assert_eq!(visible, "");
        let message = error.expect("正文为空必须报错");
        assert!(message.contains("输出长度额度"), "{message}");
        assert!(message.contains("maxOutputTokens"), "{message}");
        assert!(!message.contains("私密推理"), "{message}");
        assert!(!message.contains("没有返回可显示的正文"), "{message}");
        assert!(statuses.iter().any(|status| status.contains("达到最大输出限制")));
        assert_eq!(decoder.usage.output_tokens, None);
    }

    #[test]
    fn truncated_reply_with_visible_text_still_completes_and_is_flagged() {
        // 已有正文时达到上限只提示可能不完整，仍按成功结算。
        let (decoder, visible, statuses, error) = finish_fixture(
            ApiProtocol::ChatCompletions,
            concat!(
                "data: {\"choices\":[{\"delta\":{\"content\":\"前半段\"}}]}\n\n",
                "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"length\"}],\"usage\":{\"prompt_tokens\":9,\"completion_tokens\":4}}\n\n",
                "data: [DONE]"
            ),
        );
        assert!(error.is_none(), "{error:?}");
        assert_eq!(visible, "前半段");
        assert!(statuses.iter().any(|status| status.contains("达到最大输出限制")));
        assert_eq!(decoder.usage.input_tokens, Some(9));
        assert_eq!(decoder.usage.output_tokens, Some(4));
    }

    #[test]
    fn empty_reply_after_normal_finish_is_not_blamed_on_thinking() {
        let (_, visible, _, error) = finish_fixture(
            ApiProtocol::ChatCompletions,
            concat!(
                "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
                "data: [DONE]"
            ),
        );
        assert_eq!(visible, "");
        let message = error.expect("空回应必须报错");
        assert!(message.contains("正常结束"), "{message}");
        assert!(message.contains("没有返回任何文本"), "{message}");
        assert!(!message.contains("思考"), "{message}");
        assert!(!message.contains("输出上限"), "{message}");
    }

    #[test]
    fn responses_incomplete_max_output_tokens_reuses_the_output_limit_wording() {
        let (decoder, visible, _, error) = finish_fixture(
            ApiProtocol::Responses,
            concat!(
                "data: {\"type\":\"response.reasoning_text.delta\",\"delta\":\"私密推理\"}\n\n",
                "data: {\"type\":\"response.incomplete\",\"response\":{\"incomplete_details\":{\"reason\":\"max_output_tokens\"},\"usage\":{\"input_tokens\":7,\"output_tokens\":3}}}\n\n"
            ),
        );
        assert_eq!(visible, "");
        let message = error.expect("没有正文必须报错");
        assert!(message.contains("输出长度额度"), "{message}");
        assert!(!message.contains("私密推理"), "{message}");
        // 结算读数仍然保留，不能因为没正文就丢掉用量。
        assert_eq!(decoder.usage.input_tokens, Some(7));
        assert_eq!(decoder.usage.output_tokens, Some(3));
    }

    #[test]
    fn anthropic_thinking_only_max_tokens_reuses_the_output_limit_wording() {
        let (decoder, visible, statuses, error) = finish_fixture(
            ApiProtocol::Anthropic,
            concat!(
                "data: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":5}}}\n\n",
                "data: {\"type\":\"content_block_start\",\"content_block\":{\"type\":\"thinking\"}}\n\n",
                "data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"私密推理\"}}\n\n",
                "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"max_tokens\"},\"usage\":{\"output_tokens\":1800}}\n\n",
                "data: {\"type\":\"message_stop\"}\n\n"
            ),
        );
        assert_eq!(visible, "");
        let message = error.expect("没有正文必须报错");
        assert!(message.contains("输出长度额度"), "{message}");
        assert!(!message.contains("私密推理"), "{message}");
        assert!(statuses.iter().any(|status| status.contains("达到最大输出限制")));
        assert_eq!(decoder.usage.input_tokens, Some(5));
        assert_eq!(decoder.usage.output_tokens, Some(1800));
    }

    #[tokio::test]
    async fn non_success_status_is_not_billed() {
        let failure = check_status(StatusCode::TOO_MANY_REQUESTS, "fixture").unwrap_err();
        assert!(!failure.possibly_billed);
        assert!(failure.to_string().contains("HTTP 429"), "{failure}");
        let failure = check_status(StatusCode::BAD_GATEWAY, "fixture").unwrap_err();
        assert!(!failure.possibly_billed);
        assert!(check_status(StatusCode::OK, "fixture").is_ok());
    }

    #[tokio::test]
    async fn failures_before_sending_are_not_billed_and_later_errors_are_billed() {
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        let mut decoder = Sse::new(ApiProtocol::ChatCompletions, "fixture");
        // https_only 客户端在发送前拒绝明文地址；这条路径不产生任何网络连接。
        let request = client().unwrap().post("http://127.0.0.1:9/chat/completions");
        let failure = read_stream(request, &mut decoder, CancellationToken::new(), &tx)
            .await
            .unwrap_err();
        assert!(!failure.possibly_billed, "{}", failure.message);
        assert!(failure.to_string().contains("无法连接 fixture"), "{failure}");
        // 已开始发送后的取消保守按可能已扣费；发送前取消仍按未发送。
        assert!(cancel_failure("fixture", true).possibly_billed);
        assert!(!cancel_failure("fixture", false).possibly_billed);
        // 200 之后的 SSE 解析、提前断开、空正文都由 decoder 报错，统一按可能已扣费处理。
        assert!(body_failure(anyhow::anyhow!("SSE 解析失败")).possibly_billed);
        assert!(body_failure(anyhow::anyhow!("流在结束标记前断开")).possibly_billed);
    }

    #[tokio::test]
    async fn cancel_before_sending_is_not_billed() {
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        let mut decoder = Sse::new(ApiProtocol::ChatCompletions, "fixture");
        let cancel = CancellationToken::new();
        cancel.cancel();
        // 已取消的 token 在 biased select 中先命中，发送操作不会被轮询，也不会联网。
        let request = client()
            .unwrap()
            .post("https://api.deepseek.com/chat/completions");
        let failure = read_stream(request, &mut decoder, cancel, &tx)
            .await
            .unwrap_err();
        assert!(!failure.possibly_billed);
        assert!(
            failure.to_string().contains("已取消 fixture 请求"),
            "{failure}"
        );
    }
}
