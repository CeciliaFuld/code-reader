use anyhow::{Context, Result};
use code_reader_backend::{
    index,
    protocol::{ContextPackage, SourceRef},
};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

pub fn summary_context(data: &Path, root: &str) -> Result<ContextPackage> {
    let id = index::project_id(Path::new(root))?;
    let dir = data.join(&id);
    let map =
        std::fs::read_to_string(dir.join("project-map.md")).context("先建立项目索引以生成地图")?;
    let mut prompt = String::from(
        "以下是本地静态地图与有限的代表性文件片段，不能据此声称读完全部源码或运行过测试。\n\n",
    );
    prompt.extend(map.chars().take(6_000));
    let db = rusqlite::Connection::open_with_flags(
        dir.join("index.sqlite3"),
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    )?;
    let mut sources = Vec::new();
    let file_count: usize = db.query_row("SELECT COUNT(*) FROM files", [], |r| r.get(0))?;
    let symbol_count: usize = db.query_row("SELECT COUNT(*) FROM symbols", [], |r| r.get(0))?;
    let files: Vec<String> = db
        .prepare("SELECT path FROM files ORDER BY is_test,path LIMIT 120")?
        .query_map([], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    let mut blocks = String::from("\n\n## 文件与代码区块索引\n以下只有路径、符号名和定义范围，是职责分析的静态线索，不等于已读完整实现。\n");
    let mut covered_files = 0;
    let mut symbols = db.prepare(
        "SELECT name,start_line,end_line FROM symbols WHERE path=?1 ORDER BY start_line LIMIT 4",
    )?;
    for path in files {
        let entries: Vec<(String, usize, usize)> = symbols
            .query_map([&path], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
            .collect::<rusqlite::Result<_>>()?;
        let names = entries
            .iter()
            .map(|(name, start, end)| format!("{name}({start}-{end})"))
            .collect::<Vec<_>>()
            .join("、");
        let line = format!(
            "- `{path}`：{}\n",
            if names.is_empty() {
                "无已提取符号，文件用途待核对"
            } else {
                &names
            }
        );
        if blocks.chars().count() + line.chars().count() > 6_000 {
            break;
        }
        blocks.push_str(&line);
        covered_files += 1;
        for (_, start_line, end_line) in entries {
            sources.push(SourceRef {
                path: path.clone(),
                start_line,
                end_line,
                role: "静态区块索引；未包含完整实现".into(),
            });
        }
    }
    prompt.push_str(&format!("\n索引统计：{file_count}个文件、{symbol_count}个符号；下列区块索引覆盖{covered_files}个文件，每文件最多4个符号。\n"));
    prompt.push_str(&blocks);
    let mut stmt=db.prepare("SELECT c.path,c.start_line,c.end_line,c.body FROM chunks c JOIN files f ON f.path=c.path
        WHERE c.start_line=1 ORDER BY f.is_test,CASE WHEN c.path LIKE '%main.%' OR c.path LIKE '%app.%' OR c.path LIKE '%index.%' THEN 0 ELSE 1 END,c.path LIMIT 8")?;
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, usize>(1)?,
            r.get::<_, usize>(2)?,
            r.get::<_, String>(3)?,
        ))
    })?;
    for row in rows {
        let (path, start, end, text) = row?;
        prompt.push_str(&format!("\n\n### 代表文件 {path}:{start}-{end}\n"));
        let mut included_end = None;
        for (line, text) in text.lines().enumerate() {
            let value = format!("{}:{} {text}\n", path, start + line);
            if prompt.chars().count() + value.chars().count() > 21_000 {
                break;
            }
            prompt.push_str(&value);
            included_end = Some(start + line);
        }
        if let Some(end_line) = included_end {
            sources.push(SourceRef {
                path,
                start_line: start,
                end_line,
                role: "项目总述代表片段".into(),
            });
        }
        if prompt.chars().count() > 20_000 {
            break;
        }
    }
    let prompt = index::redact_secrets(&prompt);
    Ok(ContextPackage {
        project_id: id,
        digest: format!("{:x}", Sha256::digest(prompt.as_bytes())),
        prompt,
        scope: Some("项目用途、模块/区块索引与知识框架".into()),
        sources,
        warnings: vec![format!("已索引{file_count}个文件、{symbol_count}个符号；提供{covered_files}个文件的有界区块索引及最多8个代表文件首段，未阅读的实现须标待核对。")],
    })
}

pub fn write_framework(data: &Path, session: &serde_json::Value) -> Result<PathBuf> {
    let root = session["root"]
        .as_str()
        .context("项目知识框架缺少项目路径")?;
    let directory = data.join(index::project_id(Path::new(root))?);
    let target = directory.join("项目知识框架.md");
    let temporary = directory.join("项目知识框架.next.md");
    let body = session["body"].as_str().context("项目知识框架缺少正文")?;
    let document = format!("# 项目知识框架\n\n这是 Code Reader 自动生成的知识视图，以当前源码和来源版本为准。更新规划会重建本文件；人工修订请在知识与记忆中保存。\n\n来源版本：{}\n\n{}\n", session["fileHash"].as_str().unwrap_or("未提供"), index::redact_secrets(body));
    std::fs::write(&temporary, document)?;
    std::fs::rename(temporary, &target)?;
    Ok(target)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn framework_has_block_evidence_and_is_written_outside_the_read_project() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().join("project");
        let data = temp.path().join("data");
        std::fs::create_dir(&root)?;
        std::fs::create_dir(&data)?;
        std::fs::write(root.join("main.py"), "def entry():\n    return 1\n")?;
        index::index_project(&root, &data, &index::IndexLimits::default())?;
        let context = summary_context(&data, root.to_str().unwrap())?;
        assert!(context.prompt.contains("entry(1-2)"));
        assert!(context.prompt.contains("不等于已读完整实现"));
        // 文件以换行结尾时，代表片段的标题与来源行号不超过实际逻辑行数。
        let line_count = std::fs::read_to_string(root.join("main.py"))?.lines().count();
        assert!(context.prompt.contains("### 代表文件 main.py:1-2"));
        let representative: Vec<_> = context
            .sources
            .iter()
            .filter(|source| source.role == "项目总述代表片段")
            .collect();
        assert_eq!(representative.len(), 1);
        assert_eq!(
            (representative[0].start_line, representative[0].end_line),
            (1, line_count)
        );
        assert_eq!(line_count, 2);
        let file = write_framework(
            &data,
            &serde_json::json!({"root":root,"body":"项目用途与阅读顺序","fileHash":"version-one"}),
        )?;
        assert!(file.starts_with(&data));
        assert!(!root.join("项目知识框架.md").exists());
        assert!(std::fs::read_to_string(file)?.contains("version-one"));
        Ok(())
    }
}
