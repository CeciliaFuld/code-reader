use crate::sessions::Sessions;
use anyhow::{ensure, Context, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{fs, path::Path};
use tokio_util::sync::CancellationToken;

pub fn copy_data(source: &Path, target: &Path, cancel: &CancellationToken) -> Result<Value> {
    ensure!(target.is_absolute(), "新数据目录需要绝对路径");
    let source = source.canonicalize()?;
    let target = if target.exists() {
        target.canonicalize()?
    } else {
        target
            .parent()
            .context("新目录缺少父目录")?
            .canonicalize()?
            .join(target.file_name().context("新目录名称无效")?)
    };
    ensure!(
        !target.starts_with(&source) && !source.starts_with(&target),
        "新旧目录不能相同或互相包含"
    );
    fs::create_dir_all(&target)?;
    ensure!(
        fs::read_dir(&target)?.next().is_none(),
        "请选择空目录，已有数据不会被覆盖"
    );
    let parent = target.parent().context("新数据目录缺少父目录")?;
    let stage = parent.join(format!(".code-reader-move-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&stage)?;
    let mut queue = vec![(source.clone(), stage.clone())];
    let mut files = 0u64;
    let mut bytes = 0u64;
    let mut entries = 0usize;
    while let Some((from, to)) = queue.pop() {
        for entry in fs::read_dir(from)? {
            ensure!(!cancel.is_cancelled(), "目录迁移已取消；原数据仍在原目录");
            entries += 1;
            ensure!(
                entries <= 30_000,
                "数据目录条目超过迁移上限，原数据保持完整，请先整理缓存"
            );
            let entry = entry?;
            let name = entry.file_name();
            let name_text = name.to_string_lossy();
            if matches!(
                name_text.as_ref(),
                "backend.lock" | "tmp" | "qoder-work" | "webview"
            ) {
                continue;
            }
            let kind = entry.file_type()?;
            ensure!(
                !kind.is_symlink(),
                "数据目录包含链接，请先移除链接后再迁移；原目录未改动"
            );
            let destination = to.join(name);
            if kind.is_dir() {
                fs::create_dir(&destination)?;
                queue.push((entry.path(), destination));
            } else if kind.is_file() {
                fs::copy(entry.path(), &destination)?;
                ensure!(
                    file_hash(&entry.path())? == file_hash(&destination)?,
                    "目录复制校验未通过，原目录未改动"
                );
                bytes += entry.metadata()?.len();
                files += 1;
            }
        }
    }
    ensure!(!cancel.is_cancelled(), "目录迁移已取消；原数据仍在原目录");
    // 只移除先前确认的空目标目录，绝不删除或移动原始数据。
    fs::remove_dir(&target)?;
    fs::rename(stage, &target)?;
    Ok(
        json!({"moved":true,"target":target,"files":files,"bytes":bytes,"sourcePreserved":true,"restartRequired":true}),
    )
}

fn file_hash(path: &Path) -> Result<Vec<u8>> {
    use std::io::Read;
    let mut file = fs::File::open(path)?;
    let mut buffer = [0u8; 64 * 1024];
    let mut digest = Sha256::new();
    loop {
        let count = file.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        digest.update(&buffer[..count]);
    }
    Ok(digest.finalize().to_vec())
}

fn table_columns(connection: &Connection, schema: &str, table: &str) -> Result<Vec<String>> {
    // schema 与 table 都来自本文件的固定列表，列名来自 SQLite 自身元数据。
    let mut statement =
        connection.prepare(&format!("PRAGMA {schema}.table_info(\"{table}\")"))?;
    let rows = statement.query_map([], |row| row.get::<_, String>(1))?;
    Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
}

/// 返回旧表与当前表的共同列（按主表列顺序）；旧表不存在时返回 None。
/// 旧表含有当前表没有的列时直接报错：宁可提示旧数据版本不兼容，也不静默丢数据。
fn shared_columns(connection: &Connection, table: &str) -> Result<Option<Vec<String>>> {
    let exists: bool = connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM legacy.sqlite_master WHERE type='table' AND name=?1)",
        [table],
        |row| row.get(0),
    )?;
    if !exists {
        return Ok(None);
    }
    let main_columns = table_columns(connection, "main", table)?;
    let legacy_columns = table_columns(connection, "legacy", table)?;
    ensure!(
        !main_columns.is_empty(),
        "当前数据库缺少表 {table}，无法迁移旧数据"
    );
    let unsupported: Vec<&str> = legacy_columns
        .iter()
        .filter(|column| !main_columns.contains(column))
        .map(String::as_str)
        .collect();
    ensure!(
        unsupported.is_empty(),
        "旧数据表 {table} 含有当前版本不支持的列（{}），旧数据版本不兼容，已停止迁移且未改动当前数据",
        unsupported.join("、")
    );
    let columns: Vec<String> = main_columns
        .into_iter()
        .filter(|column| legacy_columns.contains(column))
        .collect();
    ensure!(
        !columns.is_empty(),
        "旧数据表 {table} 与当前版本没有共同列，旧数据版本不兼容，已停止迁移"
    );
    Ok(Some(columns))
}

impl Sessions {
    pub fn migrate_legacy(&self, source: &Path, target: &Path) -> Result<Value> {
        let source = source.canonicalize().context("旧数据目录无法访问")?;
        if source == target.canonicalize()? {
            return Ok(json!({"imported":0,"sameDirectory":true}));
        }
        let path = source.join("sessions.sqlite");
        ensure!(path.is_file(), "旧目录没有会话数据库");
        self.0.execute_batch("CREATE TABLE IF NOT EXISTS legacy_imports (source TEXT PRIMARY KEY,updated TEXT NOT NULL)")?;
        let name = source.to_string_lossy().to_string();
        if self
            .0
            .query_row(
                "SELECT 1 FROM legacy_imports WHERE source=?1",
                [&name],
                |r| r.get::<_, u8>(0),
            )
            .optional()?
            .is_some()
        {
            return Ok(json!({"imported":0,"alreadyImported":true}));
        }
        // 迁移只读旧资料；现有锁用读取句柄即可排他锁定，避免额外要求旧目录写权限。
        let lock_path = source.join("backend.lock");
        let lock = match fs::File::open(&lock_path) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => fs::OpenOptions::new()
                .read(true)
                .write(true)
                .create_new(true)
                .open(&lock_path),
            result => result,
        }
        .with_context(|| format!("无法打开旧资料锁文件：{}", lock_path.display()))?;
        fs2::FileExt::try_lock_exclusive(&lock)
            .context("旧后台仍在使用数据，请先关闭旧版 Code Reader 后重试；不会覆盖当前数据")?;
        self.0
            .execute(
                "ATTACH DATABASE ?1 AS legacy",
                [path.to_string_lossy().as_ref()],
            )
            .context("无法连接旧资料数据库")?;
        let result = (|| -> Result<usize> {
            let transaction = self.0.unchecked_transaction()?;
            let mut imported = 0;
            // 对话、轮次、记忆与模型账本都要随旧库迁移：只搬 sessions 会丢失历史归属、
            // 已归档草稿/教学选项与记忆条目。表名来自固定列表，列名取两边元数据交集。
            for table in [
                "sessions",
                "ledger",
                "ledger_models",
                "attempts",
                "conversation_files",
                "conversations",
                "conversation_turns",
                "memory_entries",
            ] {
                let Some(columns) = shared_columns(&transaction, table)? else {
                    continue;
                };
                // 列名来自 SQLite 元数据；引用时加双引号，避免保留字/特殊字符破坏语句。
                let listed = columns
                    .iter()
                    .map(|column| format!("\"{}\"", column.replace('"', "\"\"")))
                    .collect::<Vec<_>>()
                    .join(",");
                let count = transaction.execute(
                    &format!(
                        "INSERT OR IGNORE INTO main.{table} ({listed}) SELECT {listed} FROM legacy.{table}"
                    ),
                    [],
                )?;
                if table == "sessions" {
                    imported = count;
                }
            }
            transaction.commit()?;
            Ok(imported)
        })();
        let detach = self.0.execute_batch("DETACH DATABASE legacy");
        let imported = result?;
        detach?;
        // 旧进程中断时留下的运行中/等待确认会话同样不能复活：迁移后立即收敛为终态。
        self.recover_interrupted_sessions()?;
        self.init_conversations()?;
        // 索引是派生数据，复制已停止后台的索引快照；缺失时后续按需重建。
        let mut indexes = 0;
        for entry in fs::read_dir(&source)
            .context("无法枚举旧资料目录")?
            .take(500)
        {
            let entry = entry.context("无法读取旧资料目录条目")?;
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if !entry
                .file_type()
                .context("无法读取旧资料条目类型")?
                .is_dir()
                || name.len() != 64
                || !name.bytes().all(|c| c.is_ascii_hexdigit())
            {
                continue;
            }
            let dest = target.join(name.as_ref());
            if dest.exists() {
                continue;
            }
            fs::create_dir_all(&dest)?;
            for file in [
                "index.sqlite3",
                "index.sqlite3-wal",
                "index.sqlite3-shm",
                "project-map.md",
            ] {
                let src = entry.path().join(file);
                if src.is_file() {
                    fs::copy(src, dest.join(file))?;
                }
            }
            indexes += 1;
        }
        self.0.execute(
            "INSERT INTO legacy_imports VALUES (?1,?2)",
            params![source.to_string_lossy(), chrono::Utc::now().to_rfc3339()],
        )?;
        Ok(json!({"imported":imported,"indexes":indexes,"sourcePreserved":true}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn legacy_import_is_idempotent_and_preserves_source() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let old = temp.path().join("old");
        let new = temp.path().join("new");
        let legacy = Sessions::open(&old)?;
        legacy.save(
            "a",
            "p",
            &json!({"path":"a.py","body":"原文","status":"completed"}),
        )?;
        drop(legacy);
        let current = Sessions::open(&new)?;
        assert_eq!(current.migrate_legacy(&old, &new)?["imported"], 1);
        assert_eq!(current.migrate_legacy(&old, &new)?["alreadyImported"], true);
        assert_eq!(current.get("a")?["body"], "原文");
        assert!(old.join("sessions.sqlite").exists());
        Ok(())
    }
    #[test]
    fn legacy_import_uses_read_only_lock_and_still_rejects_active_owner() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let old = temp.path().join("old");
        let new = temp.path().join("new");
        let legacy = Sessions::open(&old)?;
        legacy.save(
            "a",
            "p",
            &json!({"path":"a.py","body":"原文","status":"completed"}),
        )?;
        drop(legacy);
        let lock_path = old.join("backend.lock");
        drop(fs::File::create(&lock_path)?);
        let original = fs::metadata(&lock_path)?.permissions();
        let mut read_only = original.clone();
        read_only.set_readonly(true);
        fs::set_permissions(&lock_path, read_only)?;
        let result = (|| -> Result<()> {
            let current = Sessions::open(&new)?;
            let owner = fs::File::open(&lock_path)?;
            fs2::FileExt::try_lock_exclusive(&owner)?;
            assert!(current.migrate_legacy(&old, &new).is_err());
            drop(owner);
            assert_eq!(current.migrate_legacy(&old, &new)?["imported"], 1);
            assert_eq!(current.get("a")?["body"], "原文");
            assert!(fs::metadata(&lock_path)?.permissions().readonly());
            Ok(())
        })();
        fs::set_permissions(&lock_path, original)?;
        result
    }

    #[test]
    fn legacy_import_carries_conversations_memory_and_model_ledger() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let old = temp.path().join("old");
        let new = temp.path().join("new");
        let (archived_id, current_id, unlinked_id);
        {
            let legacy = Sessions::open(&old)?;
            // 旧对话：先填入草稿、教学选项与轮次，再开新对话使其归档。
            let archived = legacy.open_conversation("p", "a.py", true)?;
            archived_id = archived["id"].as_str().unwrap().to_owned();
            legacy.set_conversation_draft(&archived_id, "未完成的草稿")?;
            legacy.set_conversation_options(
                &archived_id,
                &json!({"syntax":"off","quiz":true,"syntaxQuiz":true,"logicQuiz":false,"language":"zh","task":"logic"}),
            )?;
            legacy.save(
                "turn-old",
                "p",
                &json!({
                    "conversationId":archived_id,"path":"a.py","created":"2026-01-01T00:00:00Z",
                    "body":"旧回答","status":"completed"
                }),
            )?;
            let current = legacy.new_conversation("p", "a.py")?;
            current_id = current["id"].as_str().unwrap().to_owned();
            legacy.save(
                "turn-new",
                "p",
                &json!({
                    "conversationId":current_id,"path":"a.py","created":"2026-01-02T00:00:00Z",
                    "body":"新回答","status":"completed"
                }),
            )?;
            // 旧版未关联对话的会话：迁移后应由 init_conversations 归入 b.py 的新对话。
            legacy.save(
                "turn-unlinked",
                "p",
                &json!({
                    "path":"b.py","created":"2026-01-03T00:00:00Z","body":"老记录","status":"completed"
                }),
            )?;
            // 旧进程中断时还在运行中的会话：迁移后应立即收敛为 failed，不能继续显示运行中。
            legacy.save(
                "turn-running",
                "p",
                &json!({
                    "path":"c.py","body":"半截回答","status":"running","gradeStatus":"running"
                }),
            )?;
            legacy.0.execute(
                "INSERT INTO memory_entries(id,root,path,kind,title,body,source_hash,status,updated,user_edited,source_refs)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)",
                params!["mem-1","p","a.py","codeNote","旧笔记","旧记忆正文","hash-1","valid","2026-01-01T00:00:00+00:00",1,"[]"],
            )?;
            legacy.reserve("req-1", "deepseek", "official", "CNY", Some(0.1), None, None)?;
            legacy.record_model("req-1", "deepseek-chat")?;
            legacy.settle("req-1", Some(0.12), "settled")?;
        }
        let current = Sessions::open(&new)?;
        let result = current.migrate_legacy(&old, &new)?;
        assert_eq!(result["imported"], 4);
        assert_eq!(result["sourcePreserved"], true);

        // memory.list 的数据源随迁移保留。
        let memory = current.list_memory(Some("p"), None, 0, 20)?;
        let items = memory["items"].as_array().unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["id"], "mem-1");
        assert_eq!(items[0]["text"], "旧记忆正文");
        assert_eq!(items[0]["userEdited"], true);
        // 迁移走 INSERT，记忆全文索引由触发器补建，检索索引必须同步可用。
        let fts_hits: u64 = current.0.query_row(
            "SELECT COUNT(*) FROM memory_fts WHERE memory_fts MATCH ?1",
            ["\"旧记忆正文\""],
            |r| r.get(0),
        )?;
        assert_eq!(fts_hits, 1);

        // 旧 conversation id、归档状态、草稿、教学选项与轮次关联都保留。
        let archived = current.conversation(&archived_id, 0, 30, false)?;
        assert_eq!(archived["archived"], true);
        assert_eq!(archived["draft"], "未完成的草稿");
        assert_eq!(archived["teaching"]["syntax"], "off");
        assert_eq!(archived["teaching"]["language"], "zh");
        assert_eq!(archived["turnCount"], 1);
        assert_eq!(archived["turns"][0]["body"], "旧回答");
        assert_eq!(archived["turns"][0]["conversationId"], archived_id);
        let open = current.open_conversation("p", "a.py", false)?;
        assert_eq!(open["id"], current_id);
        assert_eq!(open["turnCount"], 1);
        assert_eq!(open["turns"][0]["body"], "新回答");
        let linked = current.open_conversation("p", "b.py", false)?;
        unlinked_id = linked["id"].as_str().unwrap().to_owned();
        assert_eq!(linked["turnCount"], 1);
        assert_eq!(linked["turns"][0]["body"], "老记录");
        assert_eq!(linked["turns"][0]["legacy"], true);
        let interrupted = current.get("turn-running")?;
        assert_eq!(interrupted["status"], "failed");
        assert_eq!(interrupted["gradeStatus"], "failed");
        assert_eq!(interrupted["body"], "半截回答");

        // 模型账本随迁移保留，并仍能按模型归类。
        let usage = current.usage()?;
        assert!(usage["byModel"]
            .as_array()
            .unwrap()
            .iter()
            .any(|row| row["model"] == "deepseek-chat" && row["spent"] == 0.12));

        // 重启（再次 init_conversations）不重复建轮次，旧对话仍归到原 id。
        let turns_before: u64 =
            current
                .0
                .query_row("SELECT COUNT(*) FROM conversation_turns", [], |r| r.get(0))?;
        assert_eq!(turns_before, 4);
        drop(current);
        let reopened = Sessions::open(&new)?;
        let turns_after: u64 =
            reopened
                .0
                .query_row("SELECT COUNT(*) FROM conversation_turns", [], |r| r.get(0))?;
        assert_eq!(turns_after, 4);
        assert_eq!(
            reopened.open_conversation("p", "a.py", false)?["id"],
            current_id
        );
        assert_eq!(
            reopened.conversation(&archived_id, 0, 30, false)?["turnCount"],
            1
        );
        assert_eq!(
            reopened.open_conversation("p", "b.py", false)?["id"],
            unlinked_id
        );
        Ok(())
    }

    #[test]
    fn legacy_import_maps_older_tables_by_shared_columns() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let old = temp.path().join("old");
        let new = temp.path().join("new");
        fs::create_dir_all(&old)?;
        {
            let legacy = Connection::open(old.join("sessions.sqlite"))?;
            legacy.execute_batch(
                "CREATE TABLE sessions (id TEXT PRIMARY KEY, root TEXT NOT NULL, data TEXT NOT NULL, updated TEXT NOT NULL);
                 CREATE TABLE conversation_files (id TEXT PRIMARY KEY, root TEXT NOT NULL COLLATE NOCASE, path TEXT NOT NULL COLLATE NOCASE, UNIQUE(root,path));
                 -- 旧版本还没有 archived/draft/teaching 列，靠当前表默认值补齐。
                 CREATE TABLE conversations (id TEXT PRIMARY KEY, file_id TEXT NOT NULL, title TEXT NOT NULL, created TEXT NOT NULL, updated TEXT NOT NULL);
                 CREATE TABLE conversation_turns (session_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, created TEXT NOT NULL);
                 -- 旧记忆表还没有 user_edited/source_refs 列。
                 CREATE TABLE memory_entries (id TEXT PRIMARY KEY,root TEXT NOT NULL,path TEXT NOT NULL,kind TEXT NOT NULL,title TEXT NOT NULL,body TEXT NOT NULL,source_hash TEXT NOT NULL,status TEXT NOT NULL,updated TEXT NOT NULL);",
            )?;
            legacy.execute(
                "INSERT INTO conversation_files VALUES ('file-1','p','a.py')",
                [],
            )?;
            legacy.execute(
                "INSERT INTO conversations VALUES ('conv-old','file-1','a.py','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')",
                [],
            )?;
            let data = json!({"conversationId":"conv-old","path":"a.py","body":"旧回答","status":"completed"})
                .to_string();
            legacy.execute(
                "INSERT INTO sessions VALUES ('s-old','p',?1,'2026-01-01T00:00:00Z')",
                [&data],
            )?;
            legacy.execute(
                "INSERT INTO conversation_turns VALUES ('s-old','conv-old','2026-01-01T00:00:00Z')",
                [],
            )?;
            legacy.execute(
                "INSERT INTO memory_entries VALUES ('mem-old','p','a.py','codeNote','旧笔记','旧记忆','hash','valid','2026-01-01T00:00:00Z')",
                [],
            )?;
        }
        let current = Sessions::open(&new)?;
        let result = current.migrate_legacy(&old, &new)?;
        assert_eq!(result["imported"], 1);
        let conversation = current.conversation("conv-old", 0, 30, false)?;
        // 旧 id 正常保留，缺失的新列由默认值补齐。
        assert_eq!(conversation["archived"], false);
        assert_eq!(conversation["draft"], "");
        assert_eq!(conversation["teaching"], json!({}));
        assert_eq!(conversation["title"], "a.py");
        assert_eq!(conversation["turnCount"], 1);
        assert_eq!(
            current.open_conversation("p", "a.py", false)?["id"],
            "conv-old"
        );
        let memory = current.list_memory(Some("p"), None, 0, 20)?;
        let items = memory["items"].as_array().unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["text"], "旧记忆");
        assert_eq!(items[0]["userEdited"], false);
        assert_eq!(items[0]["sources"], json!([]));
        Ok(())
    }

    #[test]
    fn legacy_import_refuses_unknown_columns_instead_of_silently_dropping_data() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let old = temp.path().join("old");
        let new = temp.path().join("new");
        fs::create_dir_all(&old)?;
        {
            let legacy = Connection::open(old.join("sessions.sqlite"))?;
            legacy.execute_batch(
                "CREATE TABLE sessions (id TEXT PRIMARY KEY, root TEXT NOT NULL, data TEXT NOT NULL, updated TEXT NOT NULL);
                 -- ledger 多出一列当前版本不认识的数据；复制应先写 sessions 再在 ledger 报错并整体回滚。
                 CREATE TABLE ledger (id TEXT PRIMARY KEY, day TEXT NOT NULL, month TEXT NOT NULL, unit TEXT NOT NULL, provider TEXT NOT NULL, route TEXT NOT NULL, amount REAL, estimate REAL, status TEXT NOT NULL, future_column TEXT);",
            )?;
            legacy.execute(
                "INSERT INTO sessions VALUES ('s-1','p','{}','2026-01-01T00:00:00Z')",
                [],
            )?;
            legacy.execute(
                "INSERT INTO ledger VALUES ('l-1','2026-01-01','2026-01','CNY','deepseek','official',0.1,NULL,'settled','新版本字段')",
                [],
            )?;
        }
        let current = Sessions::open(&new)?;
        let error = current.migrate_legacy(&old, &new).unwrap_err().to_string();
        assert!(error.contains("旧数据版本不兼容"), "实际错误：{error}");
        assert!(error.contains("ledger"), "实际错误：{error}");
        // 整个复制在事务内回滚：已写的 sessions 也必须撤销，不能只搬一半。
        let sessions: u64 = current
            .0
            .query_row("SELECT COUNT(*) FROM sessions", [], |r| r.get(0))?;
        let ledger: u64 = current
            .0
            .query_row("SELECT COUNT(*) FROM ledger", [], |r| r.get(0))?;
        assert_eq!((sessions, ledger), (0, 0));
        // 失败不写入幂等标记，修正旧库后还能重试。
        let imports: u64 = current
            .0
            .query_row("SELECT COUNT(*) FROM legacy_imports", [], |r| r.get(0))?;
        assert_eq!(imports, 0);
        Ok(())
    }

    #[test]
    fn data_move_checks_copies_and_preserves_original() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let old = temp.path().join("old");
        let new = temp.path().join("new");
        let db = Sessions::open(&old)?;
        db.save("a", "p", &json!({"path":"a.py","body":"原文"}))?;
        db.0.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)")?;
        fs::create_dir(old.join("webview"))?;
        fs::write(old.join("webview/cache"), "可重建的界面缓存")?;
        let token = CancellationToken::new();
        assert_eq!(copy_data(&old, &new, &token)?["sourcePreserved"], true);
        assert_eq!(Sessions::open(&new)?.get("a")?["body"], "原文");
        assert!(!new.join("webview").exists());
        assert_eq!(db.get("a")?["body"], "原文");
        assert!(copy_data(&old, &new, &token).is_err());
        assert!(copy_data(&old, &old.join("nested"), &token).is_err());
        Ok(())
    }
}
