use anyhow::{bail, Result};
use chrono::Utc;
use rusqlite::{params, Connection};
use serde_json::{json, Value};
use std::path::Path;

pub struct Sessions(pub(crate) Connection);

impl Sessions {
    pub fn open(dir: &Path) -> Result<Self> {
        std::fs::create_dir_all(dir)?;
        let db = Connection::open(dir.join("sessions.sqlite"))?;
        db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000;
            CREATE TABLE IF NOT EXISTS sessions (
                id TEXT PRIMARY KEY, root TEXT NOT NULL, data TEXT NOT NULL, updated TEXT NOT NULL);
            CREATE INDEX IF NOT EXISTS sessions_root ON sessions(root,updated);
            CREATE TABLE IF NOT EXISTS ledger (
                id TEXT PRIMARY KEY, day TEXT NOT NULL, month TEXT NOT NULL, unit TEXT NOT NULL,
                provider TEXT NOT NULL, route TEXT NOT NULL, amount REAL, estimate REAL, status TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS ledger_models (id TEXT PRIMARY KEY, model TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS attempts (
                id TEXT PRIMARY KEY, root TEXT NOT NULL, session_id TEXT NOT NULL,
                concepts TEXT NOT NULL, correct INTEGER, created TEXT NOT NULL);")?;
        // 进程中断后的请求不自动重放；未结算的预占仍计入预算，直到人工核对。
        db.execute(
            "UPDATE ledger SET status='unknown' WHERE status='running'",
            [],
        )?;
        let sessions = Self(db);
        sessions.recover_interrupted_sessions()?;
        sessions.init_conversations()?;
        sessions.init_memory()?;
        Ok(sessions)
    }

    /// 进程中断后恢复会话终态：运行中的请求不会自动重放，统一收敛为 failed；
    /// 启动时不可能存在等待确认的请求，遗留的 awaitingApproval 收敛为 cancelled。
    /// 只改状态字段，保留已落盘的正文、用量等；仅在有变化时写回，避免每次启动都改库。
    pub(crate) fn recover_interrupted_sessions(&self) -> Result<()> {
        let mut stmt = self.0.prepare("SELECT id,data FROM sessions")?;
        let rows = stmt.query_map([], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })?;
        let records = rows.collect::<std::result::Result<Vec<_>, _>>()?;
        drop(stmt);
        for (id, data) in records {
            let Ok(mut session) = serde_json::from_str::<Value>(&data) else {
                continue;
            };
            let Some(object) = session.as_object_mut() else {
                continue;
            };
            let mut changed = false;
            match object.get("status").and_then(Value::as_str) {
                Some("running" | "streaming") => {
                    object.insert("status".into(), json!("failed"));
                    changed = true;
                }
                Some("awaitingApproval") => {
                    object.insert("status".into(), json!("cancelled"));
                    changed = true;
                }
                _ => {}
            }
            if object.get("gradeStatus").and_then(Value::as_str) == Some("running") {
                object.insert("gradeStatus".into(), json!("failed"));
                changed = true;
            }
            if changed {
                self.0.execute(
                    "UPDATE sessions SET data=?2 WHERE id=?1",
                    params![id, session.to_string()],
                )?;
            }
        }
        Ok(())
    }

    pub fn save(&self, id: &str, root: &str, data: &Value) -> Result<()> {
        let transaction = self.0.unchecked_transaction()?;
        self.0.execute(
            "INSERT INTO sessions VALUES (?1,?2,?3,?4)
            ON CONFLICT(id) DO UPDATE SET data=excluded.data,updated=excluded.updated",
            params![id, root, data.to_string(), Utc::now().to_rfc3339()],
        )?;
        self.link_turn(id, data)?;
        transaction.commit()?;
        Ok(())
    }

    pub fn get(&self, id: &str) -> Result<Value> {
        let data: String =
            self.0
                .query_row("SELECT data FROM sessions WHERE id=?1", [id], |r| r.get(0))?;
        Ok(serde_json::from_str(&data)?)
    }

    pub fn history(&self, root: &str) -> Result<Vec<Value>> {
        let mut stmt = self
            .0
            .prepare("SELECT data FROM sessions WHERE root=?1 ORDER BY updated DESC LIMIT 20")?;
        let rows = stmt.query_map([root], |r| r.get::<_, String>(0))?;
        let mut result = Vec::new();
        for row in rows {
            let mut item: Value = serde_json::from_str(&row?)?;
            item.as_object_mut().map(|v| {
                v.remove("context");
                v.remove("gradePrompt");
                // 选区历史上下文只供模型续聊使用，不作为历史列表的公开数据返回。
                v.remove("historyContext");
            });
            if let Some(quiz) = item.get_mut("quiz").and_then(Value::as_object_mut) {
                quiz.remove("answer");
                quiz.remove("rubric");
            }
            result.push(item);
        }
        Ok(result)
    }

    pub fn reserve(
        &self,
        id: &str,
        provider: &str,
        route: &str,
        unit: &str,
        estimate: Option<f64>,
        daily: Option<f64>,
        monthly: Option<f64>,
    ) -> Result<()> {
        let now = Utc::now();
        let day = now.format("%Y-%m-%d").to_string();
        let month = now.format("%Y-%m").to_string();
        let used = |column: &str, value: &str| -> Result<f64> {
            let sql = format!("SELECT COALESCE(SUM(COALESCE(amount,estimate,0)),0) FROM ledger WHERE unit=?1 AND {column}=?2");
            Ok(self.0.query_row(&sql, params![unit, value], |r| r.get(0))?)
        };
        for (limit, sum) in [
            (daily, used("day", &day)?),
            (monthly, used("month", &month)?),
        ] {
            if let Some(cap) = limit {
                let Some(cost) = estimate else {
                    bail!("费用未知，无法在已设置的预算内预占；请先配置价格或核对额度");
                };
                if sum + cost > cap {
                    bail!("本应用的 {unit} 预算不足（包含未结算请求）");
                }
            }
        }
        self.0.execute(
            "INSERT INTO ledger VALUES (?1,?2,?3,?4,?5,?6,NULL,?7,'running')",
            params![id, day, month, unit, provider, route, estimate],
        )?;
        Ok(())
    }

    pub fn settle(&self, id: &str, amount: Option<f64>, status: &str) -> Result<()> {
        self.0.execute(
            "UPDATE ledger SET amount=?2,status=?3 WHERE id=?1",
            params![id, amount, status],
        )?;
        Ok(())
    }

    pub fn record_model(&self, id: &str, model: &str) -> Result<()> {
        self.0.execute(
            "INSERT INTO ledger_models(id,model) VALUES (?1,?2)",
            params![id, model],
        )?;
        Ok(())
    }

    pub fn finish_request(
        &self,
        id: &str,
        amount: Option<f64>,
        ledger_status: &str,
        session_id: &str,
        root: &str,
        session: &Value,
        attempt: Option<(&Value, Option<bool>)>,
    ) -> Result<()> {
        let transaction = self.0.unchecked_transaction()?;
        transaction.execute(
            "UPDATE ledger SET amount=?2,status=?3 WHERE id=?1",
            params![id, amount, ledger_status],
        )?;
        transaction.execute(
            "INSERT INTO sessions VALUES (?1,?2,?3,?4)
            ON CONFLICT(id) DO UPDATE SET data=excluded.data,updated=excluded.updated",
            params![
                session_id,
                root,
                session.to_string(),
                Utc::now().to_rfc3339()
            ],
        )?;
        if let Some((concepts, correct)) = attempt {
            transaction.execute(
                "INSERT INTO attempts VALUES (?1,?2,?3,?4,?5,?6)",
                params![
                    id,
                    root,
                    session_id,
                    concepts.to_string(),
                    correct,
                    Utc::now().to_rfc3339()
                ],
            )?;
        }
        self.link_turn(session_id, session)?;
        transaction.commit()?;
        Ok(())
    }

    pub fn usage(&self) -> Result<Value> {
        let month = Utc::now().format("%Y-%m").to_string();
        let mut stmt = self.0.prepare("SELECT provider,route,unit,COALESCE(SUM(amount),0),
            SUM(CASE WHEN amount IS NULL THEN 1 ELSE 0 END),COALESCE(SUM(CASE WHEN amount IS NULL THEN estimate ELSE 0 END),0)
            FROM ledger WHERE month=?1 GROUP BY provider,route,unit")?;
        let rows = stmt.query_map([&month], |r| Ok(json!({"provider":r.get::<_,String>(0)?,"route":r.get::<_,String>(1)?,
            "unit":r.get::<_,String>(2)?,"spent":r.get::<_,f64>(3)?,"unknownRequests":r.get::<_,u64>(4)?,
            "reserved":r.get::<_,f64>(5)?})))?;
        let entries = rows.collect::<std::result::Result<Vec<_>, _>>()?;
        let mut by_model = self.0.prepare("SELECT l.provider,l.route,l.unit,COALESCE(m.model,'历史记录未标注模型'),COALESCE(SUM(l.amount),0),SUM(CASE WHEN l.amount IS NULL THEN 1 ELSE 0 END)
            FROM ledger l LEFT JOIN ledger_models m ON m.id=l.id WHERE l.month=?1 GROUP BY l.provider,l.route,l.unit,m.model")?;
        let model_rows = by_model.query_map([&month], |row| Ok(json!({"provider":row.get::<_,String>(0)?,"route":row.get::<_,String>(1)?,"unit":row.get::<_,String>(2)?,"model":row.get::<_,String>(3)?,"spent":row.get::<_,f64>(4)?,"unknownRequests":row.get::<_,u64>(5)?})))?.collect::<std::result::Result<Vec<_>,_>>()?;
        Ok(json!({"month":month,"timezone":"UTC","entries":entries,
            "byModel":model_rows,
            "scope":"仅本应用账本；未知消耗保留预占，非账号总账单"}))
    }

    pub fn progress(&self, root: &str) -> Result<Value> {
        let (total, judged, correct): (u64, u64, u64) = self.0.query_row(
            "SELECT COUNT(*),COUNT(correct),COALESCE(SUM(correct),0) FROM attempts WHERE root=?1",
            [root],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        Ok(
            json!({"attempts":total,"judged":judged,"correct":correct,"accuracy":if judged>0{Some(correct as f64/judged as f64)}else{None},"basis":"模型判定，未判定不计入正确率"}),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn model_ledger_separates_settled_and_unknown_without_relabelling_old_rows() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let db = Sessions::open(temp.path())?;
        db.reserve("first", "qoder", "official", "credits", None, None, None)?;
        db.record_model("first", "Kimi-K3.1-Pro")?;
        db.settle("first", Some(0.37), "settled")?;
        db.reserve("second", "qoder", "official", "credits", None, None, None)?;
        db.record_model("second", "Qwen4-Max")?;
        db.settle("second", None, "unknown")?;
        db.reserve("legacy", "qoder", "official", "credits", None, None, None)?;
        db.settle("legacy", Some(0.12), "settled")?;
        let usage = db.usage()?;
        let rows = usage["byModel"].as_array().unwrap();
        assert_eq!(rows.len(), 3);
        assert!(rows
            .iter()
            .any(|row| row["model"] == "Kimi-K3.1-Pro" && row["spent"] == 0.37));
        assert!(rows
            .iter()
            .any(|row| row["model"] == "Qwen4-Max" && row["unknownRequests"] == 1));
        assert!(rows.iter().any(|row| row["model"] == "历史记录未标注模型"));
        Ok(())
    }
    #[test]
    fn restart_preserves_unknown_cost_and_hides_quiz_answers() -> Result<()> {
        let dir = tempfile::tempdir()?;
        {
            let db = Sessions::open(dir.path())?;
            db.save(
                "s",
                "project",
                &json!({
                    "context":"private snippet",
                    "historyContext":"private selection",
                    "quiz":{"question":"why?","answer":"secret","rubric":["a"]}
                }),
            )?;
            db.reserve("r", "deepseek", "relay", "USD", Some(0.2), Some(0.5), None)?;
        }
        let db = Sessions::open(dir.path())?;
        let history = db.history("project")?;
        assert!(history[0].get("context").is_none());
        assert!(history[0].get("historyContext").is_none());
        assert!(history[0]["quiz"].get("answer").is_none());
        assert!(history[0]["quiz"].get("rubric").is_none());
        assert!(db
            .reserve("r2", "deepseek", "relay", "USD", Some(0.4), Some(0.5), None)
            .is_err());
        assert!(db
            .reserve("r", "deepseek", "relay", "USD", Some(0.2), None, None)
            .is_err());
        assert!(db
            .reserve(
                "r3",
                "deepseek",
                "official",
                "CNY",
                Some(0.01),
                Some(0.0),
                None
            )
            .is_err());
        Ok(())
    }

    #[test]
    fn restart_recovers_interrupted_session_terminal_states() -> Result<()> {
        let dir = tempfile::tempdir()?;
        {
            let db = Sessions::open(dir.path())?;
            db.save(
                "running",
                "p",
                &json!({"path":"a.py","body":"半截正文","status":"running","gradeStatus":"running"}),
            )?;
            db.save(
                "streaming",
                "p",
                &json!({"path":"b.py","body":"半截正文2","status":"streaming"}),
            )?;
            db.save(
                "awaiting",
                "p",
                &json!({"path":"c.py","status":"awaitingApproval"}),
            )?;
            db.save(
                "grading",
                "p",
                &json!({"path":"d.py","body":"完成正文","status":"completed","gradeStatus":"running"}),
            )?;
            db.save(
                "finished",
                "p",
                &json!({"path":"e.py","body":"完成正文","status":"completed","gradeStatus":"completed"}),
            )?;
        }
        let db = Sessions::open(dir.path())?;
        let running = db.get("running")?;
        assert_eq!(running["status"], "failed");
        assert_eq!(running["gradeStatus"], "failed");
        assert_eq!(running["body"], "半截正文");
        let streaming = db.get("streaming")?;
        assert_eq!(streaming["status"], "failed");
        assert_eq!(streaming["body"], "半截正文2");
        assert_eq!(db.get("awaiting")?["status"], "cancelled");
        let grading = db.get("grading")?;
        assert_eq!(grading["status"], "completed");
        assert_eq!(grading["gradeStatus"], "failed");
        assert_eq!(grading["body"], "完成正文");
        let finished = db.get("finished")?;
        assert_eq!(finished["status"], "completed");
        assert_eq!(finished["gradeStatus"], "completed");
        Ok(())
    }
}
