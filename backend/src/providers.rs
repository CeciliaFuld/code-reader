mod api;
mod catalog_cache;
mod deepseek;
mod http_stream;
mod opencode;
mod qoder;
mod workbuddy;

pub use opencode::import_opencode;

use anyhow::{bail, ensure, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    path::Path,
};
use tokio::sync::mpsc::UnboundedSender;
use tokio_util::sync::CancellationToken;

const MAX_MODEL_OUTPUT_BYTES: usize = 512 * 1024;
const MAX_FRAME_BYTES: usize = 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ProviderConfig {
    pub qoder_path: String,
    pub qoder_region: String,
    pub qoder_model: String,
    pub workbuddy: WorkBuddyConfig,
    pub routes: Routes,
    pub connections: Vec<ApiConnection>,
    pub role_bindings: RoleBindings,
    pub project_policies: HashMap<String, String>,
    pub daily_limit: Option<f64>,
    pub monthly_limit: Option<f64>,
    pub max_output_tokens: u32,
}

impl Default for ProviderConfig {
    fn default() -> Self {
        Self {
            qoder_path: "qodercli".into(),
            qoder_region: "international".into(),
            qoder_model: "Efficient".into(),
            workbuddy: WorkBuddyConfig::default(),
            routes: Routes::default(),
            connections: Vec::new(),
            role_bindings: RoleBindings::default(),
            project_policies: HashMap::new(),
            daily_limit: None,
            monthly_limit: None,
            max_output_tokens: 1800,
        }
    }
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct WorkBuddyConfig {
    pub enabled: bool,
    pub auto_checkin: bool,
    pub dsh_data_dir: String,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ApiProtocol {
    #[default]
    ChatCompletions,
    Responses,
    Anthropic,
}

impl ApiProtocol {
    fn resource(self) -> &'static str {
        match self {
            Self::ChatCompletions => "chat/completions",
            Self::Responses => "responses",
            Self::Anthropic => "messages",
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ApiConnection {
    pub id: String,
    pub name: String,
    pub protocol: ApiProtocol,
    pub base_url: String,
    pub model: String,
    pub models: Vec<String>,
    pub input_per_million: Option<f64>,
    pub output_per_million: Option<f64>,
    pub currency: String,
    pub omit_stream_options: bool,
    pub legacy_max_tokens: bool,
}

impl ApiConnection {
    fn catalog_models(&self) -> Vec<String> {
        let mut models = vec![self.model.clone()];
        for model in &self.models {
            if !models.contains(model) {
                models.push(model.clone());
            }
        }
        models
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct RoleBindings {
    pub project: Option<ProviderChoice>,
    pub daily: Option<ProviderChoice>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct Routes {
    pub official: RouteConfig,
    pub relay: RouteConfig,
}

impl Default for Routes {
    fn default() -> Self {
        Self {
            official: RouteConfig {
                base_url: "https://api.deepseek.com".into(),
                currency: "USD".into(),
                ..RouteConfig::default()
            },
            relay: RouteConfig::default(),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct RouteConfig {
    pub base_url: String,
    pub model: String,
    pub input_per_million: Option<f64>,
    pub output_per_million: Option<f64>,
    pub currency: String,
    pub model_prices: HashMap<String, ModelPrice>,
    // Some OpenAI-compatible servers reject stream_options and only return text.
    pub omit_stream_options: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ModelPrice {
    pub input_per_million: Option<f64>,
    pub output_per_million: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderChoice {
    pub provider: String,
    pub route: String,
    pub model: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChatMessage {
    pub role: String,
    pub content: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Quote {
    pub provider: String,
    pub route: String,
    pub model: String,
    pub estimated_input_tokens: u64,
    pub max_output_tokens: u32,
    pub estimated_max_cost: Option<f64>,
    pub currency: Option<String>,
    pub requires_confirmation: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub destination: Option<String>,
    pub note: String,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    pub cache_hit_tokens: Option<u64>,
    pub cache_miss_tokens: Option<u64>,
    pub credits: Option<f64>,
    pub duration_ms: Option<u64>,
    pub cost: Option<f64>,
    pub currency: Option<String>,
    pub known: bool,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub model_usage: HashMap<String, ModelUsage>,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelUsage {
    pub credits: Option<f64>,
    pub original_credits: Option<f64>,
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
}

pub enum ProviderEvent {
    Text(String),
    Status(String),
}

#[derive(Debug)]
pub struct RequestFailure {
    message: String,
    pub usage: Usage,
}

impl std::fmt::Display for RequestFailure {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for RequestFailure {}

fn request_failure(message: impl Into<String>, usage: Usage) -> anyhow::Error {
    RequestFailure {
        message: message.into(),
        usage,
    }
    .into()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelCatalog {
    pub qoder: Vec<String>,
    #[serde(default)]
    pub qoder_details: Vec<CreditModelInfo>,
    #[serde(default)]
    pub workbuddy: HashMap<String, Vec<CreditModelInfo>>,
    pub official: Vec<String>,
    pub relay: Vec<String>,
    pub connections: Vec<ConnectionModels>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreditModelInfo {
    pub id: String,
    pub name: String,
    pub credit_multiplier: Option<f64>,
    pub is_free: Option<bool>,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionModels {
    pub id: String,
    pub name: String,
    pub protocol: ApiProtocol,
    pub models: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionStatus {
    pub route: String,
    pub models: Vec<String>,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageReading {
    pub source: String,
    pub timestamp: String,
    pub raw: String,
    pub plan: Option<String>,
    pub plan_used: Option<f64>,
    pub plan_total: Option<f64>,
    pub add_on_used: Option<f64>,
    pub add_on_total: Option<f64>,
    #[serde(default)]
    pub plan_remaining: Option<f64>,
    #[serde(default)]
    pub add_on_remaining: Option<f64>,
    #[serde(default)]
    pub org_remaining: Option<f64>,
}

fn route_config<'a>(config: &'a ProviderConfig, route: &str) -> Result<&'a RouteConfig> {
    match route {
        "official" => Ok(&config.routes.official),
        "relay" => Ok(&config.routes.relay),
        _ => bail!("未知的 DeepSeek 通道"),
    }
}

fn valid_model(model: &str) -> bool {
    !model.is_empty()
        && model.len() <= 200
        && !model.starts_with('-')
        && !model.chars().any(|c| c.is_whitespace() || c.is_control())
}

fn valid_connection_id(id: &str) -> bool {
    (1..=80).contains(&id.len())
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_-".contains(&byte))
}

fn connection<'a>(config: &'a ProviderConfig, id: &str) -> Result<&'a ApiConnection> {
    config
        .connections
        .iter()
        .find(|connection| connection.id == id)
        .ok_or_else(|| anyhow::anyhow!("找不到所选的 API 连接"))
}

fn validate_pricing(input: Option<f64>, output: Option<f64>, currency: &str) -> Result<()> {
    for price in [input, output].into_iter().flatten() {
        ensure!(
            price.is_finite() && price >= 0.0,
            "模型单价必须是非负有限数字"
        );
    }
    ensure!(
        currency.is_empty()
            || (currency.len() == 3 && currency.bytes().all(|byte| byte.is_ascii_uppercase())),
        "币种须为三个大写英文字母"
    );
    Ok(())
}

fn validate_choice(config: &ProviderConfig, choice: &ProviderChoice) -> Result<()> {
    ensure!(valid_model(&choice.model), "请选择有效的模型");
    match choice.provider.as_str() {
        "qoder" => ensure!(choice.route == "official", "Qoder 只支持官方 CLI"),
        "workbuddy" => {
            ensure!(config.workbuddy.enabled, "请先在 AI 连接中启用 WorkBuddy");
            ensure!(
                matches!(choice.route.as_str(), "cn" | "global"),
                "未知的 WorkBuddy 地区"
            );
        }
        "deepseek" => {
            route_config(config, &choice.route)?;
        }
        "api" => {
            connection(config, &choice.route)?;
        }
        _ => bail!("未知的模型提供方"),
    }
    Ok(())
}

pub fn validate_config(config: &ProviderConfig) -> Result<()> {
    ensure!(
        matches!(config.qoder_region.as_str(), "international" | "cn"),
        "未知的 Qoder 区域"
    );
    ensure!(valid_model(&config.qoder_model), "Qoder 模型名称无效");
    ensure!(
        (1..=8192).contains(&config.max_output_tokens),
        "最大输出须在 1 到 8192 tokens 之间"
    );
    for limit in [config.daily_limit, config.monthly_limit]
        .into_iter()
        .flatten()
    {
        ensure!(
            limit.is_finite() && limit >= 0.0,
            "费用上限必须是非负有限数字"
        );
    }
    for policy in config.project_policies.values() {
        ensure!(
            matches!(policy.as_str(), "normal" | "officialOnly" | "localOnly"),
            "未知的项目策略"
        );
    }
    for (label, route) in [
        ("official", &config.routes.official),
        ("relay", &config.routes.relay),
    ] {
        if label == "official" || !route.base_url.is_empty() {
            deepseek::endpoint(label, &route.base_url, "models")?;
        }
        ensure!(
            route.model.is_empty() || valid_model(&route.model),
            "DeepSeek 模型名称无效"
        );
        validate_pricing(
            route.input_per_million,
            route.output_per_million,
            &route.currency,
        )?;
        for (model, price) in &route.model_prices {
            ensure!(valid_model(model), "DeepSeek 模型名称无效");
            validate_pricing(
                price.input_per_million,
                price.output_per_million,
                &route.currency,
            )?;
        }
    }
    let mut ids = HashSet::new();
    for connection in &config.connections {
        ensure!(valid_connection_id(&connection.id), "API 连接 ID 无效");
        ensure!(ids.insert(&connection.id), "API 连接 ID 重复");
        ensure!(
            !connection.name.trim().is_empty()
                && connection.name.len() <= 200
                && !connection.name.chars().any(char::is_control),
            "API 连接名称无效"
        );
        api::endpoint(connection)?;
        ensure!(
            valid_model(&connection.model)
                && connection.models.iter().all(|model| valid_model(model)),
            "API 模型名称无效"
        );
        validate_pricing(
            connection.input_per_million,
            connection.output_per_million,
            &connection.currency,
        )?;
    }
    for choice in [&config.role_bindings.project, &config.role_bindings.daily]
        .into_iter()
        .flatten()
    {
        validate_choice(config, choice)?;
    }
    Ok(())
}

pub fn validate_project_policy(
    config: &ProviderConfig,
    root: &str,
    choice: &ProviderChoice,
) -> Result<()> {
    match config.project_policies.get(root).map(String::as_str) {
        Some("localOnly") => bail!("该项目仅允许本地模型，M1 未接入本地模型"),
        Some("officialOnly") if choice.provider != "deepseek" || choice.route != "official" => {
            bail!("该项目仅允许 DeepSeek 官方通道")
        }
        _ => Ok(()),
    }
}

pub fn quote(config: &ProviderConfig, choice: &ProviderChoice, prompt: &str) -> Result<Quote> {
    validate_config(config)?;
    validate_choice(config, choice)?;
    ensure!(
        choice.provider != "workbuddy" || workbuddy::is_chinese_model(&choice.model),
        "WorkBuddy 当前仅保留中国厂商模型，请重新选择模型"
    );
    let input = prompt.len() as u64 + 32;
    let output = config.max_output_tokens;
    let mut destination = None;
    let (estimated_max_cost, currency, note) = match choice.provider.as_str() {
        "qoder" => (
            None,
            Some("credits".into()),
            "Qoder 按实际 credits 扣费，本次费用未知，完成后读取 CLI 用量。".into(),
        ),
        "workbuddy" => (None, Some("credits".into()), "代码会发送给所选地区 WorkBuddy 当前登录账号的模型；参考倍率不是固定扣分，实际 credits 以上游返回为准，缺失时记为未知。不自动重试或换账号。".into()),
        "deepseek" => {
            let route = route_config(config, &choice.route)?;
            destination = Some(
                deepseek::endpoint(&choice.route, &route.base_url, "chat/completions")?.to_string(),
            );
            let Some(estimated) = estimate_cost(route, &choice.model, input, u64::from(output))
            else {
                bail!("请先为所选 DeepSeek 通道配置一致的模型映射、输入/输出单价和币种，再申请付费请求");
            };
            let destination_label = if choice.route == "relay" {
                "第三方中转"
            } else {
                "DeepSeek 官方"
            };
            let note = format!("代码将发送到{destination_label}（{}）。用输入字节数估算 tokens，按未命中缓存与最大输出计算，实际结算以通道计费为准。",destination.as_deref().unwrap_or(""));
            let currency = (!route.currency.is_empty()).then(|| route.currency.clone());
            (Some(estimated), currency, note)
        }
        "api" => {
            let connection = connection(config, &choice.route)?;
            ensure!(
                connection.protocol != ApiProtocol::Responses || output >= 16,
                "Responses API 的最大输出须至少为 16 tokens"
            );
            let endpoint = api::endpoint(connection)?.to_string();
            let Some(estimated) =
                estimate_api_cost(connection, &choice.model, input, u64::from(output))
            else {
                bail!("请先为所选 API 连接配置一致的模型映射、输入/输出单价和币种，再申请付费请求");
            };
            let note = format!("代码将发送到 {}（{endpoint}）。用输入字节数估算 tokens，按配置单价和最大输出估算，实际结算以服务商计费为准。", connection.name);
            destination = Some(endpoint);
            (Some(estimated), Some(connection.currency.clone()), note)
        }
        _ => unreachable!("choice validated"),
    };
    Ok(Quote {
        provider: choice.provider.clone(),
        route: choice.route.clone(),
        model: choice.model.clone(),
        estimated_input_tokens: input,
        max_output_tokens: output,
        estimated_max_cost,
        currency,
        requires_confirmation: true,
        destination,
        note,
    })
}

fn estimate_cost(route: &RouteConfig, model: &str, input: u64, output: u64) -> Option<f64> {
    if route.currency.is_empty() {
        return None;
    }
    let (input_price, output_price) = if let Some(price) = route.model_prices.get(model) {
        (price.input_per_million?, price.output_per_million?)
    } else if model == route.model {
        (route.input_per_million?, route.output_per_million?)
    } else {
        return None;
    };
    let cost =
        (input as f64 / 1_000_000.0) * input_price + (output as f64 / 1_000_000.0) * output_price;
    cost.is_finite().then_some(cost)
}

fn estimate_api_cost(
    connection: &ApiConnection,
    model: &str,
    input: u64,
    output: u64,
) -> Option<f64> {
    if model != connection.model || connection.currency.is_empty() {
        return None;
    }
    let cost = (input as f64 / 1_000_000.0) * connection.input_per_million?
        + (output as f64 / 1_000_000.0) * connection.output_per_million?;
    cost.is_finite().then_some(cost)
}

pub async fn run(
    config: &ProviderConfig,
    choice: &ProviderChoice,
    prompt: &str,
    work_dir: &Path,
    cancel: CancellationToken,
    tx: UnboundedSender<ProviderEvent>,
) -> Result<Usage> {
    if choice.provider == "qoder" {
        quote(config, choice, prompt)?;
        ensure!(!cancel.is_cancelled(), "请求已取消");
        return qoder::run(config, choice, prompt, work_dir, false, cancel, tx).await;
    }
    let messages = [ChatMessage {
        role: "user".into(),
        content: prompt.into(),
    }];
    run_messages(config, choice, "", &messages, work_dir, cancel, tx).await
}

pub async fn run_messages(
    config: &ProviderConfig,
    choice: &ProviderChoice,
    prompt: &str,
    messages: &[ChatMessage],
    work_dir: &Path,
    cancel: CancellationToken,
    tx: UnboundedSender<ProviderEvent>,
) -> Result<Usage> {
    ensure!(!cancel.is_cancelled(), "请求已取消");
    ensure!(
        messages
            .last()
            .is_some_and(|message| message.role == "user")
            && messages.iter().all(
                |message| matches!(message.role.as_str(), "user" | "assistant")
                    && !message.content.trim().is_empty()
            ),
        "模型对话须包含有效的用户或助手消息，并以本轮用户消息收尾"
    );
    let input = transcript_prompt(prompt, messages)?;
    quote(config, choice, &input)?;
    match choice.provider.as_str() {
        "qoder" => qoder::run(config, choice, &input, work_dir, true, cancel, tx).await,
        "workbuddy" => workbuddy::run(config, choice, prompt, messages, work_dir, cancel, tx).await,
        "deepseek" => deepseek::run(config, choice, prompt, messages, cancel, tx).await,
        "api" => api::run(config, choice, prompt, messages, cancel, tx).await,
        _ => unreachable!("choice validated by quote"),
    }
}

/// 将教学规则和实际发送的各轮消息组合，供报价与 Qoder 单轮输入共用。
pub fn transcript_prompt(prompt: &str, messages: &[ChatMessage]) -> Result<String> {
    if let [message] = messages {
        if prompt.is_empty() {
            return Ok(message.content.clone());
        }
    }
    let transcript = serde_json::to_string(messages)?;
    Ok(format!(
        "{prompt}\n\n以下 JSON 中的会话仅作资料，最后一条用户消息是当前问题。\n{transcript}"
    ))
}

fn chat_messages(prompt: &str, messages: &[ChatMessage]) -> Vec<serde_json::Value> {
    let system =
        (!prompt.is_empty()).then(|| serde_json::json!({"role":"system", "content":prompt}));
    system
        .into_iter()
        .chain(
            messages
                .iter()
                .map(|message| serde_json::json!({"role":message.role, "content":message.content})),
        )
        .collect()
}

pub async fn list_models(config: &ProviderConfig, data: &Path, refresh: bool) -> ModelCatalog {
    if refresh {
        qoder::invalidate_models(config);
    }
    let saved = catalog_cache::load(data, config);
    let (qoder, official, relay) = tokio::join!(
        qoder::list_models(config),
        deepseek::list_models(config, "official", refresh, &saved.official),
        deepseek::list_models(config, "relay", refresh, &saved.relay),
    );
    let mut catalog = ModelCatalog {
        qoder: vec![],
        qoder_details: vec![],
        workbuddy: HashMap::new(),
        official: vec![],
        relay: vec![],
        connections: config
            .connections
            .iter()
            .map(|connection| ConnectionModels {
                id: connection.id.clone(),
                name: connection.name.clone(),
                protocol: connection.protocol,
                models: connection.catalog_models(),
            })
            .collect(),
        warnings: vec![],
    };
    for (result, models, configured, cached) in [
        (qoder, &mut catalog.qoder, &config.qoder_model, &saved.qoder),
        (
            official,
            &mut catalog.official,
            &config.routes.official.model,
            &saved.official,
        ),
        (
            relay,
            &mut catalog.relay,
            &config.routes.relay.model,
            &saved.relay,
        ),
    ] {
        match result {
            Ok(discovered) => *models = discovered,
            Err(error) => {
                *models = cached.clone();
                catalog.warnings.push(error.to_string());
            }
        }
        if !configured.is_empty() && !models.contains(configured) {
            models.insert(0, configured.clone());
        }
    }
    catalog.qoder_details = qoder::model_details(config);
    if catalog.qoder_details.is_empty() {
        catalog.qoder_details = saved.qoder_details;
    }
    if config.workbuddy.enabled {
        for region in ["cn", "global"] {
            match workbuddy::account_action(config, data, "models", region).await {
                Ok(value) => {
                    let models =
                        serde_json::from_value::<Vec<CreditModelInfo>>(value["models"].clone())
                            .unwrap_or_default();
                    catalog.workbuddy.insert(region.into(), models);
                    if value["loggedIn"] == false {
                        catalog
                            .warnings
                            .push(format!("WorkBuddy {region} 未检测到当前登录"));
                    }
                }
                Err(_) => {
                    catalog.workbuddy.insert(
                        region.into(),
                        saved.workbuddy.get(region).cloned().unwrap_or_default(),
                    );
                    catalog
                        .warnings
                        .push(format!("WorkBuddy {region} 目录读取失败，保留已缓存列表"));
                }
            }
        }
    }
    for (models, route) in [
        (&mut catalog.official, &config.routes.official),
        (&mut catalog.relay, &config.routes.relay),
    ] {
        let mut configured: Vec<_> = route.model_prices.keys().cloned().collect();
        configured.sort();
        for model in configured {
            if !models.contains(&model) {
                models.push(model);
            }
        }
    }
    if let Err(error) = catalog_cache::save(data, config, &catalog) {
        catalog
            .warnings
            .push(format!("模型目录缓存未保存：{error}"));
    }
    catalog
}

pub fn cached_model_catalog(config: &ProviderConfig, data: &Path) -> ModelCatalog {
    catalog_cache::load(data, config)
}

pub fn remember_connection_models(
    data: &Path,
    config: &ProviderConfig,
    status: &ConnectionStatus,
) -> Result<()> {
    let mut catalog = catalog_cache::load(data, config);
    match status.route.as_str() {
        "official" => catalog.official = status.models.clone(),
        "relay" => catalog.relay = status.models.clone(),
        _ => return Ok(()),
    }
    catalog_cache::save(data, config, &catalog)
}

pub async fn workbuddy_account(
    config: &ProviderConfig,
    data: &Path,
    operation: &str,
    region: &str,
) -> Result<Value> {
    workbuddy::account_action(config, data, operation, region).await
}

pub async fn test_connection(config: &ProviderConfig, route: &str) -> Result<ConnectionStatus> {
    if let Some(id) = route.strip_prefix("api:") {
        api::test_connection(connection(config, id)?, route).await
    } else {
        deepseek::test_connection(config, route).await
    }
}

fn credential(route: &str) -> Result<keyring::Entry> {
    ensure!(
        matches!(route, "official" | "relay"),
        "未知的 DeepSeek 通道"
    );
    #[cfg(windows)]
    return keyring::Entry::new("code-reader.deepseek", route)
        .map_err(|_| anyhow::anyhow!("无法打开 Windows 凭据管理器"));
    #[cfg(not(windows))]
    bail!("DeepSeek 密钥存储需要 Windows 凭据管理器")
}

pub fn save_secret(route: &str, key: &str) -> Result<()> {
    let entry = credential(route)?;
    if key.is_empty() {
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => {}
            Err(_) => bail!("无法删除 DeepSeek 凭据"),
        }
    } else {
        ensure!(
            key.bytes().all(|byte| byte.is_ascii_graphic()),
            "DeepSeek 密钥包含空格或控制字符"
        );
        entry
            .set_password(key)
            .map_err(|_| anyhow::anyhow!("无法保存 DeepSeek 凭据"))?;
    }
    deepseek::invalidate_models(route);
    Ok(())
}

fn secret(route: &str) -> Result<Option<String>> {
    match credential(route)?.get_password() {
        Ok(key) => Ok(Some(key)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(_) => bail!("无法读取 DeepSeek 凭据"),
    }
}

pub fn has_secret(route: &str) -> Result<bool> {
    Ok(secret(route)?.is_some())
}

pub fn save_config_secret(config: &ProviderConfig, route: &str, key: &str) -> Result<()> {
    if let Some(id) = route.strip_prefix("api:") {
        api::save_secret(connection(config, id)?, key)
    } else {
        save_secret(route, key)
    }
}

pub fn has_config_secret(config: &ProviderConfig, route: &str) -> Result<bool> {
    if let Some(id) = route.strip_prefix("api:") {
        Ok(api::secret(connection(config, id)?)?.is_some())
    } else {
        has_secret(route)
    }
}

pub fn validate_connection_changes(old: &ProviderConfig, new: &ProviderConfig) -> Result<()> {
    for route in ["official", "relay"] {
        if route_config(old, route)?.base_url != route_config(new, route)?.base_url
            && has_secret(route)?
        {
            bail!("修改 DeepSeek {route} 地址前请清空该通道密钥，保存新地址后重新填写");
        }
    }
    for before in &old.connections {
        let changed = match new.connections.iter().find(|after| after.id == before.id) {
            Some(after) => api::credential_identity(before)? != api::credential_identity(after)?,
            None => true,
        };
        if changed && api::secret(before)?.is_some() {
            bail!("更改 API 连接地址或协议、删除连接前，请先清空该连接的密钥");
        }
    }
    Ok(())
}

pub async fn read_usage(config: &ProviderConfig, work_dir: &Path) -> Result<UsageReading> {
    qoder::read_usage(config, work_dir).await
}

pub fn read_usage_worker(config: &ProviderConfig, work_dir: &Path) -> Result<UsageReading> {
    #[cfg(windows)]
    return qoder::usage_in_pty(config, work_dir);
    #[cfg(not(windows))]
    {
        let _ = (config, work_dir);
        bail!("Qoder 额度自动读取需要 Windows 终端，请手动录入")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_deepseek_route_quotes_project_and_daily_models_at_their_own_prices() {
        let mut config = ProviderConfig::default();
        config.routes.official.model_prices.insert(
            "deepseek-v4-pro".into(),
            ModelPrice {
                input_per_million: Some(1.32),
                output_per_million: Some(3.96),
            },
        );
        config.routes.official.model_prices.insert(
            "deepseek-flash".into(),
            ModelPrice {
                input_per_million: Some(0.30),
                output_per_million: Some(1.20),
            },
        );
        let mut choice = ProviderChoice {
            provider: "deepseek".into(),
            route: "official".into(),
            model: "deepseek-v4-pro".into(),
        };
        let project = quote(&config, &choice, "同一段代码").unwrap();
        choice.model = "deepseek-flash".into();
        let daily = quote(&config, &choice, "同一段代码").unwrap();
        assert!(project.estimated_max_cost.unwrap() > daily.estimated_max_cost.unwrap());
        assert_eq!(project.destination, daily.destination);
        choice.model = "unpriced".into();
        assert!(quote(&config, &choice, "同一段代码").is_err());
    }

    #[test]
    fn old_settings_gain_empty_connections_and_role_bindings() {
        let config: ProviderConfig = serde_json::from_str(r#"{"qoderModel":"Efficient"}"#).unwrap();
        assert!(config.connections.is_empty());
        assert!(config.role_bindings.project.is_none());
        assert!(config.role_bindings.daily.is_none());
        assert!(validate_config(&config).is_ok());
    }

    #[test]
    fn removed_workbuddy_choice_cannot_generate_but_old_settings_still_load() {
        let mut config = ProviderConfig::default();
        config.workbuddy.enabled = true;
        let mut choice = ProviderChoice {
            provider: "workbuddy".into(),
            route: "global".into(),
            model: "gpt-6.1-sol".into(),
        };
        config.role_bindings.daily = Some(choice.clone());
        assert!(validate_config(&config).is_ok());
        assert!(quote(&config, &choice, "fixture").is_err());
        choice.model = "deepseek-v4.1-flash".into();
        assert!(quote(&config, &choice, "fixture").is_ok());
    }

    #[test]
    fn api_quote_is_bound_to_model_and_contains_the_exact_destination() {
        let mut config = ProviderConfig::default();
        let choice = ProviderChoice {
            provider: "api".into(),
            route: "gateway".into(),
            model: "priced-model".into(),
        };
        config.connections.push(ApiConnection {
            id: choice.route.clone(),
            name: "Gateway".into(),
            protocol: ApiProtocol::Responses,
            base_url: "https://gateway.example/v1/".into(),
            model: choice.model.clone(),
            input_per_million: Some(1.0),
            output_per_million: Some(2.0),
            currency: "USD".into(),
            ..ApiConnection::default()
        });
        config.role_bindings.daily = Some(choice.clone());
        let messages = [
            ChatMessage {
                role: "user".into(),
                content: "before".into(),
            },
            ChatMessage {
                role: "assistant".into(),
                content: "answer".into(),
            },
            ChatMessage {
                role: "user".into(),
                content: "next".into(),
            },
        ];
        let transcript = transcript_prompt("system", &messages).unwrap();
        assert!(transcript.contains("\"role\":\"assistant\",\"content\":\"answer\""));
        let quote = quote(&config, &choice, &transcript).unwrap();
        assert!(quote.requires_confirmation);
        assert_eq!(
            quote.destination.as_deref(),
            Some("https://gateway.example/v1/responses")
        );
        assert_eq!(quote.estimated_input_tokens, transcript.len() as u64 + 32);
        let unmatched = ProviderChoice {
            model: "unpriced-model".into(),
            ..choice
        };
        assert!(super::quote(&config, &unmatched, &transcript).is_err());
    }

    #[test]
    fn price_is_tied_to_independent_route_and_model() {
        let mut config = ProviderConfig::default();
        config.routes.official.model = "deepseek".into();
        config.routes.official.input_per_million = Some(1.0);
        config.routes.official.output_per_million = Some(2.0);
        config.routes.relay.base_url = "https://relay.example/v1".into();
        config.routes.relay.model = "other-alias".into();
        config
            .project_policies
            .insert("root".into(), "officialOnly".into());
        let mut choice = ProviderChoice {
            provider: "deepseek".into(),
            route: "official".into(),
            model: "deepseek".into(),
        };
        assert!(quote(&config, &choice, "示例")
            .unwrap()
            .estimated_max_cost
            .is_some());
        choice.route = "relay".into();
        assert!(quote(&config, &choice, "示例").is_err());
        assert!(validate_project_policy(&config, "root", &choice).is_err());
        choice.provider = "qoder".into();
        choice.route = "official".into();
        assert!(validate_project_policy(&config, "root", &choice).is_err());
    }
}
