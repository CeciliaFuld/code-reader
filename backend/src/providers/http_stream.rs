use super::{ApiProtocol, ProviderEvent, Usage, MAX_FRAME_BYTES, MAX_MODEL_OUTPUT_BYTES};
use anyhow::{bail, ensure, Result};
use futures_util::StreamExt;
use reqwest::{Client, RequestBuilder, StatusCode};
use serde_json::Value;
use std::{sync::OnceLock, time::Duration};
use tokio::sync::mpsc::UnboundedSender;
use tokio_util::sync::CancellationToken;

const REQUEST_TIMEOUT: Duration = Duration::from_secs(120);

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

pub(super) fn check_status(status: StatusCode, label: &str) -> Result<()> {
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
    bail!("{label} HTTP {}，{reason}", status.as_u16())
}

pub(super) async fn read_stream(
    request: RequestBuilder,
    decoder: &mut Sse,
    cancel: CancellationToken,
    tx: &UnboundedSender<ProviderEvent>,
) -> Result<()> {
    let label = decoder.label;
    let operation = async {
        let response = request
            .header(reqwest::header::ACCEPT, "text/event-stream")
            .send()
            .await
            .map_err(|_| anyhow::anyhow!("无法连接 {label}"))?;
        check_status(response.status(), label)?;
        let mut stream = response.bytes_stream();
        while let Some(bytes) = stream.next().await {
            let bytes = bytes.map_err(|_| anyhow::anyhow!("{label} 响应流读取失败"))?;
            decoder.push(&bytes, tx)?;
            if decoder.done {
                break;
            }
        }
        decoder.finish(tx)
    };
    tokio::select! {
        biased;
        _ = cancel.cancelled() => Err(anyhow::anyhow!("已取消 {label} 请求")),
        result = tokio::time::timeout(REQUEST_TIMEOUT, operation) => {
            result.unwrap_or_else(|_| Err(anyhow::anyhow!("{label} 请求超时")))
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
        match string(value, "/choices/0/finish_reason") {
            Some("length") => length_status(tx),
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
                    Some("response.completed") => self.done = true,
                    Some("response.incomplete")
                        if string(value, "/response/incomplete_details/reason")
                            == Some("max_output_tokens") =>
                    {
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
            Some("content_block_start") if string(value, "/content_block/type") == Some("text") => {
                self.emit(string(value, "/content_block/text"), tx)?;
            }
            Some("content_block_delta") if string(value, "/delta/type") == Some("text_delta") => {
                self.emit(string(value, "/delta/text"), tx)?;
            }
            Some("message_delta") => match string(value, "/delta/stop_reason") {
                Some("max_tokens" | "model_context_window_exceeded") => length_status(tx),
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
        ensure!(self.text_bytes > 0, "{} 没有返回可显示的正文", self.label);
        Ok(())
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
}
