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
            max_output_tokens: 30000,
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
    pub allow_unknown_pricing: bool,
    pub id: String,
    pub name: String,
    pub protocol: ApiProtocol,
    pub base_url: String,
    pub model: String,
    pub models: Vec<String>,
    // 一个连接可以按模型分别定价；扩展与管理器都用 modelPrices 判断哪些模型可选。
    // 缺了这段映射，保存设置时会静默丢掉这些单价，已选模型就再也报不出价。
    pub model_prices: HashMap<String, ModelPrice>,
    pub input_per_million: Option<f64>,
    pub output_per_million: Option<f64>,
    pub cache_hit_per_million: Option<f64>,
    pub currency: String,
    pub omit_stream_options: bool,
    pub legacy_max_tokens: bool,
}

impl ApiConnection {
    fn catalog_models(&self) -> Vec<String> {
        let mut models = vec![self.model.clone()];
        for model in self.models.iter().chain(self.model_prices.keys()) {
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
    pub thinking_effort: ThinkingEffort,
    pub allow_unknown_pricing: bool,
    pub base_url: String,
    pub model: String,
    pub input_per_million: Option<f64>,
    pub output_per_million: Option<f64>,
    pub cache_hit_per_million: Option<f64>,
    pub currency: String,
    pub model_prices: HashMap<String, ModelPrice>,
    // Some OpenAI-compatible servers reject stream_options and only return text.
    pub omit_stream_options: bool,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ThinkingEffort {
    #[default]
    None,
    Low,
    High,
    Max,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ModelPrice {
    pub input_per_million: Option<f64>,
    pub output_per_million: Option<f64>,
    pub cache_hit_per_million: Option<f64>,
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
    pub must_confirm: bool,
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
    /// 请求是否可能已送达上游并产生费用；false 时调用方按“未发送”结算，不占用预算。
    pub possibly_billed: bool,
}

impl std::fmt::Display for RequestFailure {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for RequestFailure {}

fn request_failure(message: impl Into<String>, usage: Usage) -> anyhow::Error {
    request_failure_with(message, usage, true)
}

fn request_failure_with(
    message: impl Into<String>,
    usage: Usage,
    possibly_billed: bool,
) -> anyhow::Error {
    RequestFailure {
        message: message.into(),
        usage,
        possibly_billed,
    }
    .into()
}

/// 明确未发起上游请求的失败：调用方据此记为“未发送”，不按未知费用占用预算。
pub fn request_not_sent(message: impl Into<String>, usage: Usage) -> anyhow::Error {
    request_failure_with(message, usage, false)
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

fn validate_cache_hit_price(cache_hit: Option<f64>) -> Result<()> {
    if let Some(price) = cache_hit {
        ensure!(
            price.is_finite() && price >= 0.0,
            "缓存命中单价必须是非负有限数字"
        );
    }
    Ok(())
}

fn validate_pricing(
    input: Option<f64>,
    output: Option<f64>,
    cache_hit: Option<f64>,
    currency: &str,
) -> Result<()> {
    for price in [input, output].into_iter().flatten() {
        ensure!(
            price.is_finite() && price >= 0.0,
            "模型单价必须是非负有限数字"
        );
    }
    validate_cache_hit_price(cache_hit)?;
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

/// 单次请求的校验：只检查本次真正会用到的通道、连接、模型和预算。
/// 保存配置与启动时仍用 validate_config 检查整份配置；但如果把整份检查搬到发送路径上，
/// 别处一条过期设置（例如旧角色指向已删除的连接）就会让本次本来有效的选择也无法使用。
fn validate_request(config: &ProviderConfig, choice: &ProviderChoice) -> Result<()> {
    ensure!(
        (1..=65536).contains(&config.max_output_tokens),
        "最大输出须在 1 到 65536 tokens 之间"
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
    validate_choice(config, choice)?;
    match choice.provider.as_str() {
        // 区域决定实际调用的官方/国内入口，非法值不能被当成国际版继续发送。
        "qoder" => {
            ensure!(
                matches!(config.qoder_region.as_str(), "international" | "cn"),
                "未知的 Qoder 区域"
            );
        }
        "deepseek" => {
            let route = route_config(config, &choice.route)?;
            validate_pricing(
                route.input_per_million,
                route.output_per_million,
                route.cache_hit_per_million,
                &route.currency,
            )?;
            if let Some(price) = route.model_prices.get(&choice.model) {
                // 输入/输出单价的非法值仍由报价阶段给出具体模型提示，这里只补查命中价。
                validate_cache_hit_price(price.cache_hit_per_million)?;
            }
        }
        "api" => {
            let connection = connection(config, &choice.route)?;
            validate_pricing(
                connection.input_per_million,
                connection.output_per_million,
                connection.cache_hit_per_million,
                &connection.currency,
            )?;
            if let Some(price) = connection.model_prices.get(&choice.model) {
                validate_cache_hit_price(price.cache_hit_per_million)?;
            }
        }
        _ => {}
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
        (1..=65536).contains(&config.max_output_tokens),
        "最大输出须在 1 到 65536 tokens 之间"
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
            route.cache_hit_per_million,
            &route.currency,
        )?;
        for (model, price) in &route.model_prices {
            ensure!(valid_model(model), "DeepSeek 模型名称无效");
            validate_pricing(
                price.input_per_million,
                price.output_per_million,
                price.cache_hit_per_million,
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
            connection.cache_hit_per_million,
            &connection.currency,
        )?;
        // 连接内每个模型的价格与通道价格同一套规则，避免存进无法估算或无法显示的条目。
        for (model, price) in &connection.model_prices {
            ensure!(valid_model(model), "API 模型名称无效");
            validate_pricing(
                price.input_per_million,
                price.output_per_million,
                price.cache_hit_per_million,
                &connection.currency,
            )?;
        }
    }
    for choice in [&config.role_bindings.project, &config.role_bindings.daily]
        .into_iter()
        .flatten()
    {
        validate_choice(config, choice)?;
    }
    Ok(())
}

/// 策略只限制发送通道；未知策略值按普通处理，保持与旧配置兼容。
fn enforce_project_policy(policy: &str, choice: &ProviderChoice) -> Result<()> {
    match policy {
        "localOnly" => bail!("该项目仅允许本地模型，M1 未接入本地模型"),
        "officialOnly" if choice.provider != "deepseek" || choice.route != "official" => {
            bail!("该项目仅允许 DeepSeek 官方通道")
        }
        _ => Ok(()),
    }
}

fn policy_restrictiveness(policy: &str) -> u8 {
    match policy {
        "localOnly" => 2,
        "officialOnly" => 1,
        _ => 0,
    }
}

fn same_project_root(left: &Path, right: &Path) -> bool {
    #[cfg(windows)]
    {
        // Windows 路径不区分大小写；规范化后仍可能因盘符/大小写写法不同而文本不等。
        left.to_string_lossy()
            .eq_ignore_ascii_case(&right.to_string_lossy())
    }
    #[cfg(not(windows))]
    {
        left == right
    }
}

pub fn validate_project_policy(
    config: &ProviderConfig,
    root: &str,
    choice: &ProviderChoice,
) -> Result<()> {
    // 精确键优先：管理器保存策略时写当前根路径，遗留别名不应覆盖用户后来的选择。
    if let Some(policy) = config.project_policies.get(root) {
        return enforce_project_policy(policy, choice);
    }
    // 迁移或外部工具可能留下未规范化、大小写不同的旧键；把两侧都规范化后比较，
    // 原始路径与规范路径就能互相命中。无法访问或无效的路径直接跳过，不中断请求。
    let Ok(canonical_root) = std::fs::canonicalize(root) else {
        return Ok(());
    };
    let matched = config
        .project_policies
        .iter()
        .filter_map(|(key, policy)| {
            let canonical_key = std::fs::canonicalize(key).ok()?;
            same_project_root(&canonical_key, &canonical_root).then_some(policy.as_str())
        })
        .max_by_key(|policy| policy_restrictiveness(policy));
    match matched {
        Some(policy) => enforce_project_policy(policy, choice),
        None => Ok(()),
    }
}

pub fn quote(config: &ProviderConfig, choice: &ProviderChoice, prompt: &str) -> Result<Quote> {
    validate_request(config, choice)?;
    ensure!(
        choice.provider != "workbuddy" || workbuddy::is_chinese_model(&choice.model),
        "WorkBuddy 当前只保留中国厂商模型，已保存的 {} 不在其中，请求未发送；请在管理器中改选保留的模型并重新保存角色，不会自动替换成别的模型",
        choice.model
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
            let allow_unknown = choice.route == "relay" && route.allow_unknown_pricing
                && (choice.model == route.model || route.model_prices.contains_key(&choice.model));
            let estimated = quote_cost(
                deepseek_prices(route, &choice.model),
                input,
                u64::from(output),
                allow_unknown,
            )
            .map_err(|gap| anyhow::anyhow!(deepseek_gap_message(choice, gap)))?;
            let destination_label = if choice.route == "relay" {
                "第三方中转"
            } else {
                "DeepSeek 官方"
            };
            let note = format!("代码将发送到{destination_label}（{}）。用输入字节数估算 tokens，按未命中缓存与最大输出计算，实际结算以通道计费为准。",destination.as_deref().unwrap_or(""));
            let currency = (!route.currency.is_empty()).then(|| route.currency.clone());
            (estimated, currency, note)
        }
        "api" => {
            let connection = connection(config, &choice.route)?;
            ensure!(
                connection.protocol != ApiProtocol::Responses || output >= 16,
                "Responses API 的最大输出须至少为 16 tokens"
            );
            let endpoint = api::endpoint(connection)?.to_string();
            let allow_unknown = connection.allow_unknown_pricing
                && connection.catalog_models().contains(&choice.model);
            let estimated = quote_cost(
                api_prices(connection, &choice.model),
                input,
                u64::from(output),
                allow_unknown,
            )
            .map_err(|gap| anyhow::anyhow!(api_gap_message(choice, connection, gap)))?;
            let note = format!("代码将发送到 {}（{endpoint}）。用输入字节数估算 tokens，按配置单价和最大输出估算，实际结算以服务商计费为准。", connection.name);
            destination = Some(endpoint);
            (estimated, Some(connection.currency.clone()), note)
        }
        _ => unreachable!("choice validated"),
    };
    let must_confirm = estimated_max_cost.is_none() && matches!(choice.provider.as_str(), "deepseek" | "api");
    // 任何无法给出估算上限的通道（未知费用中转/API 与按 credits 计费的 Qoder/WorkBuddy）
    // 都不能参与金额预算核算；在报价阶段直接拒绝，不进入确认或发送。
    ensure!(
        estimated_max_cost.is_some()
            || (config.daily_limit.is_none() && config.monthly_limit.is_none()),
        "当前通道按实际 credits 或未知单价计费，无法用已设置的金额预算核算；请在管理器取消日/月金额预算，或改用可估算单价的通道后再发送"
    );
    let note = if must_confirm {
        format!("{note} 已启用按倍率/未知费用模式：无法预估金额，必须逐次确认；实际账单以服务商为准，本地未核算费用保留为未知。")
    } else { note };
    Ok(Quote {
        provider: choice.provider.clone(),
        route: choice.route.clone(),
        model: choice.model.clone(),
        estimated_input_tokens: input,
        max_output_tokens: output,
        estimated_max_cost,
        currency,
        requires_confirmation: true,
        must_confirm,
        destination,
        note,
    })
}

/// 无法估算价格时的具体缺口。报价拒绝必须说清缺哪一项，
/// 否则用户只能看到“配置不一致”，不知道该改模型、价格还是币种。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PriceGap {
    Currency,
    Model,
    InputPrice,
    OutputPrice,
    Invalid,
}

/// 取该通道/模型实际生效的单价对；目录里的模型 ID 不会自动带价格。
fn priced_pair(
    currency: &str,
    found: Option<(Option<f64>, Option<f64>)>,
) -> std::result::Result<(f64, f64), PriceGap> {
    if currency.is_empty() {
        return Err(PriceGap::Currency);
    }
    let (input, output) = found.ok_or(PriceGap::Model)?;
    for value in [input, output].into_iter().flatten() {
        if !value.is_finite() || value < 0.0 {
            return Err(PriceGap::Invalid);
        }
    }
    match (input, output) {
        (Some(input), Some(output)) => Ok((input, output)),
        (None, _) => Err(PriceGap::InputPrice),
        (_, None) => Err(PriceGap::OutputPrice),
    }
}

fn deepseek_prices(
    route: &RouteConfig,
    model: &str,
) -> std::result::Result<(f64, f64), PriceGap> {
    let found = if let Some(price) = route.model_prices.get(model) {
        Some((price.input_per_million, price.output_per_million))
    } else if model == route.model {
        Some((route.input_per_million, route.output_per_million))
    } else {
        None
    };
    priced_pair(&route.currency, found)
}

fn api_prices(
    connection: &ApiConnection,
    model: &str,
) -> std::result::Result<(f64, f64), PriceGap> {
    // 与扩展/管理器的可选模型算法同口径：模型自己的单价优先，连接默认模型用连接级单价。
    let found = if let Some(price) = connection.model_prices.get(model) {
        Some((price.input_per_million, price.output_per_million))
    } else if model == connection.model {
        Some((connection.input_per_million, connection.output_per_million))
    } else {
        None
    };
    priced_pair(&connection.currency, found)
}

/// 命中价与输入/输出单价同一优先级：模型价格条目命中时完全以它为准，不再回退到通道默认。
fn deepseek_hit_price(route: &RouteConfig, model: &str) -> Option<f64> {
    if let Some(price) = route.model_prices.get(model) {
        price.cache_hit_per_million
    } else if model == route.model {
        route.cache_hit_per_million
    } else {
        None
    }
}

fn api_hit_price(connection: &ApiConnection, model: &str) -> Option<f64> {
    if let Some(price) = connection.model_prices.get(model) {
        price.cache_hit_per_million
    } else if model == connection.model {
        connection.cache_hit_per_million
    } else {
        None
    }
}

fn priced_cost(
    prices: std::result::Result<(f64, f64), PriceGap>,
    input: u64,
    output: u64,
) -> std::result::Result<f64, PriceGap> {
    let (input_price, output_price) = prices?;
    let cost =
        (input as f64 / 1_000_000.0) * input_price + (output as f64 / 1_000_000.0) * output_price;
    if cost.is_finite() {
        Ok(cost)
    } else {
        Err(PriceGap::Invalid)
    }
}

fn quote_cost(
    prices: std::result::Result<(f64, f64), PriceGap>,
    input: u64,
    output: u64,
    allow_unknown: bool,
) -> std::result::Result<Option<f64>, PriceGap> {
    match priced_cost(prices, input, output) {
        Ok(cost) => Ok(Some(cost)),
        // 只对显式启用的已配置模型放行缺价；非法数字仍是配置错误。
        Err(gap) if allow_unknown && gap != PriceGap::Invalid => Ok(None),
        Err(gap) => Err(gap),
    }
}

/// 用实际返回的 tokens 结算估算费用。配置了命中价且上游返回命中量时按命中/未命中拆分；
/// 未配置命中价或上游没有命中明细时，仍按全部输入走未命中价保守估算，不把缺失当免费。
fn settle_cost(
    prices: std::result::Result<(f64, f64), PriceGap>,
    hit_price: Option<f64>,
    input: Option<u64>,
    output: Option<u64>,
    cache_hit: Option<u64>,
    cache_miss: Option<u64>,
) -> Option<f64> {
    let (input_price, output_price) = prices.ok()?;
    let (input, output) = (input?, output?);
    let hit_price = hit_price.filter(|price| price.is_finite() && *price >= 0.0);
    let cost = match (hit_price, cache_hit) {
        (Some(hit_price), Some(cache_hit)) => {
            let miss = cache_miss.unwrap_or_else(|| input.saturating_sub(cache_hit));
            (miss as f64 / 1_000_000.0) * input_price
                + (cache_hit as f64 / 1_000_000.0) * hit_price
                + (output as f64 / 1_000_000.0) * output_price
        }
        _ => {
            (input as f64 / 1_000_000.0) * input_price
                + (output as f64 / 1_000_000.0) * output_price
        }
    };
    cost.is_finite().then_some(cost)
}

fn deepseek_gap_message(choice: &ProviderChoice, gap: PriceGap) -> String {
    let label = if choice.route == "relay" {
        "DeepSeek 中转"
    } else {
        "DeepSeek 官方"
    };
    let model = &choice.model;
    match gap {
        PriceGap::Currency => format!(
            "{label}还没有可用币种，费用无法估算，请求未发送：请在管理器中为该通道选择币种（如 USD 或 CNY）并保存。币种空白不等于免费。"
        ),
        PriceGap::Model => format!(
            "{label}没有为模型 {model} 配置价格，请求未发送：请在管理器的该通道中为 {model} 填写每百万 tokens 的输入/输出单价并保存，或把该通道的默认模型设为 {model} 后填写通道单价。读取模型目录不会自动补价格。"
        ),
        PriceGap::InputPrice => format!(
            "{label}的模型 {model} 缺少输入单价，请求未发送：请补齐每百万 tokens 的输入单价并保存。"
        ),
        PriceGap::OutputPrice => format!(
            "{label}的模型 {model} 缺少输出单价，请求未发送：请补齐每百万 tokens 的输出单价并保存。"
        ),
        PriceGap::Invalid => format!(
            "{label}的模型 {model} 单价不是有效的非负数字，请求未发送：请重新填写单价并保存。"
        ),
    }
}

fn api_gap_message(
    choice: &ProviderChoice,
    connection: &ApiConnection,
    gap: PriceGap,
) -> String {
    let name = &connection.name;
    match gap {
        PriceGap::Currency => format!(
            "API 连接「{name}」还没有可用币种，费用无法估算，请求未发送：请为该连接选择币种并保存。"
        ),
        PriceGap::Model => format!(
            "API 连接「{name}」没有为模型 {} 配置价格，请求未发送：请在该连接的模型价格里为 {} 填写每百万 tokens 的输入/输出单价并保存，或把连接的模型设为 {} 后填写连接单价。不会自动换用别的模型。",
            choice.model, choice.model, choice.model
        ),
        // 连接的单价只对应连接自身的模型，提示里用该模型名，避免让用户去改一个不存在的“模型映射”。
        PriceGap::InputPrice => format!(
            "API 连接「{name}」的模型 {} 缺少输入单价，请求未发送：请补齐每百万 tokens 的输入单价并保存。",
            choice.model
        ),
        PriceGap::OutputPrice => format!(
            "API 连接「{name}」的模型 {} 缺少输出单价，请求未发送：请补齐每百万 tokens 的输出单价并保存。",
            choice.model
        ),
        PriceGap::Invalid => format!(
            "API 连接「{name}」的单价不是有效的非负数字，请求未发送：请重新填写单价并保存。"
        ),
    }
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
                ..Default::default()
            },
        );
        config.routes.official.model_prices.insert(
            "deepseek-flash".into(),
            ModelPrice {
                input_per_million: Some(0.30),
                output_per_million: Some(1.20),
                ..Default::default()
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

    #[test]
    fn a_stale_role_or_unused_route_does_not_block_an_otherwise_priced_choice() {
        let mut config = ProviderConfig::default();
        config.routes.official.model = "deepseek-v4-pro".into();
        config.routes.official.input_per_million = Some(1.32);
        config.routes.official.output_per_million = Some(3.96);
        // 旧角色指向已删除的连接；中转地址也不是合法的 HTTPS 目的地。
        config.role_bindings.daily = Some(ProviderChoice {
            provider: "api".into(),
            route: "removed-connection".into(),
            model: "old-model".into(),
        });
        config.routes.relay.base_url = "http://relay.example".into();
        // 保存配置与启动时仍旧拒绝这份有问题的配置。
        assert!(validate_config(&config).is_err());
        // 但本次真正要发送的选择本身是完整的，不能被别处的历史问题拖住。
        let choice = ProviderChoice {
            provider: "deepseek".into(),
            route: "official".into(),
            model: "deepseek-v4-pro".into(),
        };
        let priced = quote(&config, &choice, "同一段代码").unwrap();
        assert!(priced.estimated_max_cost.is_some());
        assert_eq!(
            priced.destination.as_deref(),
            Some("https://api.deepseek.com/chat/completions")
        );
        // 本次真要用到的通道自己有问题时仍然拒绝，校验没有被整体放松。
        let relay = ProviderChoice {
            route: "relay".into(),
            model: "deepseek-v4.1-flash".into(),
            ..choice.clone()
        };
        assert!(quote(&config, &relay, "同一段代码").is_err());
    }

    #[test]
    fn price_gaps_name_the_channel_the_model_and_the_missing_field() {
        let mut config = ProviderConfig::default();
        let choice = ProviderChoice {
            provider: "deepseek".into(),
            route: "official".into(),
            model: "deepseek-v4-pro".into(),
        };
        // 目录里能选到模型 ID，但通道还没有价格：提示必须点名模型和补救办法。
        let message = quote(&config, &choice, "示例").unwrap_err().to_string();
        assert!(message.contains("DeepSeek 官方"), "{message}");
        assert!(message.contains("deepseek-v4-pro"), "{message}");
        assert!(message.contains("读取模型目录不会自动补价格"), "{message}");
        // 缺输出单价和缺币种要分开说，不能合并成“配置不一致”。
        config.routes.official.model_prices.insert(
            "deepseek-v4-pro".into(),
            ModelPrice {
                input_per_million: Some(1.0),
                output_per_million: None,
                ..Default::default()
            },
        );
        let message = quote(&config, &choice, "示例").unwrap_err().to_string();
        assert!(message.contains("输出单价"), "{message}");
        config.routes.official.currency = String::new();
        let message = quote(&config, &choice, "示例").unwrap_err().to_string();
        assert!(message.contains("币种"), "{message}");
        // 补齐后同一选择可以报价：被拒的是价格缺口，不是选择本身失效。
        config.routes.official.currency = "USD".into();
        config.routes.official.model_prices.insert(
            "deepseek-v4-pro".into(),
            ModelPrice {
                input_per_million: Some(1.0),
                output_per_million: Some(2.0),
                ..Default::default()
            },
        );
        assert!(quote(&config, &choice, "示例")
            .unwrap()
            .estimated_max_cost
            .is_some());
        // 模型价里的非法输入/输出单价仍由报价缺口点名具体模型，不被笼统的配置错误盖住。
        config.routes.official.model_prices.insert(
            "deepseek-v4-pro".into(),
            ModelPrice {
                input_per_million: Some(-1.0),
                output_per_million: Some(2.0),
                ..Default::default()
            },
        );
        let message = quote(&config, &choice, "示例").unwrap_err().to_string();
        assert!(message.contains("单价不是有效的非负数字"), "{message}");
    }

    #[test]
    fn api_choice_outside_the_priced_model_names_the_model_to_price() {
        let mut config = ProviderConfig::default();
        config.connections.push(ApiConnection {
            id: "gateway".into(),
            name: "Gateway".into(),
            protocol: ApiProtocol::ChatCompletions,
            base_url: "https://gateway.example/v1/".into(),
            model: "primary-model".into(),
            models: vec!["secondary-model".into()],
            input_per_million: Some(1.0),
            output_per_million: Some(2.0),
            currency: "USD".into(),
            ..ApiConnection::default()
        });
        let secondary = ProviderChoice {
            provider: "api".into(),
            route: "gateway".into(),
            model: "secondary-model".into(),
        };
        // 目录里出现了这个模型，但连接还没给它定价：提示必须点名模型并说明去哪里补。
        let message = quote(&config, &secondary, "示例").unwrap_err().to_string();
        assert!(message.contains("Gateway"), "{message}");
        assert!(message.contains("secondary-model"), "{message}");
        // 不再让用户去找一个 API 连接根本没有的“模型映射”表。
        assert!(!message.contains("模型映射"), "{message}");
        // 给该模型单独定价后就与 DeepSeek 通道同口径：按它自己的单价报价。
        config.connections[0].model_prices.insert(
            "secondary-model".into(),
            ModelPrice {
                input_per_million: Some(3.0),
                output_per_million: Some(4.0),
                ..Default::default()
            },
        );
        let priced = quote(&config, &secondary, "示例").unwrap();
        let expected = (priced.estimated_input_tokens as f64 / 1_000_000.0) * 3.0
            + (f64::from(priced.max_output_tokens) / 1_000_000.0) * 4.0;
        assert!((priced.estimated_max_cost.unwrap() - expected).abs() < 1e-9);
        // 未定价的第三个模型仍然只允许默认模型，不会借用别的模型的单价。
        let unknown = ProviderChoice {
            model: "unpriced-model".into(),
            ..secondary
        };
        assert!(quote(&config, &unknown, "示例").is_err());
    }

    #[test]
    fn api_per_model_prices_survive_saving_settings() {
        // 扩展与管理器把 API 的每模型单价写在 connections[].modelPrices 里；
        // 后端若没有对应字段，保存时会静默丢掉，已选模型下次就报不出价。
        let config: ProviderConfig = serde_json::from_str(
            r#"{"connections":[{"id":"gateway","name":"Gateway","protocol":"chatCompletions",
                "baseUrl":"https://gateway.example/v1","model":"primary","models":["secondary"],
                "inputPerMillion":1.0,"outputPerMillion":2.0,"currency":"USD",
                "modelPrices":{"secondary":{"inputPerMillion":3.0,"outputPerMillion":4.0}}}]}"#,
        )
        .unwrap();
        assert_eq!(
            config.connections[0]
                .model_prices
                .get("secondary")
                .and_then(|price| price.input_per_million),
            Some(3.0)
        );
        let restored: ProviderConfig =
            serde_json::from_slice(&serde_json::to_vec(&config).unwrap()).unwrap();
        assert_eq!(restored.connections[0].model_prices.len(), 1);
        assert_eq!(
            restored.connections[0].catalog_models(),
            vec!["primary".to_owned(), "secondary".to_owned()]
        );
        let choice = ProviderChoice {
            provider: "api".into(),
            route: "gateway".into(),
            model: "secondary".into(),
        };
        assert!(quote(&restored, &choice, "示例")
            .unwrap()
            .estimated_max_cost
            .is_some());
    }
    #[test]
    fn unknown_relay_pricing_requires_opt_in_confirmation_and_no_money_budget() {
        let mut config = ProviderConfig::default();
        config.routes.relay.base_url = "https://relay.example/v1".into();
        config.routes.relay.model = "relay-model".into();
        let choice = ProviderChoice { provider: "deepseek".into(), route: "relay".into(), model: "relay-model".into() };
        assert!(quote(&config, &choice, "demo").is_err());
        config.routes.relay.allow_unknown_pricing = true;
        let result = quote(&config, &choice, "demo").unwrap();
        assert!(result.estimated_max_cost.is_none());
        assert!(result.must_confirm);
        assert!(result.note.contains("未知"));
        config.daily_limit = Some(1.0);
        let message = quote(&config, &choice, "demo").unwrap_err().to_string();
        assert!(message.contains("金额预算"), "{message}");
        assert!(message.contains("实际 credits 或未知单价"), "{message}");
        config.daily_limit = None;
        config.monthly_limit = Some(1.0);
        assert!(quote(&config, &choice, "demo").is_err());
        config.monthly_limit = None;
        let unlisted = ProviderChoice { model: "not-configured".into(), ..choice };
        assert!(quote(&config, &unlisted, "demo").is_err());
    }

    #[test]
    fn credit_billed_channels_reject_money_budgets_without_becoming_must_confirm() {
        let mut config = ProviderConfig::default();
        config.workbuddy.enabled = true;
        let choices = [
            ProviderChoice {
                provider: "qoder".into(),
                route: "official".into(),
                model: "Efficient".into(),
            },
            ProviderChoice {
                provider: "workbuddy".into(),
                route: "cn".into(),
                model: "deepseek-v4.1-flash".into(),
            },
        ];
        for choice in &choices {
            let quoted = quote(&config, choice, "demo").unwrap();
            assert!(quoted.estimated_max_cost.is_none());
            assert!(
                !quoted.must_confirm,
                "{} 不是按倍率未知费用模式",
                choice.provider
            );
            for (daily, monthly) in [
                (Some(1.0), None),
                (None, Some(1.0)),
                (Some(1.0), Some(1.0)),
            ] {
                config.daily_limit = daily;
                config.monthly_limit = monthly;
                let message = quote(&config, choice, "demo").unwrap_err().to_string();
                assert!(message.contains("金额预算"), "{message}");
                assert!(message.contains("实际 credits"), "{message}");
            }
            config.daily_limit = None;
            config.monthly_limit = None;
        }
    }

    #[test]
    fn failure_helpers_keep_usage_and_billing_certainty_for_callers() {
        let usage = Usage {
            input_tokens: Some(3),
            ..Usage::default()
        };
        // app.rs 通过 downcast 读取 usage 与 possibly_billed；Display 仍只给出原始提示。
        let failure = request_failure("发送后失败", usage.clone())
            .downcast::<RequestFailure>()
            .unwrap();
        assert!(failure.possibly_billed);
        assert_eq!(failure.usage.input_tokens, Some(3));
        assert_eq!(failure.to_string(), "发送后失败");
        let failure = request_not_sent("发送前失败", usage)
            .downcast::<RequestFailure>()
            .unwrap();
        assert!(!failure.possibly_billed);
        assert_eq!(failure.usage.input_tokens, Some(3));
        assert_eq!(failure.to_string(), "发送前失败");
    }

    #[test]
    fn cache_hit_price_is_optional_but_validated_for_routes_and_connections() {
        // 旧配置没有 cacheHitPerMillion：按未配置读取，继续通过校验。
        let legacy: ProviderConfig = serde_json::from_str(
            r#"{"routes":{"official":{"baseUrl":"https://api.deepseek.com","model":"deepseek-flash","inputPerMillion":0.3,"outputPerMillion":1.2,"currency":"USD"}},
                "connections":[{"id":"gateway","name":"Gateway","protocol":"chatCompletions","baseUrl":"https://gateway.example/v1","model":"primary","inputPerMillion":1.0,"outputPerMillion":2.0,"currency":"USD","modelPrices":{"secondary":{"inputPerMillion":1.5,"outputPerMillion":2.5}}}]}"#,
        )
        .unwrap();
        assert!(legacy.routes.official.cache_hit_per_million.is_none());
        assert!(legacy.connections[0].cache_hit_per_million.is_none());
        assert!(legacy.connections[0].model_prices["secondary"]
            .cache_hit_per_million
            .is_none());
        assert!(validate_config(&legacy).is_ok());

        // cacheHitPerMillion 能在保存/读取间往返，并分别作用于模型价与通道默认。
        let modern: ProviderConfig = serde_json::from_str(
            r#"{"routes":{"official":{"baseUrl":"https://api.deepseek.com","model":"deepseek-flash","inputPerMillion":0.3,"outputPerMillion":1.2,"cacheHitPerMillion":0.06,"currency":"USD",
                    "modelPrices":{"deepseek-flash":{"inputPerMillion":0.3,"outputPerMillion":1.2,"cacheHitPerMillion":0.05}}}},
                "connections":[{"id":"gateway","name":"Gateway","protocol":"anthropic","baseUrl":"https://gateway.example/v1","model":"primary","inputPerMillion":1.0,"outputPerMillion":2.0,"cacheHitPerMillion":0.25,"currency":"USD",
                    "modelPrices":{"secondary":{"inputPerMillion":1.5,"outputPerMillion":2.5,"cacheHitPerMillion":0.5}}}]}"#,
        )
        .unwrap();
        assert_eq!(modern.routes.official.cache_hit_per_million, Some(0.06));
        assert_eq!(
            modern.routes.official.model_prices["deepseek-flash"].cache_hit_per_million,
            Some(0.05)
        );
        assert_eq!(modern.connections[0].cache_hit_per_million, Some(0.25));
        assert_eq!(
            modern.connections[0].model_prices["secondary"].cache_hit_per_million,
            Some(0.5)
        );
        assert!(validate_config(&modern).is_ok());
        let restored: ProviderConfig =
            serde_json::from_slice(&serde_json::to_vec(&modern).unwrap()).unwrap();
        assert_eq!(restored.routes.official.cache_hit_per_million, Some(0.06));
        assert_eq!(
            restored.connections[0].model_prices["secondary"].cache_hit_per_million,
            Some(0.5)
        );

        // 命中价同样必须是非负有限数字：保存配置与本次请求校验都会拒绝。
        let official = ProviderChoice {
            provider: "deepseek".into(),
            route: "official".into(),
            model: "deepseek-flash".into(),
        };
        let gateway = ProviderChoice {
            provider: "api".into(),
            route: "gateway".into(),
            model: "secondary".into(),
        };
        for invalid in [f64::NAN, f64::INFINITY, -0.01] {
            let mut bad = modern.clone();
            bad.routes.official.cache_hit_per_million = Some(invalid);
            let message = validate_config(&bad).unwrap_err().to_string();
            assert!(message.contains("缓存命中单价"), "{message}");
            assert!(quote(&bad, &official, "demo").is_err());

            let mut bad = modern.clone();
            bad.routes.official.model_prices.get_mut("deepseek-flash").unwrap().cache_hit_per_million = Some(invalid);
            assert!(validate_config(&bad).is_err());
            assert!(quote(&bad, &official, "demo").is_err());

            let mut bad = modern.clone();
            bad.connections[0].cache_hit_per_million = Some(invalid);
            assert!(validate_config(&bad).is_err());
            assert!(quote(&bad, &gateway, "demo").is_err());

            let mut bad = modern.clone();
            bad.connections[0].model_prices.get_mut("secondary").unwrap().cache_hit_per_million = Some(invalid);
            assert!(validate_config(&bad).is_err());
            assert!(quote(&bad, &gateway, "demo").is_err());
        }
    }

    #[test]
    fn settlement_splits_cache_hits_only_when_hit_price_and_usage_are_known() {
        let prices = Ok((2.0, 8.0));
        // 未配置命中价：全部输入按未命中价保守估算，即使上游报告了命中量。
        let conservative = settle_cost(prices, None, Some(1000), Some(100), Some(400), Some(600))
            .unwrap();
        let full_input = 1000.0 / 1e6 * 2.0 + 100.0 / 1e6 * 8.0;
        assert!((conservative - full_input).abs() < 1e-12);

        // 配置命中价且有命中量：命中/未命中分开计费。
        let expected = 600.0 / 1e6 * 2.0 + 400.0 / 1e6 * 0.5 + 100.0 / 1e6 * 8.0;
        let split = settle_cost(prices, Some(0.5), Some(1000), Some(100), Some(400), Some(600))
            .unwrap();
        assert!((split - expected).abs() < 1e-12);
        // 上游未给未命中量时用 input - hit 推算。
        let derived = settle_cost(prices, Some(0.5), Some(1000), Some(100), Some(400), None).unwrap();
        assert!((derived - expected).abs() < 1e-12);
        // 配置了命中价但上游没有命中明细：退回保守口径，不把未知命中当成免费。
        let no_hit = settle_cost(prices, Some(0.5), Some(1000), Some(100), None, None).unwrap();
        assert!((no_hit - full_input).abs() < 1e-12);
        // 输入或输出用量缺失、价格不全时保留未知。
        assert!(settle_cost(prices, Some(0.5), None, Some(100), Some(400), Some(600)).is_none());
        assert!(settle_cost(prices, Some(0.5), Some(1000), None, Some(400), Some(600)).is_none());
        assert!(settle_cost(
            Err(PriceGap::Currency),
            Some(0.5),
            Some(1000),
            Some(100),
            Some(400),
            Some(600)
        )
        .is_none());
    }

    #[test]
    fn cache_hit_price_resolution_prefers_model_price_over_channel_default() {
        let mut route = RouteConfig::default();
        route.model = "deepseek-flash".into();
        route.cache_hit_per_million = Some(0.06);
        route.model_prices.insert(
            "deepseek-v4-pro".into(),
            ModelPrice {
                input_per_million: Some(1.32),
                output_per_million: Some(3.96),
                cache_hit_per_million: Some(0.2),
            },
        );
        route.model_prices.insert(
            "deepseek-no-hit".into(),
            ModelPrice {
                input_per_million: Some(1.0),
                output_per_million: Some(2.0),
                ..Default::default()
            },
        );
        assert_eq!(deepseek_hit_price(&route, "deepseek-v4-pro"), Some(0.2));
        assert_eq!(deepseek_hit_price(&route, "deepseek-flash"), Some(0.06));
        // 模型价命中但没有命中价时，不回退到通道默认，避免把别的模型价格套过来。
        assert_eq!(deepseek_hit_price(&route, "deepseek-no-hit"), None);
        assert_eq!(deepseek_hit_price(&route, "unlisted"), None);

        let mut connection = ApiConnection {
            id: "gateway".into(),
            name: "Gateway".into(),
            base_url: "https://gateway.example/v1".into(),
            model: "primary".into(),
            cache_hit_per_million: Some(0.1),
            ..ApiConnection::default()
        };
        connection.model_prices.insert(
            "secondary".into(),
            ModelPrice {
                input_per_million: Some(1.5),
                output_per_million: Some(2.5),
                cache_hit_per_million: Some(0.3),
            },
        );
        assert_eq!(api_hit_price(&connection, "primary"), Some(0.1));
        assert_eq!(api_hit_price(&connection, "secondary"), Some(0.3));
        assert_eq!(api_hit_price(&connection, "unlisted"), None);
    }

    #[test]
    fn project_policy_matches_raw_and_canonical_root_aliases() {
        let dir = tempfile::tempdir().unwrap();
        let raw = dir.path().to_string_lossy().into_owned();
        let canonical = std::fs::canonicalize(dir.path())
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let official = ProviderChoice {
            provider: "deepseek".into(),
            route: "official".into(),
            model: "deepseek-v4-pro".into(),
        };
        let relay = ProviderChoice {
            route: "relay".into(),
            ..official.clone()
        };
        let qoder = ProviderChoice {
            provider: "qoder".into(),
            route: "official".into(),
            model: "Efficient".into(),
        };
        // 原始路径键 + 规范路径调用、规范路径键 + 原始路径调用，都命中 localOnly。
        for (key, called_with) in [(&raw, &canonical), (&canonical, &raw)] {
            let mut config = ProviderConfig::default();
            config
                .project_policies
                .insert(key.clone(), "localOnly".into());
            let message = validate_project_policy(&config, called_with, &official)
                .unwrap_err()
                .to_string();
            assert!(message.contains("仅允许本地模型"), "{message}");
        }
        // officialOnly 的两个方向同样命中：官方通道放行，中转与 Qoder 被拒绝。
        for (key, called_with) in [(&raw, &canonical), (&canonical, &raw)] {
            let mut config = ProviderConfig::default();
            config
                .project_policies
                .insert(key.clone(), "officialOnly".into());
            assert!(validate_project_policy(&config, called_with, &official).is_ok());
            assert!(validate_project_policy(&config, called_with, &relay).is_err());
            assert!(validate_project_policy(&config, called_with, &qoder).is_err());
        }
        // 无效或已不存在的路径不 panic，也不误伤其他项目。
        let mut config = ProviderConfig::default();
        config
            .project_policies
            .insert(r"C:\definitely\missing\legacy-project".into(), "localOnly".into());
        assert!(validate_project_policy(&config, &raw, &official).is_ok());
        assert!(
            validate_project_policy(&config, r"C:\definitely\missing\other", &official).is_ok()
        );
        assert!(validate_project_policy(&config, "", &official).is_ok());
    }

    #[cfg(windows)]
    #[test]
    fn project_policy_ignores_windows_path_case_differences() {
        let dir = tempfile::tempdir().unwrap();
        let canonical = std::fs::canonicalize(dir.path())
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let mut config = ProviderConfig::default();
        config
            .project_policies
            .insert(canonical.to_uppercase(), "localOnly".into());
        let choice = ProviderChoice {
            provider: "deepseek".into(),
            route: "official".into(),
            model: "deepseek-v4-pro".into(),
        };
        assert!(validate_project_policy(&config, &canonical, &choice).is_err());
    }

}
