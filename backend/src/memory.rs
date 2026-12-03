use crate::sessions::Sessions;
use anyhow::{ensure, Context, Result};
use chrono::Utc;
use code_reader_backend::index::redact_secrets;
use rusqlite::params;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

const MAX_DOCUMENT_BYTES: usize = 256 * 1024;
fn hash(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn clipped(text: &str, limit: usize) -> String {
    text.chars().take(limit).collect()
}

fn memory_match(question: &str) -> String {
    fn han(c: char) -> bool {
        matches!(c as u32, 0x3400..=0x4dbf | 0x4e00..=0x9fff | 0x20000..=0x2fa1f)
    }
    let mut terms = Vec::new();
    for word in question.split(|c: char| !c.is_alphanumeric() && c != '_') {
        let chars: Vec<char> = word.chars().take(32).collect();
        if chars.len() < 3 {
            continue;
        }
        // FTS 的 trigram 支持中文子串。中文整句通常不会逐字出现在资料中。
        let mut parts: Vec<String> = chars
            .windows(3)
            .filter(|window| window.iter().copied().all(han))
            .map(|window| window.iter().collect())
            .collect();
        if parts.is_empty() {
            parts.push(chars.iter().collect());
        }
        for part in parts {
            if !terms.contains(&part) {
                terms.push(part);
            }
            if terms.len() == 16 {
                break;
            }
        }
        if terms.len() == 16 {
            break;
        }
    }
    terms
        .iter()
        .map(|term| format!("\"{term}\""))
        .collect::<Vec<_>>()
        .join(" OR ")
}

impl Sessions {
    pub(crate) fn init_memory(&self) -> Result<()> {
        self.0.execute_batch(
            "CREATE TABLE IF NOT EXISTS memory_entries (
             id TEXT PRIMARY KEY,root TEXT NOT NULL,path TEXT NOT NULL,kind TEXT NOT NULL,title TEXT NOT NULL,
             body TEXT NOT NULL,source_hash TEXT NOT NULL,status TEXT NOT NULL,updated TEXT NOT NULL,
             user_edited INTEGER NOT NULL DEFAULT 0,source_refs TEXT NOT NULL DEFAULT '[]');
             CREATE INDEX IF NOT EXISTS memory_project ON memory_entries(root,path,updated DESC);
             CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(title,body,content='memory_entries',content_rowid='rowid',tokenize='trigram');
             CREATE TRIGGER IF NOT EXISTS memory_ai AFTER INSERT ON memory_entries BEGIN
               INSERT INTO memory_fts(rowid,title,body) VALUES(new.rowid,new.title,new.body); END;
             CREATE TRIGGER IF NOT EXISTS memory_ad AFTER DELETE ON memory_entries BEGIN
               INSERT INTO memory_fts(memory_fts,rowid,title,body) VALUES('delete',old.rowid,old.title,old.body); END;
             CREATE TRIGGER IF NOT EXISTS memory_au AFTER UPDATE ON memory_entries BEGIN
               INSERT INTO memory_fts(memory_fts,rowid,title,body) VALUES('delete',old.rowid,old.title,old.body);
               INSERT INTO memory_fts(rowid,title,body) VALUES(new.rowid,new.title,new.body); END;"
        )?;
        Ok(())
    }

    pub fn list_memory(
        &self,
        root: Option<&str>,
        path: Option<&str>,
        offset: usize,
        limit: usize,
    ) -> Result<Value> {
        let limit = limit.clamp(1, 100);
        let mut stmt=self.0.prepare("SELECT id,root,path,kind,title,body,source_hash,status,updated,user_edited,source_refs
            FROM memory_entries WHERE (?1 IS NULL OR root=?1) AND (?2 IS NULL OR path=?2) ORDER BY updated DESC,rowid DESC LIMIT ?3 OFFSET ?4")?;
        let rows=stmt.query_map(params![root,path,limit+1,offset.min(i64::MAX as usize)],|r|Ok(json!({"id":r.get::<_,String>(0)?,"root":r.get::<_,String>(1)?,"path":r.get::<_,String>(2)?,
            "kind":r.get::<_,String>(3)?,"title":r.get::<_,String>(4)?,"text":r.get::<_,String>(5)?,"sourceHash":r.get::<_,String>(6)?,"status":r.get::<_,String>(7)?,
            "updated":r.get::<_,String>(8)?,"userEdited":r.get::<_,bool>(9)?,"sources":serde_json::from_str::<Value>(&r.get::<_,String>(10)?).unwrap_or(json!([]))})))?;
        let mut items = rows.collect::<std::result::Result<Vec<_>, _>>()?;
        let more = items.len() > limit;
        items.truncate(limit);
        Ok(json!({"items":items,"hasMore":more}))
    }

    fn put_memory(
        &self,
        id: &str,
        root: &str,
        path: &str,
        kind: &str,
        title: &str,
        text: &str,
        source_hash: &str,
        refs: &Value,
    ) -> Result<()> {
        self.0.execute("INSERT INTO memory_entries(id,root,path,kind,title,body,source_hash,status,updated,source_refs)
            VALUES (?1,?2,?3,?4,?5,?6,?7,'valid',?8,?9)
            ON CONFLICT(id) DO UPDATE SET body=CASE WHEN user_edited=0 THEN excluded.body ELSE body END,
            source_hash=CASE WHEN user_edited=0 THEN excluded.source_hash ELSE source_hash END,
            status=CASE WHEN user_edited=0 THEN 'valid' ELSE status END,
            updated=excluded.updated,source_refs=CASE WHEN user_edited=0 THEN excluded.source_refs ELSE source_refs END",params![id,root,path,kind,clipped(title,200),redact_secrets(text),source_hash,Utc::now().to_rfc3339(),refs.to_string()])?;
        Ok(())
    }

    pub fn note_from_session(&self, session: &Value) -> Result<()> {
        let root = session["root"].as_str().context("缺少项目")?;
        let path = session["path"].as_str().context("缺少文件")?;
        let text = session["body"].as_str().unwrap_or("");
        if text.trim().is_empty() {
            return Ok(());
        }
        let summary = session["kind"] == "projectSummary";
        let kind = if summary {
            "projectSummary"
        } else {
            "codeNote"
        };
        let source_hash = session["fileHash"].as_str().unwrap_or("");
        let identity = if summary {
            format!("{root}|projectSummary")
        } else {
            format!(
                "{root}|{path}|{}:{}",
                session["startLine"], session["endLine"]
            )
        };
        let id = hash(identity.as_bytes());
        let title = if summary {
            "项目总述".to_owned()
        } else {
            format!(
                "{path}:{}-{} · 讲解纲要",
                session["startLine"], session["endLine"]
            )
        };
        // 从已付费的回答提取摘录，不再隐式调用另一个“总结模型”。
        self.put_memory(
            &id,
            root,
            path,
            kind,
            &title,
            &clipped(text, if summary { 12000 } else { 4000 }),
            source_hash,
            &session["sources"],
        )
    }

    pub fn update_memory(&self, id: &str, text: &str, title: Option<&str>) -> Result<()> {
        ensure!(text.len() <= 64 * 1024, "笔记最多64KiB");
        ensure!(self.0.execute("UPDATE memory_entries SET body=?2,title=COALESCE(?3,title),user_edited=1,updated=?4 WHERE id=?1",
            params![id,redact_secrets(text),title.map(|s|clipped(s,200)),Utc::now().to_rfc3339()])?==1,"找不到笔记");
        Ok(())
    }

    pub fn invalidate_file_notes(&self, root: &str, path: &str, current_hash: &str) -> Result<()> {
        // 编辑器快照可以领先索引版本。与本轮源码完全匹配的笔记重新可用。
        self.0.execute(
            "UPDATE memory_entries SET status=CASE WHEN source_hash=?3 THEN 'valid' ELSE 'stale' END
             WHERE root=?1 AND path=?2 AND kind='codeNote'
               AND ((source_hash=?3 AND status='stale') OR (source_hash<>?3 AND status='valid'))",
            params![root,path,current_hash],
        )?;
        Ok(())
    }

    pub fn invalidate_project_notes(&self, root: &str, project_hash: &str) -> Result<()> {
        self.0.execute("UPDATE memory_entries SET status='stale' WHERE root=?1 AND kind='projectSummary' AND source_hash<>?2 AND status='valid'",params![root,project_hash])?;
        Ok(())
    }

    pub fn invalidate_from_index(&self, data_dir: &Path, root: &str) -> Result<()> {
        let files = index_files(data_dir, root)?;
        let version = index_version(&files);
        let transaction = self.0.unchecked_transaction()?;
        let mut changed = Vec::new();
        {
            let mut query = transaction.prepare(
                "SELECT id,path,source_hash FROM memory_entries
                 WHERE root=?1 AND kind='codeNote' AND status='valid'",
            )?;
            let notes = query.query_map([root], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })?;
            for note in notes {
                let (id, path, saved_hash) = note?;
                let matches = files
                    .binary_search_by(|(indexed_path, _)| indexed_path.cmp(&path))
                    .is_ok_and(|index| files[index].1 == saved_hash);
                if !matches {
                    changed.push(id);
                }
            }
        }
        // 只更新已有笔记，整批共用一次事务和同一份索引快照。
        {
            let mut update =
                transaction.prepare("UPDATE memory_entries SET status='stale' WHERE id=?1")?;
            for id in changed {
                update.execute([id])?;
            }
        }
        self.invalidate_project_notes(root, &version)?;
        transaction.commit()?;
        Ok(())
    }

    pub fn retrieve_memory(
        &self,
        root: &str,
        path: &str,
        question: &str,
        budget: usize,
    ) -> Result<String> {
        let mut result = String::new();
        let mut seen = std::collections::HashSet::new();
        let mut exact=self.0.prepare("SELECT id,title,body FROM memory_entries WHERE root=?1 AND ((kind='codeNote' AND path=?2) OR kind='projectSummary') AND status='valid' ORDER BY user_edited DESC,updated DESC LIMIT 4")?;
        let records = exact
            .query_map(params![root, path], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        for (id, title, body) in records {
            seen.insert(id);
            result.push_str(&format!(
                "\n[记忆摘录：{title}，须核对当前源码]\n{}\n",
                clipped(&body, 1800)
            ));
        }
        let terms = memory_match(question);
        let mut retrieved = String::new();
        if !terms.is_empty() {
            let mut stmt=self.0.prepare("SELECT m.id,m.title,m.body,m.kind,m.path,m.source_hash FROM memory_fts JOIN memory_entries m ON m.rowid=memory_fts.rowid
                WHERE memory_fts MATCH ?1 AND m.status='valid' AND (m.root=?2 OR m.root='')
                AND (m.kind<>'codeNote' OR m.path=?3) ORDER BY rank LIMIT 5")?;
            let rows = stmt
                .query_map(params![terms, root, path], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, String>(4)?,
                        r.get::<_, String>(5)?,
                    ))
                })?
                .collect::<std::result::Result<Vec<_>, _>>()?;
            for (id, title, body, kind, source, source_hash) in rows {
                if !seen.insert(id.clone()) {
                    continue;
                }
                if kind == "knowledge" {
                    let path = Path::new(&source);
                    let valid = path
                        .canonicalize()
                        .ok()
                        .filter(|canonical| canonical == path)
                        .and_then(|canonical| read_document(&canonical).ok())
                        .is_some_and(|s| hash(s.as_bytes()) == source_hash);
                    if !valid {
                        self.0.execute(
                            "UPDATE memory_entries SET status='stale' WHERE id=?1",
                            [&id],
                        )?;
                        continue;
                    }
                }
                let matching = terms
                    .split(" OR ")
                    .map(|term| term.trim_matches('"'))
                    .find_map(|term| body.find(term));
                let excerpt = if let Some(position) = matching {
                    let offset = body[..position].chars().count().saturating_sub(180);
                    body.chars().skip(offset).take(1300).collect::<String>()
                } else {
                    clipped(&body, 1300)
                };
                retrieved.push_str(&format!("\n[资料：{title}；来源 {source}]\n{}\n", excerpt));
            }
        }
        if retrieved.is_empty() {
            return Ok(clipped(&result, budget));
        }
        // 命中的资料保留独立份额，避免长文件笔记把知识检索结果全部挤掉。
        let retrieved = clipped(&retrieved, budget / 2);
        let mut result = clipped(&result, budget.saturating_sub(retrieved.chars().count()));
        result.push_str(&retrieved);
        Ok(result)
    }

    pub fn import_knowledge(&self, paths: &[PathBuf], root: &str) -> Result<Value> {
        ensure!(
            !paths.is_empty() && paths.len() <= 32,
            "一次请选择1至32个资料路径"
        );
        let start = Instant::now();
        let mut count = 0;
        let mut bytes = 0;
        let mut visited = 0;
        let mut warnings = Vec::new();
        let mut limited = false;
        'sources: for source in paths {
            let source = source
                .canonicalize()
                .with_context(|| format!("无法读取资料 {}", source.display()))?;
            let directory = source.is_dir();
            let walk = ignore::WalkBuilder::new(&source)
                .follow_links(false)
                .hidden(true)
                .build();
            for entry in walk {
                visited += 1;
                if count >= 200
                    || bytes >= 8 * 1024 * 1024
                    || visited > 10000
                    || start.elapsed() > Duration::from_secs(3)
                {
                    limited = true;
                    break 'sources;
                }
                let entry = match entry {
                    Ok(e) => e,
                    Err(_) => {
                        warnings.push("部分资料路径无法访问".to_owned());
                        continue;
                    }
                };
                if !entry.file_type().is_some_and(|t| t.is_file()) {
                    continue;
                }
                let path = entry.path();
                let ext = path
                    .extension()
                    .and_then(|s| s.to_str())
                    .unwrap_or("")
                    .to_ascii_lowercase();
                if !matches!(ext.as_str(), "md" | "txt") {
                    continue;
                }
                let (path, text) = match scoped_document(&source, directory, path) {
                    Ok(s) => s,
                    Err(e) => {
                        warnings.push(format!(
                            "{}：{e}",
                            path.file_name().unwrap_or_default().to_string_lossy()
                        ));
                        continue;
                    }
                };
                bytes += text.len();
                if bytes > 8 * 1024 * 1024 {
                    limited = true;
                    break 'sources;
                }
                let name = path.to_string_lossy().to_string();
                let id = hash(format!("knowledge|{root}|{name}").as_bytes());
                let title = path.file_name().unwrap_or_default().to_string_lossy();
                self.put_memory(
                    &id,
                    root,
                    &name,
                    "knowledge",
                    &title,
                    &text,
                    &hash(text.as_bytes()),
                    &json!([{ "path":name,"role":"知识资料"}]),
                )?;
                count += 1;
            }
        }
        warnings.truncate(20);
        Ok(json!({"imported":count,"bytes":bytes,"truncated":limited,"warnings":warnings}))
    }

    pub fn manager_overview(&self, dir: &Path) -> Result<Value> {
        let mut stmt=self.0.prepare("SELECT DISTINCT root FROM conversation_files UNION SELECT DISTINCT root FROM memory_entries WHERE root<>'' ORDER BY root LIMIT 200")?;
        let roots = stmt
            .query_map([], |r| r.get::<_, String>(0))?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        let projects:Vec<_>=roots.into_iter().map(|root|json!({"name":Path::new(&root).file_name().unwrap_or_default().to_string_lossy(),"root":root})).collect();
        Ok(
            json!({"dataDir":dir,"projects":projects,"conversationCount":self.0.query_row("SELECT COUNT(*) FROM conversations",[],|r|r.get::<_,u64>(0))?,
            "noteCount":self.0.query_row("SELECT COUNT(*) FROM memory_entries",[],|r|r.get::<_,u64>(0))?,"modelConcurrency":1,"indexConcurrency":1,"inputBudgetChars":24000}),
        )
    }

    pub fn export_memory(&self, dir: &Path, root: Option<&str>) -> Result<Value> {
        fs::create_dir_all(dir)?;
        let mut stmt=self.0.prepare("SELECT kind,title,body,path,status FROM memory_entries WHERE (?1 IS NULL OR root=?1) ORDER BY root,path,updated LIMIT 1001")?;
        let rows = stmt
            .query_map([root], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                ))
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        let truncated = rows.len() > 1000;
        let mut project =
            String::from("# 项目总述\n\n这是记忆库的导出视图；请以当前源码和来源版本为准。\n\n");
        let mut code =
            String::from("# 代码块纲要记录\n\n这是已生成讲解的摘录，过期记录会单独标注。\n\n");
        for (kind, title, body, path, status) in rows.into_iter().take(1000) {
            let output = if kind == "projectSummary" {
                &mut project
            } else {
                &mut code
            };
            output.push_str(&format!(
                "## {title}\n\n来源：`{path}`；状态：{status}\n\n{body}\n\n"
            ));
        }
        let project_path = dir.join("项目总述.md");
        let code_path = dir.join("代码块纲要记录.md");
        fs::write(&project_path, project)?;
        fs::write(&code_path, code)?;
        Ok(json!({"paths":[project_path,code_path],"truncated":truncated}))
    }
}

fn scoped_document(source: &Path, directory: bool, path: &Path) -> Result<(PathBuf, String)> {
    let target = path.canonicalize()?;
    ensure!(
        if directory {
            target.starts_with(source)
        } else {
            target == source
        },
        "资料目标超出所选范围"
    );
    let text = read_document(&target)?;
    Ok((target, text))
}

fn read_document(path: &Path) -> Result<String> {
    let file = fs::File::open(path)?;
    ensure!(
        file.metadata()?.len() <= MAX_DOCUMENT_BYTES as u64,
        "资料超过256KiB，请选章节摘录"
    );
    let mut bytes = Vec::new();
    file.take(MAX_DOCUMENT_BYTES as u64 + 1)
        .read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() <= MAX_DOCUMENT_BYTES && !bytes.contains(&0),
        "资料不是支持的文本或超过上限"
    );
    String::from_utf8(bytes).context("资料需要UTF-8编码")
}

pub fn project_version(data: &Path, root: &str) -> Result<String> {
    Ok(index_version(&index_files(data, root)?))
}

fn index_files(data: &Path, root: &str) -> Result<Vec<(String, String)>> {
    let project = code_reader_backend::index::project_id(Path::new(root))?;
    let database = data.join(project).join("index.sqlite3");
    let db = rusqlite::Connection::open_with_flags(
        database,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    )?;
    let mut statement = db.prepare("SELECT path,hash FROM files ORDER BY path")?;
    let rows = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

fn index_version(files: &[(String, String)]) -> String {
    let mut digest = Sha256::new();
    for (path, hash) in files {
        digest.update(path);
        digest.update([0]);
        digest.update(hash);
        digest.update([0]);
    }
    format!("{:x}", digest.finalize())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn notes_are_versioned_and_user_corrections_survive() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let db = Sessions::open(dir.path())?;
        let mut s = json!({"root":"p","path":"a.py","fileHash":"one","body":"这个函数通过列表推导式构造列表。","sources":[{"path":"old.py"}],"startLine":1,"endLine":4});
        db.note_from_session(&s)?;
        assert!(db
            .retrieve_memory("p", "a.py", "列表推导式", 1000)?
            .contains("列表推导式"));
        let id = db.list_memory(Some("p"), None, 0, 20)?["items"][0]["id"]
            .as_str()
            .unwrap()
            .to_owned();
        db.update_memory(&id, "我的补充解释", None)?;
        s["body"] = json!("模型新解释");
        s["sources"] = json!([{"path":"new.py"}]);
        db.note_from_session(&s)?;
        let listed = db.list_memory(Some("p"), None, 0, 20)?;
        assert_eq!(listed["items"][0]["text"], "我的补充解释");
        assert_eq!(listed["items"][0]["sources"][0]["path"], "old.py");
        db.invalidate_file_notes("p", "a.py", "two")?;
        assert!(db
            .retrieve_memory("p", "a.py", "列表推导式", 1000)?
            .is_empty());
        Ok(())
    }
    #[test]
    fn knowledge_import_is_bounded_and_retrieves_chinese() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let docs = dir.path().join("docs");
        fs::create_dir_all(&docs)?;
        let path = docs.join("python.md");
        fs::write(&path, "# 列表推导式\n用于构造列表，可以附带条件过滤。")?;
        let db = Sessions::open(&dir.path().join("state"))?;
        assert_eq!(db.import_knowledge(&[docs], "")?["imported"], 1);
        assert!(db
            .retrieve_memory("p", "a.py", "列表推导式怎么写", 1000)?
            .contains("条件过滤"));
        fs::write(path, "新版资料")?;
        assert!(db
            .retrieve_memory("p", "a.py", "列表推导式", 1000)?
            .is_empty());
        Ok(())
    }

    #[test]
    fn unrelated_file_notes_do_not_fill_the_knowledge_search_window() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("knowledge.md");
        fs::write(&path, "rarefern 教程包含独有示例。")?;
        let db = Sessions::open(&dir.path().join("state"))?;
        db.import_knowledge(&[path], "")?;
        for i in 0..5 {
            db.note_from_session(&json!({
                "root":"p","path":format!("other{i}.py"),"fileHash":"h",
                "body":"rarefern rarefern rarefern rarefern rarefern rarefern",
                "startLine":1,"endLine":1
            }))?;
        }
        let memory = db.retrieve_memory("p", "target.py", "rarefern", 1000)?;
        assert!(memory.contains("独有示例"));
        assert!(!memory.contains("other0.py"));
        Ok(())
    }

    #[test]
    fn long_current_notes_leave_room_for_a_matching_book_section() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let document = dir.path().join("book.md");
        fs::write(
            &document,
            format!(
                "{}\n# 列表推导式\n章节独有示例用于条件过滤。",
                "前言内容。".repeat(1000)
            ),
        )?;
        let db = Sessions::open(&dir.path().join("state"))?;
        db.import_knowledge(&[document], "")?;
        db.note_from_session(&json!({"root":"p","path":"a.py","fileHash":"h","body":"旧代码讲解内容。".repeat(1000),"startLine":1,"endLine":4}))?;
        let text = db.retrieve_memory("p", "a.py", "列表推导式怎么写", 2000)?;
        assert!(text.contains("章节独有示例"));
        assert!(text.chars().count() <= 2000);
        Ok(())
    }

    #[test]
    fn document_reader_requires_the_canonical_target_to_stay_in_scope() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let scope = dir.path().join("selected");
        fs::create_dir(&scope)?;
        let inside = scope.join("inside.md");
        let outside = dir.path().join("outside.md");
        fs::write(&inside, "inside")?;
        fs::write(&outside, "outside")?;
        let scope = scope.canonicalize()?;
        assert_eq!(scoped_document(&scope, true, &inside)?.1, "inside");
        assert!(scoped_document(&scope, true, &outside).is_err());
        assert!(scoped_document(&inside.canonicalize()?, false, &outside).is_err());
        Ok(())
    }

    #[test]
    fn index_refresh_expires_changed_deleted_and_project_notes_together() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let project = dir.path().join("project");
        let data = dir.path().join("state");
        fs::create_dir(&project)?;
        let root = project.to_str().context("项目路径不是 UTF-8")?;
        let index_dir = data.join(code_reader_backend::index::project_id(&project)?);
        fs::create_dir_all(&index_dir)?;
        let index = rusqlite::Connection::open(index_dir.join("index.sqlite3"))?;
        index.execute_batch(
            "CREATE TABLE files (path TEXT PRIMARY KEY, hash TEXT NOT NULL);
             INSERT INTO files VALUES ('changed.py','old'),('removed.py','old'),
             ('current.py','same'),('dirty.py','disk');",
        )?;
        let original_version = project_version(&data, root)?;
        let db = Sessions::open(&data)?;
        for (path, hash) in [
            ("changed.py", "old"),
            ("removed.py", "old"),
            ("current.py", "same"),
            ("dirty.py", "buffer"),
        ] {
            db.note_from_session(&json!({
                "root":root,"path":path,"fileHash":hash,"body":"解释","startLine":1,"endLine":1
            }))?;
        }
        db.note_from_session(&json!({
            "root":root,"path":"README.md","fileHash":original_version,"body":"总述","kind":"projectSummary"
        }))?;
        db.note_from_session(&json!({
            "root":"other","path":"changed.py","fileHash":"old","body":"其他项目的笔记","startLine":1,"endLine":1
        }))?;
        index.execute_batch("UPDATE files SET hash='new' WHERE path='changed.py'; DELETE FROM files WHERE path='removed.py';")?;
        db.invalidate_from_index(&data, root)?;
        let status = |owner, path| -> Result<Value> {
            Ok(db.list_memory(Some(owner), Some(path), 0, 1)?["items"][0]["status"].clone())
        };
        for path in ["changed.py", "removed.py", "dirty.py", "README.md"] {
            assert_eq!(status(root, path)?, "stale", "{path}");
        }
        assert_eq!(status(root, "current.py")?, "valid");
        assert_eq!(status("other", "changed.py")?, "valid");
        db.invalidate_file_notes(root, "dirty.py", "buffer")?;
        assert_eq!(status(root, "dirty.py")?, "valid");
        Ok(())
    }
}
