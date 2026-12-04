use super::{ModelCatalog, ProviderConfig};
use anyhow::Result;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::Path;

#[derive(Serialize, Deserialize)]
struct Snapshot {
    identity: String,
    catalog: ModelCatalog,
}

fn identity(config: &ProviderConfig) -> String {
    // 目录属于具体入口和服务地址；更换目的地后不能混用上次的目录。
    let value = serde_json::json!([
        config.qoder_path,
        config.qoder_region,
        config.routes.official.base_url,
        config.routes.relay.base_url,
        config.workbuddy.enabled,
        config.workbuddy.dsh_data_dir,
        config
            .connections
            .iter()
            .map(|c| (&c.id, &c.base_url))
            .collect::<Vec<_>>()
    ]);
    format!("{:x}", Sha256::digest(value.to_string().as_bytes()))
}

pub(super) fn load(data: &Path, config: &ProviderConfig) -> ModelCatalog {
    std::fs::read(data.join("model-catalog.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Snapshot>(&bytes).ok())
        .filter(|snapshot| snapshot.identity == identity(config))
        .map(|mut snapshot| {
            // 升级前的缓存同样遵守筛选，不能重新带回 GPT/Gemini 等已移除选项。
            for models in snapshot.catalog.workbuddy.values_mut() {
                models.retain(|model| super::workbuddy::is_chinese_model(&model.id));
            }
            snapshot.catalog
        })
        .unwrap_or_else(|| ModelCatalog {
            qoder: vec![],
            qoder_details: vec![],
            workbuddy: Default::default(),
            official: vec![],
            relay: vec![],
            connections: vec![],
            warnings: vec![],
        })
}

pub(super) fn save(data: &Path, config: &ProviderConfig, catalog: &ModelCatalog) -> Result<()> {
    let snapshot = Snapshot {
        identity: identity(config),
        catalog: catalog.clone(),
    };
    std::fs::write(
        data.join("model-catalog.json"),
        serde_json::to_vec_pretty(&snapshot)?,
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn old_workbuddy_cache_does_not_restore_removed_models_or_filter_other_providers() -> Result<()>
    {
        let temp = tempfile::tempdir()?;
        let config = ProviderConfig::default();
        let mut catalog = load(temp.path(), &config);
        catalog.qoder = vec!["GPT-6.1-Sol".into()];
        let model = |id: &str| super::super::CreditModelInfo {
            id: id.into(),
            name: id.into(),
            credit_multiplier: None,
            is_free: None,
        };
        catalog.workbuddy.insert(
            "global".into(),
            vec![
                model("gpt-6.1-sol"),
                model("deepseek-v4.1-flash"),
                model("gemini-4-hydrogen"),
                model("max-model"),
            ],
        );
        save(temp.path(), &config, &catalog)?;
        let restored = load(temp.path(), &config);
        assert_eq!(
            restored.workbuddy["global"]
                .iter()
                .map(|model| model.id.as_str())
                .collect::<Vec<_>>(),
            vec!["deepseek-v4.1-flash"]
        );
        assert_eq!(restored.qoder, vec!["GPT-6.1-Sol"]);
        Ok(())
    }
    #[test]
    fn preserves_catalog_across_restart_but_not_across_destinations() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let mut config = ProviderConfig::default();
        let mut catalog = load(temp.path(), &config);
        catalog.qoder = vec!["Kimi-K3.1-Pro".into(), "Qwen4-Max".into()];
        catalog.official = vec!["deepseek-v4-pro".into()];
        save(temp.path(), &config, &catalog)?;
        assert_eq!(load(temp.path(), &config).qoder.len(), 2);
        config.routes.relay.base_url = "https://provider.example/v1".into();
        assert!(load(temp.path(), &config).official.is_empty());
        Ok(())
    }
}
