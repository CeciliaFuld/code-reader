use super::{valid_model, ApiConnection, ApiProtocol, ProviderConfig, MAX_FRAME_BYTES};
use anyhow::{bail, ensure, Result};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

pub struct OpenCodeImport {
    pub connections: Vec<ApiConnection>,
    pub warnings: Vec<String>,
}

pub fn import_opencode(text: &str) -> Result<OpenCodeImport> {
    ensure!(
        text.len() <= MAX_FRAME_BYTES,
        "OpenCode 配置超过 1 MiB 限制"
    );
    let config: Value = serde_json::from_slice(&jsonc(text)?)
        .map_err(|_| anyhow::anyhow!("OpenCode 配置不是有效的 JSON 或 JSONC"))?;
    ensure!(config.is_object(), "OpenCode 配置须为 JSON 对象");
    let selected = config
        .get("model")
        .and_then(Value::as_str)
        .and_then(|model| model.split_once('/'));
    let mut providers = BTreeMap::new();
    for member in ["provider", "providers"] {
        if let Some(value) = config.get(member) {
            let map = value
                .as_object()
                .ok_or_else(|| anyhow::anyhow!("OpenCode provider 配置须为对象"))?;
            providers.extend(map.iter().map(|(id, settings)| (id.as_str(), settings)));
        }
    }
    if let Some((provider, _)) = selected {
        providers.entry(provider).or_insert(&Value::Null);
    }

    let mut result = OpenCodeImport {
        connections: Vec::new(),
        warnings: Vec::new(),
    };
    for (index, (id, provider)) in providers.into_iter().enumerate() {
        let selected_model = selected
            .filter(|(selected, _)| *selected == id)
            .map(|(_, model)| model);
        match configured_connection(id, provider, selected_model) {
            Ok(connection) => result.connections.push(connection),
            Err(error) => result.warnings.push(format!(
                "第 {} 个 OpenCode 提供方已跳过。{error}",
                index + 1
            )),
        }
    }
    if result.connections.is_empty() {
        result
            .warnings
            .push("没有可导入的 HTTPS 文本模型连接。".into());
    } else {
        result.warnings.push(
            "仅导入连接和模型 ID。请核对目的地、模型和价格，保存后在凭据管理界面填写密钥。".into(),
        );
    }
    Ok(result)
}

fn configured_connection(
    id: &str,
    provider: &Value,
    selected: Option<&str>,
) -> Result<ApiConnection> {
    ensure!(
        provider.is_object() || provider.is_null(),
        "连接配置须为对象"
    );
    let canonical = string(provider, "/canonical").unwrap_or(id);
    let builtin = match canonical {
        "openai" => Some((ApiProtocol::Responses, "https://api.openai.com/v1", false)),
        "anthropic" => Some((
            ApiProtocol::Anthropic,
            "https://api.anthropic.com/v1",
            false,
        )),
        "deepseek" => Some((
            ApiProtocol::ChatCompletions,
            "https://api.deepseek.com",
            true,
        )),
        _ => None,
    };
    let package = string(provider, "/package").or_else(|| string(provider, "/npm"));
    let (protocol, legacy_max_tokens) =
        match package.map(|package| package.strip_prefix("aisdk:").unwrap_or(package)) {
            Some("@ai-sdk/openai-compatible" | "@opencode/ai/providers/openai-compatible") => {
                (ApiProtocol::ChatCompletions, true)
            }
            Some("@opencode/ai/providers/openai/chat") => (ApiProtocol::ChatCompletions, false),
            Some(
                "@ai-sdk/openai"
                | "@opencode/ai/providers/openai"
                | "@opencode/ai/providers/openai/responses"
                | "@opencode/ai/providers/openai-compatible/responses",
            ) => (ApiProtocol::Responses, false),
            Some(
                "@ai-sdk/anthropic"
                | "@opencode/ai/providers/anthropic"
                | "@opencode/ai/providers/anthropic-compatible",
            ) => (ApiProtocol::Anthropic, false),
            Some(_) => bail!("使用了不支持的提供方协议"),
            None => builtin
                .map(|(protocol, _, legacy)| (protocol, legacy))
                .ok_or_else(|| anyhow::anyhow!("未声明可识别的提供方协议"))?,
        };
    let base_url = string(provider, "/settings/baseURL")
        .or_else(|| string(provider, "/options/baseURL"))
        .or_else(|| string(provider, "/api"))
        .or_else(|| builtin.map(|(_, url, _)| url))
        .ok_or_else(|| anyhow::anyhow!("缺少显式 HTTPS 地址"))?;
    let model_map = provider.get("models").and_then(Value::as_object);
    let mut models = Vec::new();
    if let Some(map) = model_map {
        for (alias, model) in map {
            // 带独立连接参数的模型需要单独配置，不能把其 ID 发往继承的默认目的地。
            if model.get("package").is_some()
                || model.get("provider").is_some()
                || string(model, "/settings/baseURL").is_some()
                || model.get("disabled").and_then(Value::as_bool) == Some(true)
                || string(model, "/type").is_some_and(|kind| kind != "chat")
            {
                continue;
            }
            let model_id = string(model, "/modelID").unwrap_or(alias);
            if valid_model(model_id) {
                models.push((alias.as_str(), model_id));
            }
        }
    }
    let selected = selected.and_then(|alias| {
        models
            .iter()
            .find(|(name, _)| *name == alias)
            .map(|(_, id)| *id)
            .or_else(|| {
                (!model_map.is_some_and(|map| map.contains_key(alias)) && valid_model(alias))
                    .then_some(alias)
            })
    });
    let model = selected
        .or_else(|| models.first().map(|(_, model)| *model))
        .ok_or_else(|| anyhow::anyhow!("缺少可用的文本模型 ID"))?;
    let name = string(provider, "/name").unwrap_or(id);
    let models: Vec<&str> = models.into_iter().map(|(_, model)| model).collect();
    for key in ["/settings/apiKey", "/options/apiKey", "/apiKey"]
        .into_iter()
        .filter_map(|path| string(provider, path))
        .filter(|key| !key.is_empty())
    {
        ensure!(
            ![id, name, base_url, model]
                .into_iter()
                .chain(models.iter().copied())
                .any(|field| field.contains(key)),
            "连接字段混有凭据，请移除此值后再导入"
        );
    }
    let digest = Sha256::digest(id.as_bytes());
    let connection = ApiConnection {
        id: format!("opencode-{digest:x}"),
        name: name.into(),
        protocol,
        base_url: base_url.into(),
        model: model.into(),
        models: models.into_iter().map(str::to_owned).collect(),
        legacy_max_tokens,
        ..ApiConnection::default()
    };
    super::validate_config(&ProviderConfig {
        connections: vec![connection.clone()],
        ..ProviderConfig::default()
    })?;
    Ok(connection)
}

fn string<'a>(value: &'a Value, pointer: &str) -> Option<&'a str> {
    value.pointer(pointer).and_then(Value::as_str)
}

fn jsonc(text: &str) -> Result<Vec<u8>> {
    let mut bytes = text
        .strip_prefix('\u{feff}')
        .unwrap_or(text)
        .as_bytes()
        .to_vec();
    let mut quoted = false;
    let mut escaped = false;
    let mut trailing_comma = None;
    let mut i = 0;
    while i < bytes.len() {
        let byte = bytes[i];
        if quoted {
            if escaped {
                escaped = false;
            } else if byte == b'\\' {
                escaped = true;
            } else if byte == b'"' {
                quoted = false;
            }
        } else {
            match (byte, bytes.get(i + 1).copied()) {
                (b'/', Some(b'/')) => {
                    while i < bytes.len() && !matches!(bytes[i], b'\n' | b'\r') {
                        bytes[i] = b' ';
                        i += 1;
                    }
                    continue;
                }
                (b'/', Some(b'*')) => {
                    bytes[i..i + 2].fill(b' ');
                    i += 2;
                    while i + 1 < bytes.len() && bytes[i..i + 2] != *b"*/" {
                        if !matches!(bytes[i], b'\r' | b'\n') {
                            bytes[i] = b' ';
                        }
                        i += 1;
                    }
                    ensure!(i + 1 < bytes.len(), "OpenCode JSONC 注释没有闭合");
                    bytes[i..i + 2].fill(b' ');
                    i += 2;
                    continue;
                }
                (b'"', _) => {
                    quoted = true;
                    trailing_comma = None;
                }
                (b',', _) => trailing_comma = Some(i),
                (b'}' | b']', _) => {
                    if let Some(comma) = trailing_comma.take() {
                        bytes[comma] = b' ';
                    }
                }
                (byte, _) if !byte.is_ascii_whitespace() => trailing_comma = None,
                _ => {}
            }
        }
        i += 1;
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn jsonc_respects_urls_strings_and_escapes_without_exporting_credentials() {
        let config = r#"{
            // Model ID is an alias in version two.
            "model": "gateway/my-model",
            "providers": {
                "gateway": {
                    "name": "Gateway \"team\" // demo /* literal */",
                    "package": "@opencode/ai/providers/openai-compatible",
                    "settings": {
                        "baseURL": "https://relay.example/v1",
                        "apiKey": "secret-literal",
                        "unused": "{file:/private/password}",
                    },
                    "headers": {"Authorization": "Bearer secret-header"},
                    "models": {"my-model": {"modelID": "real/model"}, "nested": {"settings":{"baseURL":"https://other.example/v1"}}},
                },
            },
            /* Commands and interpolation remain plain input data. */
            "command": {"local": {"template": "$(touch DO-NOT-RUN)"}},
        }"#;
        let imported = import_opencode(config).unwrap();
        assert_eq!(imported.connections.len(), 1);
        let connection = &imported.connections[0];
        assert_eq!(connection.name, "Gateway \"team\" // demo /* literal */");
        assert_eq!(connection.base_url, "https://relay.example/v1");
        assert_eq!(connection.protocol, ApiProtocol::ChatCompletions);
        assert_eq!(connection.model, "real/model");
        assert_eq!(connection.models, vec!["real/model"]);
        assert!(connection.legacy_max_tokens);
        let exported =
            serde_json::json!({"connections":imported.connections,"warnings":imported.warnings})
                .to_string();
        for protected in [
            "secret-literal",
            "secret-header",
            "private/password",
            "DO-NOT-RUN",
            "other.example",
        ] {
            assert!(!exported.contains(protected));
        }
    }

    #[test]
    fn imports_legacy_and_builtin_connections_and_rejects_unsupported_or_ambiguous_settings() {
        let imported = import_opencode(r#"{
            "model":"openai/gpt-example",
            "provider": {
                "anthropic-example": {"npm":"@ai-sdk/anthropic", "api":"https://anthropic.example/v1", "models":{"claude-example":{}}},
                "unsafe-url": {"npm":"@ai-sdk/openai-compatible", "api":"http://localhost:1234", "models":{"m":{}}},
                "wrong-package": {"npm":"@local/package", "api":"https://relay.example", "models":{"m":{}}},
                "literal-in-url": {"npm":"@ai-sdk/openai-compatible", "options":{"baseURL":"https://relay.example/my-literal-secret/v1", "apiKey":"my-literal-secret"}, "models":{"m":{}}}
            }
        }"#).unwrap();
        assert_eq!(imported.connections.len(), 2);
        assert_eq!(imported.connections[0].protocol, ApiProtocol::Anthropic);
        assert_eq!(imported.connections[1].protocol, ApiProtocol::Responses);
        assert_eq!(imported.connections[1].model, "gpt-example");
        assert_eq!(imported.warnings.len(), 4);
        assert!(import_opencode("{/* incomplete").is_err());
        assert!(import_opencode(r#"{"provider":"bad"}"#).is_err());
    }
}
