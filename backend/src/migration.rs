use crate::sessions::Sessions;
use anyhow::{ensure, Context, Result};
use rusqlite::{params, OptionalExtension};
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
            for table in ["sessions", "ledger", "attempts"] {
                let exists:bool=self.0.query_row("SELECT EXISTS(SELECT 1 FROM legacy.sqlite_master WHERE type='table' AND name=?1)",[table],|r|r.get(0))?;
                if exists {
                    // 表名来自固定列表，所有外部路径通过绑定参数传入。
                    let count = self.0.execute(
                        &format!("INSERT OR IGNORE INTO main.{table} SELECT * FROM legacy.{table}"),
                        [],
                    )?;
                    if table == "sessions" {
                        imported = count;
                    }
                }
            }
            transaction.commit()?;
            Ok(imported)
        })();
        let detach = self.0.execute_batch("DETACH DATABASE legacy");
        let imported = result?;
        detach?;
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
