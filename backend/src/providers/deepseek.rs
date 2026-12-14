use super::{
    deepseek_hit_price, deepseek_prices,
    http_stream::{self, Sse},
    request_failure_with, route_config, secret, settle_cost, valid_model, ApiProtocol, ChatMessage,
    ConnectionStatus, ProviderChoice, ProviderConfig, ProviderEvent, ThinkingEffort, Usage,
    MAX_FRAME_BYTES,
};
use anyhow::{ensure, Result};
use futures_util::StreamExt;
use reqwest::Url;
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeSet, HashMap},
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::mpsc::UnboundedSender;
use tokio_util::sync::CancellationToken;

const MODEL_TTL: Duration = Duration::from_secs(15 * 60);
const MODEL_TIMEOUT: Duration = Duration::from_secs(8);

pub(super) fn endpoint(route: &str, base_url: &str, resource: &str) -> Result<Url> {
    let mut url = Url::parse(base_url)
        .map_err(|_| anyhow::anyhow!("请为 DeepSeek {route} 设置 HTTPS Base URL"))?;
    ensure!(
        url.scheme() == "https"
            && url.has_host()
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none(),
        "DeepSeek Base URL 须为不含凭据、查询参数或片段的 HTTPS 地址"
    );
    if route == "official" {
        ensure!(
            url.host_str() == Some("api.deepseek.com")
                && url.port().is_none()
                && matches!(url.path().trim_end_matches('/'), "" | "/v1"),
            "DeepSeek 官方通道须使用 https://api.deepseek.com（可带 /v1）"
        );
    }
    let path = format!("{}/{resource}", url.path().trim_end_matches('/'));
    url.set_path(&path);
    Ok(url)
}

#[derive(Hash, PartialEq, Eq)]
struct ModelCacheKey {
    route: String,
    url: Url,
    credential_hash: [u8; 32],
}

type Cache = HashMap<ModelCacheKey, (Instant, Vec<String>)>;
static MODELS: LazyLock<Mutex<Cache>> = LazyLock::new(|| Mutex::new(HashMap::new()));

pub(super) fn invalidate_models(route: &str) {
    MODELS.lock().unwrap().retain(|key, _| key.route != route);
}

fn model_auth(config: &ProviderConfig, route: &str) -> Result<(ModelCacheKey, String)> {
    let settings = route_config(config, route)?;
    let url = endpoint(route, &settings.base_url, "models")?;
    let key = secret(route)?.ok_or_else(|| anyhow::anyhow!("DeepSeek {route} 尚未保存密钥"))?;
    let cache_key = ModelCacheKey {
        route: route.to_owned(),
        url,
        credential_hash: Sha256::digest(key.as_bytes()).into(),
    };
    Ok((cache_key, key))
}

#[derive(Deserialize)]
struct ListedModels {
    data: Vec<ListedModel>,
}

#[derive(Deserialize)]
struct ListedModel {
    id: String,
}

async fn request_models(cache_key: ModelCacheKey, key: &str) -> Result<Vec<String>> {
    let route = &cache_key.route;
    let response = http_stream::client()?
        .get(cache_key.url.clone())
        .bearer_auth(key)
        .timeout(MODEL_TIMEOUT)
        .send()
        .await
        .map_err(|_| anyhow::anyhow!("无法连接 DeepSeek {route} 的模型目录"))?;
    http_stream::check_status(response.status(), &format!("DeepSeek {route}"))?;
    let mut stream = response.bytes_stream();
    let mut body = Vec::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| anyhow::anyhow!("无法读完 DeepSeek {route} 的模型目录"))?;
        ensure!(
            body.len() + chunk.len() <= MAX_FRAME_BYTES,
            "DeepSeek 模型目录超过大小限制"
        );
        body.extend_from_slice(&chunk);
    }
    let data: ListedModels = serde_json::from_slice(&body)
        .map_err(|_| anyhow::anyhow!("DeepSeek {route} 未返回预期的模型目录"))?;
    let models: Vec<String> = data
        .data
        .into_iter()
        .filter_map(|model| valid_model(&model.id).then_some(model.id))
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    let mut cache = MODELS.lock().unwrap();
    cache.retain(|key, (stored, _)| key.route != cache_key.route && stored.elapsed() < MODEL_TTL);
    cache.insert(cache_key, (Instant::now(), models.clone()));
    Ok(models)
}

fn cached_models(config: &ProviderConfig, route: &str) -> Result<Vec<String>> {
    if !MODELS.lock().unwrap().keys().any(|key| key.route == route) {
        return Ok(Vec::new());
    }
    let (cache_key, _) = model_auth(config, route)?;
    Ok(MODELS
        .lock()
        .unwrap()
        .get(&cache_key)
        .filter(|(stored, _)| stored.elapsed() < MODEL_TTL)
        .map(|(_, models)| models.clone())
        .unwrap_or_default())
}

pub(super) async fn list_models(
    config: &ProviderConfig,
    route: &str,
    refresh: bool,
    saved: &[String],
) -> Result<Vec<String>> {
    if refresh {
        // 用户刷新的是各通道的真实目录；不能只重读上次测试留下的缓存。
        return Ok(test_connection(config, route).await?.models);
    }
    let cached = cached_models(config, route)?;
    Ok(if cached.is_empty() {
        saved.to_vec()
    } else {
        cached
    })
}

pub(super) async fn test_connection(
    config: &ProviderConfig,
    route: &str,
) -> Result<ConnectionStatus> {
    let (cache_key, key) = model_auth(config, route)?;
    let models = request_models(cache_key, &key).await?;
    Ok(ConnectionStatus {
        route: route.into(),
        models,
    })
}

fn request_payload(config: &ProviderConfig, choice: &ProviderChoice, prompt: &str, messages: &[ChatMessage]) -> Result<serde_json::Value> {
    let settings = route_config(config, &choice.route)?;
    // 上游默认开启 high 思考，会与正文共享 max_tokens；旧 1800 额度曾全部耗在思考中。
    // 显式使用用户的思考开关，默认直接回答，避免上游默认值悄悄改变伴读行为。
    let mut payload = json!({
        "model": choice.model,
        "messages": super::chat_messages(prompt, messages),
        "max_tokens": config.max_output_tokens,
        "thinking": {"type": if settings.thinking_effort == ThinkingEffort::None { "disabled" } else { "enabled" }},
        "reasoning_effort": settings.thinking_effort,
        "stream": true
    });
    if !settings.omit_stream_options {
        payload["stream_options"] = json!({"include_usage": true});
    }
    Ok(payload)
}

pub(super) async fn run(
    config: &ProviderConfig,
    choice: &ProviderChoice,
    prompt: &str,
    messages: &[ChatMessage],
    cancel: CancellationToken,
    tx: UnboundedSender<ProviderEvent>,
) -> Result<Usage> {
    let route = &choice.route;
    let settings = route_config(config, route)?;
    let url = endpoint(route, &settings.base_url, "chat/completions")?;
    let key = secret(route)?.ok_or_else(|| anyhow::anyhow!("DeepSeek {route} 尚未保存密钥"))?;
    let payload = request_payload(config, choice, prompt, messages)?;
    let request = http_stream::client()?
        .post(url)
        .bearer_auth(key)
        .json(&payload);
    ensure!(!cancel.is_cancelled(), "请求已取消");
    let start = Instant::now();
    let mut decoder = Sse::new(ApiProtocol::ChatCompletions, "DeepSeek");
    let result = http_stream::read_stream(request, &mut decoder, cancel, &tx).await;
    let mut usage = decoder.usage;
    let counts = usage.input_tokens.zip(usage.output_tokens);
    usage.duration_ms = Some(start.elapsed().as_millis() as u64);
    usage.cost = settle_cost(
        deepseek_prices(settings, &choice.model),
        deepseek_hit_price(settings, &choice.model),
        usage.input_tokens,
        usage.output_tokens,
        usage.cache_hit_tokens,
        usage.cache_miss_tokens,
    );
    usage.currency = (!settings.currency.is_empty()).then(|| settings.currency.clone());
    usage.known = counts.is_some();
    result.map_err(|failure| {
        request_failure_with(failure.message, usage.clone(), failure.possibly_billed)
    })?;
    Ok(usage)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn official_and_relay_explicitly_control_thinking_and_answer_length() {
        let mut config = ProviderConfig::default();
        for route in ["official", "relay"] {
            let choice = ProviderChoice { provider: "deepseek".into(), route: route.into(), model: "deepseek-flash".into() };
            let body = request_payload(&config, &choice, "Explain", &[]).unwrap();
            assert_eq!(body["thinking"]["type"], "disabled");
            assert_eq!(body["max_tokens"], 30000);
            assert_eq!(body["stream_options"]["include_usage"], true);
        }
        config.routes.official.thinking_effort = ThinkingEffort::Max;
        config.max_output_tokens = 32768;
        let choice = ProviderChoice { provider: "deepseek".into(), route: "official".into(), model: "deepseek-v4-pro".into() };
        let body = request_payload(&config, &choice, "Plan", &[]).unwrap();
        assert_eq!(body["thinking"]["type"], "enabled");
        assert_eq!(body["reasoning_effort"], "max");
        assert_eq!(body["max_tokens"], 32768);
        assert!(config.daily_limit.is_none() && config.monthly_limit.is_none());
        for (effort, expected) in [(ThinkingEffort::Low, "low"), (ThinkingEffort::High, "high")] {
            config.routes.official.thinking_effort = effort;
            assert_eq!(request_payload(&config, &choice, "Plan", &[]).unwrap()["reasoning_effort"], expected);
        }
    }

    #[tokio::test]
    async fn opening_catalog_preserves_saved_route_models_without_authentication() {
        let config = ProviderConfig::default();
        let saved = vec!["deepseek-flash".into(), "deepseek-v4-pro".into()];
        assert_eq!(
            list_models(&config, "official", false, &saved)
                .await
                .unwrap(),
            saved
        );
        assert_eq!(
            list_models(&config, "relay", false, &saved[..1])
                .await
                .unwrap(),
            saved[..1]
        );
    }

    #[test]
    fn sse_fragmentation_filters_reasoning_and_reads_final_usage() {
        let fixture = concat!(
            ": keep alive\r\n\r\n",
            "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"私有推理\"}}]}\r\n\r\n",
            "data: {\"choices\":[{\"delta\":{\"content\":\"你好\"}}]}\r\n\r\n",
            "data: {\"choices\":[],\"usage\":\r\n",
            "data: {\"prompt_tokens\":5,\"completion_tokens\":2,\"prompt_cache_hit_tokens\":3,\"prompt_cache_miss_tokens\":2}}\r\n\r\n",
            "data: [DONE]\r\n\r\n",
        );
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let mut decoder = Sse::new(ApiProtocol::ChatCompletions, "DeepSeek");
        for byte in fixture.as_bytes() {
            decoder.push(&[*byte], &tx).unwrap();
        }
        decoder.finish(&tx).unwrap();
        assert_eq!(decoder.usage.input_tokens, Some(5));
        assert_eq!(decoder.usage.output_tokens, Some(2));
        assert_eq!(decoder.usage.cache_hit_tokens, Some(3));
        assert_eq!(decoder.usage.cache_miss_tokens, Some(2));
        assert!(matches!(rx.try_recv(), Ok(ProviderEvent::Text(text)) if text == "你好"));
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn endpoint_pins_official_destination_without_credentials_in_url() {
        assert!(endpoint(
            "official",
            "https://api.deepseek.com.evil.example",
            "models"
        )
        .is_err());
        assert!(endpoint("relay", "http://example.com", "models").is_err());
        assert!(endpoint("relay", "https://secret@example.com", "models").is_err());
        assert_eq!(
            endpoint("relay", "https://relay.example/v1/", "chat/completions")
                .unwrap()
                .as_str(),
            "https://relay.example/v1/chat/completions"
        );
    }
}
