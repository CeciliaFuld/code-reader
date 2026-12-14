use crate::sessions::Sessions;
use anyhow::{ensure, Context, Result};
use chrono::Utc;
use code_reader_backend::{index::redact_secrets, providers::ChatMessage};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};

fn relative_path(path: &str) -> Result<String> {
    let path = path.replace('\\', "/");
    ensure!(
        !path.is_empty()
            && !path.starts_with('/')
            && !path.contains(':')
            && !path.chars().any(char::is_control)
            && path
                .split('/')
                .all(|p| !p.is_empty() && p != "." && p != ".."),
        "需要项目中的相对文件路径"
    );
    Ok(path)
}

pub(crate) fn public_turn(mut item: Value, raw: bool) -> Value {
    if let Some(object) = item.as_object_mut() {
        object.remove("gradePrompt");
        if !raw {
            object.remove("context");
            object.remove("historyContext");
        }
    }
    // 原文页同样不能绕过“先作答、再揭晓”；参考答案只通过 reveal 入口读取。
    if let Some(quiz) = item.get_mut("quiz").and_then(Value::as_object_mut) {
        quiz.remove("answer");
        quiz.remove("rubric");
    }
    item
}

impl Sessions {
    pub(crate) fn init_conversations(&self) -> Result<()> {
        self.0.execute_batch(
            "CREATE TABLE IF NOT EXISTS conversation_files (
                id TEXT PRIMARY KEY, root TEXT NOT NULL COLLATE NOCASE,
                path TEXT NOT NULL COLLATE NOCASE, UNIQUE(root,path));
             CREATE TABLE IF NOT EXISTS conversations (
                id TEXT PRIMARY KEY, file_id TEXT NOT NULL, title TEXT NOT NULL,
                archived INTEGER NOT NULL DEFAULT 0, draft TEXT NOT NULL DEFAULT '',
                teaching TEXT NOT NULL DEFAULT '{}', created TEXT NOT NULL, updated TEXT NOT NULL);
             CREATE UNIQUE INDEX IF NOT EXISTS conversation_current ON conversations(file_id) WHERE archived=0;
             CREATE INDEX IF NOT EXISTS conversation_file_history ON conversations(file_id,updated DESC);
             CREATE TABLE IF NOT EXISTS conversation_turns (
                session_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, created TEXT NOT NULL);
             CREATE INDEX IF NOT EXISTS turns_conversation ON conversation_turns(conversation_id,created,session_id);",
        )?;
        // 遍历全部未迁移记录；旧 history 的 LIMIT 20 只是列表限制，不能用来迁移。
        let transaction = self.0.unchecked_transaction()?;
        let mut stmt = transaction.prepare(
            "SELECT s.id,s.root,s.data,s.updated FROM sessions s
             LEFT JOIN conversation_turns t ON t.session_id=s.id WHERE t.session_id IS NULL
             ORDER BY s.updated,s.rowid",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
            ))
        })?;
        let records = rows.collect::<std::result::Result<Vec<_>, _>>()?;
        drop(stmt);
        for (session_id, root, data, updated) in records {
            let mut session: Value = serde_json::from_str(&data)?;
            if session["kind"] == "projectSummary" {
                continue;
            }
            let Some(path) = session["path"].as_str() else {
                continue;
            };
            if relative_path(path).is_err() {
                continue;
            }
            // 旧进程可能已保存会话正文，尚未来得及关联消息。原对话即使归档或改名也要保留。
            let existing: Option<String> = transaction
                .query_row(
                    "SELECT c.id FROM conversations c JOIN conversation_files f ON f.id=c.file_id
                 WHERE c.id=?1 AND f.root=?2",
                    params![session["conversationId"].as_str(), root],
                    |row| row.get(0),
                )
                .optional()?;
            let conversation_id = match existing {
                Some(id) => id,
                None => {
                    let id = self
                        .current_conversation_id(&root, path, true)?
                        .context("找不到对话")?;
                    session["conversationId"] = json!(id);
                    session["legacy"] = json!(true);
                    if session.get("created").is_none() {
                        session["created"] = json!(updated);
                    }
                    transaction.execute(
                        "UPDATE sessions SET data=?2 WHERE id=?1",
                        params![session_id, session.to_string()],
                    )?;
                    id
                }
            };
            let created = session["created"].as_str().unwrap_or(&updated);
            transaction.execute(
                "INSERT INTO conversation_turns VALUES (?1,?2,?3)",
                params![session_id, conversation_id, created],
            )?;
        }
        transaction.commit()?;
        Ok(())
    }

    fn file_id(&self, root: &str, path: &str, create: bool) -> Result<Option<String>> {
        let path = relative_path(path)?;
        let found = self
            .0
            .query_row(
                "SELECT id FROM conversation_files WHERE root=?1 AND path=?2",
                params![root, path],
                |r| r.get(0),
            )
            .optional()?;
        if found.is_some() || !create {
            return Ok(found);
        }
        let id = uuid::Uuid::new_v4().to_string();
        self.0.execute(
            "INSERT INTO conversation_files VALUES (?1,?2,?3)",
            params![id, root, path],
        )?;
        Ok(Some(id))
    }

    fn current_conversation_id(
        &self,
        root: &str,
        path: &str,
        create: bool,
    ) -> Result<Option<String>> {
        let Some(file) = self.file_id(root, path, create)? else {
            return Ok(None);
        };
        let current: Option<String> = self
            .0
            .query_row(
                "SELECT id FROM conversations WHERE file_id=?1 AND archived=0",
                [&file],
                |r| r.get(0),
            )
            .optional()?;
        if current.is_some() || !create {
            return Ok(current);
        }
        Ok(Some(self.create_conversation(&file, path)?))
    }

    pub fn open_conversation(&self, root: &str, path: &str, create: bool) -> Result<Value> {
        let Some(id) = self.current_conversation_id(root, path, create)? else {
            return Ok(Value::Null);
        };
        self.conversation(&id, 0, 30, false)
    }

    fn create_conversation(&self, file: &str, path: &str) -> Result<String> {
        let id = uuid::Uuid::new_v4().to_string();
        let now = Utc::now().to_rfc3339();
        self.0.execute(
            "INSERT INTO conversations(id,file_id,title,created,updated) VALUES (?1,?2,?3,?4,?4)",
            params![id, file, path.rsplit('/').next().unwrap_or(path), now],
        )?;
        Ok(id)
    }

    pub fn new_conversation(&self, root: &str, path: &str) -> Result<Value> {
        let file = self.file_id(root, path, true)?.context("找不到文件")?;
        let transaction = self.0.unchecked_transaction()?;
        self.0.execute(
            "UPDATE conversations SET archived=1 WHERE file_id=?1 AND archived=0",
            [&file],
        )?;
        let id = self.create_conversation(&file, path)?;
        transaction.commit()?;
        self.conversation(&id, 0, 30, false)
    }

    pub fn conversation(&self, id: &str, offset: usize, limit: usize, raw: bool) -> Result<Value> {
        let mut value = self.0.query_row(
            "SELECT c.id,f.root,f.path,c.title,c.archived,c.draft,c.teaching,c.created,c.updated
             FROM conversations c JOIN conversation_files f ON f.id=c.file_id WHERE c.id=?1",
            [id], |r| Ok(json!({"id":r.get::<_,String>(0)?,"root":r.get::<_,String>(1)?,"path":r.get::<_,String>(2)?,
                "title":r.get::<_,String>(3)?,"archived":r.get::<_,bool>(4)?,"draft":r.get::<_,String>(5)?,
                "teaching":serde_json::from_str::<Value>(&r.get::<_,String>(6)?).unwrap_or(json!({})),
                "created":r.get::<_,String>(7)?,"updated":r.get::<_,String>(8)?})),
        ).context("找不到对话")?;
        let limit = limit.clamp(1, 100);
        let mut statement = self.0.prepare(
            "SELECT s.data FROM conversation_turns t JOIN sessions s ON s.id=t.session_id
             WHERE t.conversation_id=?1 ORDER BY t.created DESC,t.rowid DESC LIMIT ?2 OFFSET ?3",
        )?;
        let rows = statement
            .query_map(params![id, limit + 1, offset.min(i64::MAX as usize)], |r| {
                r.get::<_, String>(0)
            })?;
        let current_path = value["path"].as_str().context("对话缺少当前文件路径")?;
        let mut turns = rows
            .map(|row| {
                let mut turn = public_turn(serde_json::from_str(&row?)?, raw);
                turn["currentPath"] = json!(current_path);
                Ok(turn)
            })
            .collect::<Result<Vec<_>>>()?;
        value["hasMore"] = json!(turns.len() > limit);
        turns.truncate(limit);
        turns.reverse();
        value["turns"] = json!(turns);
        value["turnCount"] = json!(self.0.query_row(
            "SELECT COUNT(*) FROM conversation_turns WHERE conversation_id=?1",
            [id],
            |r| r.get::<_, u64>(0)
        )?);
        Ok(value)
    }

    pub fn list_conversations(
        &self,
        root: Option<&str>,
        path: Option<&str>,
        archived: Option<bool>,
        offset: usize,
        limit: usize,
    ) -> Result<Value> {
        let limit = limit.clamp(1, 100);
        let mut stmt=self.0.prepare(
            "SELECT c.id,f.root,f.path,c.title,c.archived,c.updated,
             (SELECT COUNT(*) FROM conversation_turns t WHERE t.conversation_id=c.id)
             FROM conversations c JOIN conversation_files f ON f.id=c.file_id
             WHERE (?1 IS NULL OR f.root=?1) AND (?2 IS NULL OR f.path=?2) AND (?3 IS NULL OR c.archived=?3)
             ORDER BY c.updated DESC,c.rowid DESC LIMIT ?4 OFFSET ?5")?;
        let rows=stmt.query_map(params![root,path,archived,limit+1,offset.min(i64::MAX as usize)],|r|Ok(json!({
            "id":r.get::<_,String>(0)?,"root":r.get::<_,String>(1)?,"path":r.get::<_,String>(2)?,"title":r.get::<_,String>(3)?,
            "archived":r.get::<_,bool>(4)?,"updated":r.get::<_,String>(5)?,"turnCount":r.get::<_,u64>(6)?})))?;
        let mut items = rows.collect::<std::result::Result<Vec<_>, _>>()?;
        let more = items.len() > limit;
        items.truncate(limit);
        Ok(json!({"items":items,"hasMore":more}))
    }

    pub fn archive_conversation(&self, id: &str) -> Result<()> {
        ensure!(
            self.0.execute(
                "UPDATE conversations SET archived=1,updated=?2 WHERE id=?1",
                params![id, Utc::now().to_rfc3339()]
            )? == 1,
            "找不到对话"
        );
        Ok(())
    }

    pub fn restore_conversation(&self, id: &str) -> Result<Value> {
        let file: String = self
            .0
            .query_row("SELECT file_id FROM conversations WHERE id=?1", [id], |r| {
                r.get(0)
            })
            .context("找不到对话")?;
        let transaction = self.0.unchecked_transaction()?;
        self.0.execute(
            "UPDATE conversations SET archived=1 WHERE file_id=?1 AND archived=0",
            [&file],
        )?;
        self.0.execute(
            "UPDATE conversations SET archived=0,updated=?2 WHERE id=?1",
            params![id, Utc::now().to_rfc3339()],
        )?;
        transaction.commit()?;
        self.conversation(id, 0, 30, false)
    }

    pub fn set_conversation_draft(&self, id: &str, draft: &str) -> Result<()> {
        ensure!(draft.len() <= 16_000, "草稿最多16000字节");
        ensure!(
            self.0.execute(
                "UPDATE conversations SET draft=?2 WHERE id=?1",
                params![id, redact_secrets(draft)]
            )? == 1,
            "找不到对话"
        );
        Ok(())
    }

    pub fn set_conversation_options(&self, id: &str, options: &Value) -> Result<Value> {
        let parsed: code_reader_backend::teaching::TeachingOptions =
            serde_json::from_value(options.clone())?;
        parsed.validate()?;
        ensure!(
            self.0.execute(
                "UPDATE conversations SET teaching=?2 WHERE id=?1",
                params![id, serde_json::to_string(&parsed)?]
            )? == 1,
            "找不到对话"
        );
        self.conversation(id, 0, 30, false)
    }

    pub fn rename_conversation_file(&self, root: &str, old: &str, new: &str) -> Result<()> {
        let old = relative_path(old)?;
        let new = relative_path(new)?;
        let old_name = old.rsplit('/').next().unwrap_or(&old);
        let new_name = new.rsplit('/').next().unwrap_or(&new);
        let transaction = self.0.unchecked_transaction()?;
        let source: Option<String> = transaction
            .query_row(
                "SELECT id FROM conversation_files WHERE root=?1 AND path=?2",
                params![root, old],
                |r| r.get(0),
            )
            .optional()?;
        let Some(source) = source else {
            // 源路径没有对话记录时没有需要合并或改名的历史。
            return Ok(());
        };
        let target: Option<String> = transaction
            .query_row(
                "SELECT id FROM conversation_files WHERE root=?1 AND path=?2",
                params![root, new],
                |r| r.get(0),
            )
            .optional()?;
        match target {
            // 目标路径已有历史（改名到一个已存在的名字）：在事务内合并文件行。
            // 先归档目标当前对话，再把源的全部对话挂到目标文件下，避免撞唯一索引。
            Some(target) if target != source => {
                let source_current: bool = transaction.query_row(
                    "SELECT EXISTS(SELECT 1 FROM conversations WHERE file_id=?1 AND archived=0)",
                    [&source],
                    |r| r.get(0),
                )?;
                let target_current: bool = transaction.query_row(
                    "SELECT EXISTS(SELECT 1 FROM conversations WHERE file_id=?1 AND archived=0)",
                    [&target],
                    |r| r.get(0),
                )?;
                if source_current && target_current {
                    transaction.execute(
                        "UPDATE conversations SET archived=1,updated=?2 WHERE file_id=?1 AND archived=0",
                        params![target, Utc::now().to_rfc3339()],
                    )?;
                }
                transaction.execute(
                    "UPDATE conversations SET file_id=?2,
                        title=CASE WHEN title=?3 THEN ?4 ELSE title END
                     WHERE file_id=?1",
                    params![source, target, old_name, new_name],
                )?;
                transaction.execute("DELETE FROM conversation_files WHERE id=?1", [&source])?;
            }
            // 目标不存在，或旧名与新名指向同一文件行（大小写等别名）：只改路径与标题。
            _ => {
                transaction.execute(
                    "UPDATE conversation_files SET path=?2 WHERE id=?1",
                    params![source, new],
                )?;
                transaction.execute(
                    "UPDATE conversations SET title=?2 WHERE file_id=?1 AND title=?3",
                    params![source, new_name, old_name],
                )?;
            }
        }
        transaction.commit()?;
        Ok(())
    }

    /// 文件已从项目删除或改名：把该路径的当前对话归档，历史仍可在归档列表中回看。
    /// 没有文件记录时无需处理；路径必须是项目内的安全相对路径。
    pub fn archive_deleted_file(&self, root: &str, path: &str) -> Result<()> {
        let path = relative_path(path)?;
        let file: Option<String> = self
            .0
            .query_row(
                "SELECT id FROM conversation_files WHERE root=?1 AND path=?2",
                params![root, path],
                |r| r.get(0),
            )
            .optional()?;
        let Some(file) = file else {
            return Ok(());
        };
        self.0.execute(
            "UPDATE conversations SET archived=1,updated=?2 WHERE file_id=?1 AND archived=0",
            params![file, Utc::now().to_rfc3339()],
        )?;
        Ok(())
    }

    pub fn validate_conversation(&self, id: &str, root: &str, path: &str) -> Result<()> {
        let exists:bool=self.0.query_row("SELECT EXISTS(SELECT 1 FROM conversations c JOIN conversation_files f ON f.id=c.file_id WHERE c.id=?1 AND c.archived=0 AND f.root=?2 AND f.path=?3)",params![id,root,relative_path(path)?],|r|r.get(0))?;
        ensure!(exists, "当前对话不属于此文件，或已归档，请重新打开文件对话");
        Ok(())
    }

    pub(crate) fn link_turn(&self, id: &str, session: &Value) -> Result<()> {
        let Some(conversation) = session["conversationId"].as_str() else {
            return Ok(());
        };
        let created = session["created"]
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| Utc::now().to_rfc3339());
        self.0.execute(
            "INSERT OR IGNORE INTO conversation_turns VALUES (?1,?2,?3)",
            params![id, conversation, created],
        )?;
        self.0.execute(
            "UPDATE conversations SET updated=?2 WHERE id=?1",
            params![conversation, Utc::now().to_rfc3339()],
        )?;
        Ok(())
    }

    pub fn conversation_messages(
        &self,
        id: &str,
        budget: usize,
    ) -> Result<(Vec<ChatMessage>, bool)> {
        let value = self.conversation(id, 0, 30, true)?;
        let mut groups = Vec::new();
        let mut remaining = budget;
        let mut truncated = value["hasMore"] == true;
        for turn in value["turns"].as_array().context("缺少消息")?.iter().rev() {
            if turn["status"] != "completed" {
                continue;
            }
            let question = turn["question"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| {
                    format!(
                        "解释 {}:{}-{}{}",
                        turn["path"].as_str().unwrap_or(""),
                        turn["startLine"],
                        turn["endLine"],
                        if turn["legacy"] == true {
                            "（旧版记录，原提问未保存）"
                        } else {
                            ""
                        }
                    )
                });
            let context = turn["historyContext"].as_str().unwrap_or("");
            let mut user = format!("{question}\n{context}");
            let mut assistant = turn["body"].as_str().unwrap_or("").to_owned();
            if let Some(q) = turn["quiz"]["question"].as_str() {
                assistant.push_str(&format!("\n检验问题：{q}"));
            }
            if assistant.trim().is_empty() {
                continue;
            }
            let mut messages = Vec::new();
            // 长回答只缩短模型输入窗口，数据库中的原始消息不动。
            let pair_size = user.chars().count() + assistant.chars().count();
            if pair_size > remaining {
                if groups.is_empty() && remaining >= 512 {
                    let user_budget = (remaining / 3).min(user.chars().count());
                    user = user.chars().take(user_budget).collect();
                    assistant = assistant
                        .chars()
                        .take(remaining.saturating_sub(user_budget + 32))
                        .collect();
                    assistant.push_str("\n[较早消息已截短，原文保存在本机]");
                } else {
                    truncated = true;
                    break;
                }
                truncated = true;
            }
            messages.push(ChatMessage {
                role: "user".into(),
                content: user,
            });
            messages.push(ChatMessage {
                role: "assistant".into(),
                content: assistant,
            });
            if let (Some(answer), Some(feedback)) =
                (turn["studentAnswer"].as_str(), turn["feedback"].as_str())
            {
                if !answer.is_empty()
                    && !feedback.is_empty()
                    && answer.chars().count()
                        + feedback.chars().count()
                        + messages
                            .iter()
                            .map(|m| m.content.chars().count())
                            .sum::<usize>()
                        <= remaining
                {
                    messages.push(ChatMessage {
                        role: "user".into(),
                        content: format!("我的检验作答：{answer}"),
                    });
                    messages.push(ChatMessage {
                        role: "assistant".into(),
                        content: feedback.to_owned(),
                    });
                }
            }
            let size = messages
                .iter()
                .map(|m| m.content.chars().count())
                .sum::<usize>();
            remaining = remaining.saturating_sub(size);
            groups.push(messages);
            if remaining < 128 {
                truncated = true;
                break;
            }
        }
        groups.reverse();
        Ok((groups.into_iter().flatten().collect(), truncated))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_identity_archive_restart_and_history_window() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let id;
        {
            let db = Sessions::open(dir.path())?;
            let a = db.open_conversation("project", "a.py", true)?;
            id = a["id"].as_str().unwrap().to_owned();
            let b = db.open_conversation("project", "b.py", true)?;
            assert_ne!(a["id"], b["id"]);
            assert_ne!(a["id"], db.open_conversation("other", "a.py", true)?["id"]);
            db.set_conversation_draft(&id, "接着问这里")?;
            for n in 0..32 {
                db.save(&format!("t{n:02}"),"project",&json!({"conversationId":id,"path":"a.py","created":format!("2026-01-01T00:00:{n:02}Z"),"question":format!("问题{n}"),"body":format!("解释{n}"),"status":"completed","quiz":{"question":"预测一下","answer":"隐藏","rubric":["隐藏"]}}))?;
            }
            let a = db.open_conversation("project", "a.py", true)?;
            assert_eq!(a["turnCount"], 32);
            assert_eq!(a["hasMore"], true);
            assert_eq!(a["draft"], "接着问这里");
            assert!(a["turns"][0]["quiz"].get("answer").is_none());
            let (messages, _) = db.conversation_messages(&id, 600)?;
            assert!(messages.iter().any(|m| m.content.contains("问题31")));
            assert!(messages.iter().all(|m| !m.content.contains("隐藏")));
            let new = db.new_conversation("project", "a.py")?;
            assert_ne!(new["id"], id);
            assert_eq!(db.conversation(&id, 0, 30, false)?["archived"], true);
            db.restore_conversation(&id)?;
            db.rename_conversation_file("project", "a.py", "renamed.py")?;
        }
        let db = Sessions::open(dir.path())?;
        let a = db.open_conversation("project", "renamed.py", false)?;
        assert_eq!(a["id"], id);
        assert_eq!(a["turnCount"], 32);
        Ok(())
    }

    #[test]
    fn renaming_onto_an_existing_file_merges_history_without_unique_conflicts() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let db = Sessions::open(dir.path())?;
        let a1 = db.open_conversation("project", "a.py", true)?;
        let a1_id = a1["id"].as_str().unwrap().to_owned();
        db.save(
            "a1-turn",
            "project",
            &json!({"conversationId":a1_id,"path":"a.py","created":"2026-01-01T00:00:00Z","status":"completed","body":"旧回答"}),
        )?;
        // 用户自定义标题不跟随文件名。
        db.0.execute(
            "UPDATE conversations SET title='自定义标题' WHERE id=?1",
            [&a1_id],
        )?;
        let a2 = db.new_conversation("project", "a.py")?;
        let a2_id = a2["id"].as_str().unwrap().to_owned();
        db.save(
            "a2-turn",
            "project",
            &json!({"conversationId":a2_id,"path":"a.py","created":"2026-01-02T00:00:00Z","status":"completed","body":"当前回答"}),
        )?;

        let b1 = db.open_conversation("project", "b.py", true)?;
        let b1_id = b1["id"].as_str().unwrap().to_owned();
        db.save(
            "b1-turn",
            "project",
            &json!({"conversationId":b1_id,"path":"b.py","created":"2026-01-03T00:00:00Z","status":"completed","body":"b旧回答"}),
        )?;
        let b2 = db.new_conversation("project", "b.py")?;
        let b2_id = b2["id"].as_str().unwrap().to_owned();

        db.rename_conversation_file("project", "a.py", "b.py")?;

        // 源 a.py 的当前对话成为 b.py 的唯一当前对话；b.py 原有当前对话被归档。
        let current = db.open_conversation("project", "b.py", false)?;
        assert_eq!(current["id"], a2_id);
        assert_eq!(current["archived"], false);
        assert!(db.open_conversation("project", "a.py", false)?.is_null());
        let listed = db.list_conversations(Some("project"), Some("b.py"), None, 0, 50)?;
        let items = listed["items"].as_array().unwrap();
        assert_eq!(items.len(), 4);
        let currents: Vec<_> = items
            .iter()
            .filter(|item| item["archived"] == false)
            .collect();
        assert_eq!(currents.len(), 1);
        assert_eq!(currents[0]["id"], a2_id);
        for id in [&a1_id, &a2_id, &b1_id, &b2_id] {
            assert!(
                items.iter().any(|item| item["id"] == *id),
                "改名后缺少历史对话 {id}"
            );
        }
        // 自动标题跟随新文件名；自定义标题保持不变；历史轮次全部保留。
        let a1 = db.conversation(&a1_id, 0, 30, false)?;
        assert_eq!(a1["archived"], true);
        assert_eq!(a1["title"], "自定义标题");
        assert_eq!(a1["turnCount"], 1);
        assert_eq!(db.conversation(&a2_id, 0, 30, false)?["title"], "b.py");
        assert_eq!(db.conversation(&a2_id, 0, 30, false)?["turnCount"], 1);
        assert_eq!(db.conversation(&b1_id, 0, 30, false)?["title"], "b.py");
        assert_eq!(db.conversation(&b2_id, 0, 30, false)?["archived"], true);

        // 再改名到尚不存在的路径：直接改路径与自动标题，历史不受影响。
        db.rename_conversation_file("project", "b.py", "c.py")?;
        assert_eq!(db.open_conversation("project", "c.py", false)?["id"], a2_id);
        assert_eq!(db.conversation(&a2_id, 0, 30, false)?["title"], "c.py");
        assert_eq!(db.conversation(&a1_id, 0, 30, false)?["title"], "自定义标题");
        assert!(db.open_conversation("project", "b.py", false)?.is_null());
        Ok(())
    }

    #[test]
    fn renaming_archived_only_file_keeps_target_current_conversation() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let db = Sessions::open(dir.path())?;
        let d = db.open_conversation("project", "d.py", true)?;
        db.archive_conversation(d["id"].as_str().unwrap())?;
        let b = db.open_conversation("project", "b.py", true)?;
        let b_id = b["id"].as_str().unwrap().to_owned();
        db.rename_conversation_file("project", "d.py", "b.py")?;
        // 源文件没有当前对话时，目标当前对话保持不变；归档历史照常并入。
        assert_eq!(db.open_conversation("project", "b.py", false)?["id"], b_id);
        let merged = db.conversation(d["id"].as_str().unwrap(), 0, 30, false)?;
        assert_eq!(merged["archived"], true);
        assert_eq!(merged["title"], "b.py");
        assert!(db.open_conversation("project", "d.py", false)?.is_null());
        Ok(())
    }

    #[test]
    fn archived_deleted_file_keeps_history_and_reopens_empty() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let db = Sessions::open(dir.path())?;
        let old = db.open_conversation("project", "gone.py", true)?;
        let old_id = old["id"].as_str().unwrap().to_owned();
        db.save(
            "turn",
            "project",
            &json!({"conversationId":old_id,"path":"gone.py","created":"2026-01-01T00:00:00Z","status":"completed","body":"解释"}),
        )?;
        db.archive_deleted_file("project", "gone.py")?;
        // 文件删除后当前对话为空，旧对话与轮次仍保留在归档列表。
        assert!(db.open_conversation("project", "gone.py", false)?.is_null());
        let archived = db.list_conversations(Some("project"), None, Some(true), 0, 30)?;
        assert!(archived["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["id"] == old_id && item["turnCount"] == 1));
        assert_eq!(db.conversation(&old_id, 0, 30, false)?["archived"], true);
        // 之后同名文件重新出现可以开启新对话，不覆盖旧历史。
        let fresh = db.open_conversation("project", "gone.py", true)?;
        assert_ne!(fresh["id"], old_id);
        assert!(db.archive_deleted_file("project", "../escape.py").is_err());
        assert!(db.archive_deleted_file("project", "C:\\escape.py").is_err());
        Ok(())
    }

    #[test]
    fn migrates_more_than_twenty_legacy_records_without_inventing_answers() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let db = Sessions::open(dir.path())?;
        for n in 0..25 {
            db.save(
                &format!("old{n}"),
                "p",
                &json!({"path":"old.py","body":"原回答","status":"completed"}),
            )?;
        }
        drop(db);
        let db = Sessions::open(dir.path())?;
        let c = db.open_conversation("p", "old.py", false)?;
        assert_eq!(c["turnCount"], 25);
        assert!(c["turns"][0].get("studentAnswer").is_none());
        assert_eq!(c["turns"][0]["legacy"], true);
        Ok(())
    }

    #[test]
    fn an_unlinked_turn_recovers_to_its_original_archived_conversation() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let db = Sessions::open(dir.path())?;
        let original = db.open_conversation("p", "source.py", true)?;
        let original_id = original["id"].as_str().unwrap();
        let next = db.new_conversation("p", "source.py")?;
        db.rename_conversation_file("p", "source.py", "renamed.py")?;
        let turn = json!({
            "conversationId":original_id,"path":"source.py","created":"2026-01-01T00:00:00Z",
            "status":"completed","body":"解释","historyContext":"原选区",
            "quiz":{"question":"问题","answer":"隐藏","rubric":["隐藏"]}
        });
        db.0.execute(
            "INSERT INTO sessions VALUES (?1,?2,?3,?4)",
            params!["turn", "p", turn.to_string(), "2026-02-02T00:00:00Z"],
        )?;
        drop(db);

        let db = Sessions::open(dir.path())?;
        let current = db.open_conversation("p", "renamed.py", false)?;
        assert_eq!(current["id"], next["id"]);
        assert_eq!(current["turnCount"], 0);
        let public = db.conversation(original_id, 0, 30, false)?;
        assert_eq!(public["archived"], true);
        let recovered = &public["turns"][0];
        assert_eq!(recovered["conversationId"], original_id);
        assert_eq!(recovered["path"], "source.py");
        assert_eq!(recovered["currentPath"], "renamed.py");
        assert!(recovered.get("legacy").is_none());
        assert!(recovered.get("historyContext").is_none());
        assert!(recovered["quiz"].get("answer").is_none());
        let raw = db.conversation(original_id, 0, 30, true)?;
        assert_eq!(raw["turns"][0]["historyContext"], "原选区");
        assert!(raw["turns"][0]["quiz"].get("answer").is_none());
        Ok(())
    }

    #[test]
    fn excludes_empty_explanations_and_rejects_invalid_teaching_options() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let db = Sessions::open(dir.path())?;
        let conversation = db.open_conversation("p", "source.py", true)?;
        let id = conversation["id"].as_str().unwrap();
        db.save(
            "turn",
            "p",
            &json!({"conversationId":id,"path":"source.py","status":"completed","body":" \n"}),
        )?;
        assert!(db.conversation_messages(id, 1000)?.0.is_empty());
        assert!(db
            .set_conversation_options(id, &json!({"syntax":"unknown"}))
            .is_err());
        assert_eq!(db.conversation(id, 0, 30, false)?["teaching"], json!({}));
        Ok(())
    }

    #[test]
    fn teaching_question_types_survive_database_reopen() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let db = Sessions::open(dir.path())?;
        let conversation = db.open_conversation("p", "source.py", true)?;
        let id = conversation["id"].as_str().unwrap().to_owned();
        db.set_conversation_options(&id, &json!({"syntax":"off","quiz":true,"syntaxQuiz":true,"logicQuiz":false,"language":"zh","task":"logic"}))?;
        drop(db);
        let db = Sessions::open(dir.path())?;
        let restored = db.conversation(&id, 0, 30, false)?;
        assert_eq!(restored["teaching"]["syntaxQuiz"], true);
        assert_eq!(restored["teaching"]["logicQuiz"], false);
        assert_eq!(restored["teaching"]["syntax"], "off");
        Ok(())
    }
}
