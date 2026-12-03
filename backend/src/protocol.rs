use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Selection {
    pub root: String,
    pub path: String,
    pub language: String,
    pub start_line: usize,
    pub end_line: usize,
    pub file_hash: String,
    pub git_head: Option<String>,
    pub dirty: bool,
    pub snapshot: String,
    #[serde(default)]
    pub question: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceRef {
    pub path: String,
    pub start_line: usize,
    pub end_line: usize,
    pub role: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextPackage {
    pub project_id: String,
    pub prompt: String,
    pub digest: String,
    pub scope: Option<String>,
    pub sources: Vec<SourceRef>,
    pub warnings: Vec<String>,
}
