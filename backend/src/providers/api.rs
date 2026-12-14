use super::{
    api_hit_price, api_prices, chat_messages, connection,
    http_stream::{self, Sse},
    request_failure_with, settle_cost, valid_model, ApiConnection, ApiProtocol, ChatMessage,
    ConnectionStatus, ProviderChoice, ProviderConfig, ProviderEvent, Usage, MAX_FRAME_BYTES,
};
use anyhow::{bail, ensure, Result};
use futures_util::StreamExt;
use reqwest::{header::HeaderValue, RequestBuilder, Url};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::time::{Duration, Instant};
use tokio::sync::mpsc::UnboundedSender;
use tokio_util::sync::CancellationToken;

fn base_url(connection: &ApiConnection) -> Result<Url> {
    ensure!(
        !connection.base_url.contains(['{', '}'])
            && !connection
                .base_url
                .chars()
                .any(|ch| ch.is_whitespace() || ch.is_control()),
        "API 地址需要填写实际的 HTTPS URL"
    );
    let mut url = Url::parse(&connection.base_url)
        .map_err(|_| anyhow::anyhow!("请设置有效的 HTTPS API 地址"))?;
    ensure!(
        url.scheme() == "https"
            && url.has_host()
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none(),
        "API 地址须为不含凭据、查询参数或片段的 HTTPS URL"
    );
    let path = url.path().trim_end_matches('/');
    let resource = format!("/{}", connection.protocol.resource());
    let path = path.strip_suffix(&resource).unwrap_or(path).to_owned();
    url.set_path(&path);
    Ok(url)
}

fn resource_url(connection: &ApiConnection, resource: &str) -> Result<Url> {
    let mut url = base_url(connection)?;
    let path = format!("{}/{resource}", url.path().trim_end_matches('/'));
    url.set_path(&path);
    Ok(url)
}

pub(super) fn endpoint(connection: &ApiConnection) -> Result<Url> {
    resource_url(connection, connection.protocol.resource())
}

pub(super) fn credential_identity(connection: &ApiConnection) -> Result<String> {
    let destination = endpoint(connection)?;
    // 凭据同时绑定连接 ID、协议和确切目的地，直接编辑 JSON 也无法复用旧地址的密钥。
    let digest = Sha256::digest(format!(
        "{}\n{}\n{destination}",
        connection.id,
        connection.protocol.resource()
    ));
    Ok(format!("{digest:x}"))
}

fn credential(connection: &ApiConnection) -> Result<keyring::Entry> {
    #[cfg(windows)]
    return keyring::Entry::new("code-reader.api", &credential_identity(connection)?)
        .map_err(|_| anyhow::anyhow!("无法打开 Windows 凭据管理器"));
    #[cfg(not(windows))]
    {
        let _ = connection;
        bail!("API 密钥存储需要 Windows 凭据管理器")
    }
}

pub(super) fn secret(connection: &ApiConnection) -> Result<Option<String>> {
    match credential(connection)?.get_password() {
        Ok(key) => Ok(Some(key)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(_) => bail!("无法读取 API 凭据"),
    }
}

pub(super) fn save_secret(connection: &ApiConnection, key: &str) -> Result<()> {
    let entry = credential(connection)?;
    if key.is_empty() {
        return match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => bail!("无法删除 API 凭据"),
        };
    }
    ensure!(
        key.bytes().all(|byte| byte.is_ascii_graphic()),
        "API 密钥包含空格或控制字符"
    );
    entry
        .set_password(key)
        .map_err(|_| anyhow::anyhow!("无法保存 API 凭据"))
}

fn authenticate(
    request: RequestBuilder,
    protocol: ApiProtocol,
    key: &str,
) -> Result<RequestBuilder> {
    if protocol == ApiProtocol::Anthropic {
        let mut value =
            HeaderValue::from_str(key).map_err(|_| anyhow::anyhow!("API 密钥格式无效"))?;
        value.set_sensitive(true);
        Ok(request
            .header("x-api-key", value)
            .header("anthropic-version", "2023-06-01"))
    } else {
        Ok(request.bearer_auth(key))
    }
}

fn payload(
    connection: &ApiConnection,
    choice: &ProviderChoice,
    limit: u32,
    prompt: &str,
    messages: &[ChatMessage],
) -> Value {
    match connection.protocol {
        ApiProtocol::ChatCompletions => {
            let mut payload = json!({
                "model": choice.model,
                "messages": chat_messages(prompt, messages),
                "stream": true,
            });
            if connection.legacy_max_tokens {
                payload["max_tokens"] = json!(limit);
            } else {
                payload["max_completion_tokens"] = json!(limit);
                payload["store"] = json!(false);
            }
            if !connection.omit_stream_options {
                payload["stream_options"] = json!({ "include_usage": true });
            }
            payload
        }
        ApiProtocol::Responses => {
            let mut payload = json!({
                "model": choice.model,
                "input": messages,
                "max_output_tokens": limit,
                "stream": true,
                "store": false,
            });
            if !prompt.is_empty() {
                payload["instructions"] = json!(prompt);
            }
            payload
        }
        ApiProtocol::Anthropic => {
            let mut payload = json!({
                "model": choice.model,
                "messages": messages,
                "max_tokens": limit,
                "stream": true,
            });
            if !prompt.is_empty() {
                payload["system"] = json!(prompt);
            }
            payload
        }
    }
}

pub(super) async fn test_connection(
    connection: &ApiConnection,
    route: &str,
) -> Result<ConnectionStatus> {
    let url = resource_url(connection, "models")?;
    let key = secret(connection)?.ok_or_else(|| anyhow::anyhow!("尚未保存该 API 连接的密钥"))?;
    // 连接测试只读模型目录，不提交生成请求或切换协议。
    let request = authenticate(http_stream::client()?.get(url), connection.protocol, &key)?;
    let response = request
        .timeout(Duration::from_secs(8))
        .send()
        .await
        .map_err(|_| anyhow::anyhow!("无法读取该 API 连接的模型目录"))?;
    http_stream::check_status(response.status(), "模型目录")?;
    let mut stream = response.bytes_stream();
    let mut body = Vec::new();
    while let Some(bytes) = stream.next().await {
        let bytes = bytes.map_err(|_| anyhow::anyhow!("无法读完 API 模型目录"))?;
        ensure!(
            body.len() + bytes.len() <= MAX_FRAME_BYTES,
            "API 模型目录超过大小限制"
        );
        body.extend_from_slice(&bytes);
    }
    let data: Value =
        serde_json::from_slice(&body).map_err(|_| anyhow::anyhow!("API 未返回预期的模型目录"))?;
    let mut models: Vec<String> = data
        .get("data")
        .and_then(Value::as_array)
        .ok_or_else(|| anyhow::anyhow!("API 未返回预期的模型目录"))?
        .iter()
        .filter_map(|model| model.get("id").and_then(Value::as_str))
        .filter(|id| valid_model(id))
        .map(str::to_owned)
        .collect();
    models.sort_unstable();
    models.dedup();
    Ok(ConnectionStatus {
        route: route.into(),
        models,
    })
}

pub(super) async fn run(
    config: &ProviderConfig,
    choice: &ProviderChoice,
    prompt: &str,
    messages: &[ChatMessage],
    cancel: CancellationToken,
    tx: UnboundedSender<ProviderEvent>,
) -> Result<Usage> {
    let connection = connection(config, &choice.route)?;
    let url = endpoint(connection)?;
    let key = secret(connection)?.ok_or_else(|| anyhow::anyhow!("尚未保存该 API 连接的密钥"))?;
    let request =
        authenticate(http_stream::client()?.post(url), connection.protocol, &key)?.json(&payload(
            connection,
            choice,
            config.max_output_tokens,
            prompt,
            messages,
        ));
    ensure!(!cancel.is_cancelled(), "请求已取消");
    let started = Instant::now();
    let mut decoder = Sse::new(connection.protocol, "API");
    let result = http_stream::read_stream(request, &mut decoder, cancel, &tx).await;
    let mut usage = decoder.usage;
    let counts = usage.input_tokens.zip(usage.output_tokens);
    usage.duration_ms = Some(started.elapsed().as_millis() as u64);
    usage.currency = Some(connection.currency.clone());
    usage.known = counts.is_some();
    // 只有普通输入单价时，无法按服务端可能另计的缓存写入单价结算。
    if decoder.cache_write_tokens.unwrap_or(0) == 0 {
        usage.cost = settle_cost(
            api_prices(connection, &choice.model),
            api_hit_price(connection, &choice.model),
            usage.input_tokens,
            usage.output_tokens,
            usage.cache_hit_tokens,
            usage.cache_miss_tokens,
        );
    }
    result.map_err(|failure| {
        request_failure_with(failure.message, usage.clone(), failure.possibly_billed)
    })?;
    Ok(usage)
}

#[cfg(test)]
mod tests {
    use super::*;
    use reqwest::header::AUTHORIZATION;

    fn connection_for(protocol: ApiProtocol) -> ApiConnection {
        ApiConnection {
            id: "api-fixture".into(),
            name: "示例连接".into(),
            protocol,
            base_url: "https://api.example/v1/".into(),
            model: "fixture-model".into(),
            ..ApiConnection::default()
        }
    }

    #[test]
    fn custom_key_identity_tracks_id_endpoint_and_protocol() {
        let mut connection = connection_for(ApiProtocol::ChatCompletions);
        let original = credential_identity(&connection).unwrap();
        connection.base_url = "https://api.example/v1/chat/completions".into();
        assert_eq!(original, credential_identity(&connection).unwrap());
        assert_eq!(
            resource_url(&connection, "models").unwrap().as_str(),
            "https://api.example/v1/models"
        );
        connection.model = "another-model".into();
        assert_eq!(original, credential_identity(&connection).unwrap());
        connection.base_url = "https://other.example/v1".into();
        assert_ne!(original, credential_identity(&connection).unwrap());
        connection.base_url = "https://api.example/v1".into();
        connection.protocol = ApiProtocol::Responses;
        assert_ne!(original, credential_identity(&connection).unwrap());
        connection.protocol = ApiProtocol::ChatCompletions;
        connection.id = "different-connection".into();
        assert_ne!(original, credential_identity(&connection).unwrap());
        for invalid in [
            "http://api.example",
            "https://user@api.example",
            "https://api.example?key=secret",
            "https://api.example#hint",
            "https://api.example/{env:KEY}",
        ] {
            connection.base_url = invalid.into();
            assert!(endpoint(&connection).is_err());
        }
    }

    #[test]
    fn request_shapes_preserve_roles_and_limits_for_each_protocol() {
        let choice = ProviderChoice {
            provider: "api".into(),
            route: "api-fixture".into(),
            model: "fixture-model".into(),
        };
        let messages = [
            ChatMessage {
                role: "user".into(),
                content: "first".into(),
            },
            ChatMessage {
                role: "assistant".into(),
                content: "previous".into(),
            },
            ChatMessage {
                role: "user".into(),
                content: "follow-up".into(),
            },
        ];
        let mut chat = connection_for(ApiProtocol::ChatCompletions);
        let body = payload(&chat, &choice, 170, "instructions", &messages);
        assert_eq!(body["messages"][0]["role"], "system");
        assert_eq!(body["messages"][2]["role"], "assistant");
        assert_eq!(body["messages"][3]["content"], "follow-up");
        assert_eq!(body["max_completion_tokens"], 170);
        assert_eq!(body["stream_options"]["include_usage"], true);
        chat.legacy_max_tokens = true;
        chat.omit_stream_options = true;
        let body = payload(&chat, &choice, 170, "instructions", &messages);
        assert_eq!(body["max_tokens"], 170);
        assert!(body.get("max_completion_tokens").is_none());
        assert!(body.get("stream_options").is_none());

        let responses = connection_for(ApiProtocol::Responses);
        let body = payload(&responses, &choice, 170, "instructions", &messages);
        assert_eq!(body["instructions"], "instructions");
        assert_eq!(body["max_output_tokens"], 170);
        assert_eq!(body["input"][1]["role"], "assistant");
        assert_eq!(body["store"], false);

        let anthropic = connection_for(ApiProtocol::Anthropic);
        let body = payload(&anthropic, &choice, 170, "instructions", &messages);
        assert_eq!(body["system"], "instructions");
        assert_eq!(body["messages"][0]["role"], "user");
        assert_eq!(body["max_tokens"], 170);

        for connection in [&chat, &responses, &anthropic] {
            let request = authenticate(
                http_stream::client()
                    .unwrap()
                    .post(endpoint(connection).unwrap()),
                connection.protocol,
                "fixture-key",
            )
            .unwrap()
            .build()
            .unwrap();
            let headers = request.headers();
            if connection.protocol == ApiProtocol::Anthropic {
                assert!(headers.get(AUTHORIZATION).is_none());
                assert!(headers["x-api-key"].is_sensitive());
                assert_eq!(headers["anthropic-version"], "2023-06-01");
            } else {
                assert_eq!(headers[AUTHORIZATION], "Bearer fixture-key");
            }
        }
    }
}
