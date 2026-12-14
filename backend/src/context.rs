use crate::{
    index::{self, Location, Symbol, Syntax, DEFAULT_FILE_BYTES},
    protocol::{ContextPackage, Selection, SourceRef},
};
use anyhow::{ensure, Context, Result};
use rusqlite::{params, Connection};
use std::{
    collections::{BTreeSet, HashMap},
    path::{Path, PathBuf},
};

const MAX_CONTEXT_CHARS: usize = 24_000;

struct VerifiedSelection {
    root: PathBuf,
    path: String,
    syntax: Syntax,
}

impl VerifiedSelection {
    fn new(selection: &Selection) -> Result<Self> {
        let root = index::canonical_root(Path::new(&selection.root))?;
        let path = index::normalize_relative(&selection.path)?;
        let file = index::project_file(&root, &path)?;
        ensure!(!file.is_dir(), "选区路径须指向文件");
        ensure!(
            selection.snapshot.len() <= DEFAULT_FILE_BYTES,
            "编辑器快照超过 512 KiB 上限"
        );
        ensure!(
            !selection.snapshot.contains('\0'),
            "编辑器快照包含二进制数据"
        );
        let hash = index::sha256(selection.snapshot.as_bytes());
        ensure!(
            hash.eq_ignore_ascii_case(&selection.file_hash),
            "编辑器快照的 SHA-256 校验失败"
        );
        ensure!(
            selection.start_line > 0
                && selection.end_line >= selection.start_line
                // 与 VS Code 的快照行号一致：末尾换行后的空行仍是可定位的一行；
                // 索引分块使用 logical_lines() 去掉该空行，二者用途不同。
                && selection.end_line <= selection.snapshot.split('\n').count(),
            "选区行号超出快照范围"
        );
        let syntax = index::parse_syntax(&path, &selection.snapshot)?;
        Ok(Self { root, path, syntax })
    }

    fn enclosing_function(&self, selection: &Selection) -> Option<&Symbol> {
        self.syntax
            .symbols
            .iter()
            .filter(|symbol| {
                symbol.function
                    && symbol.location.start <= selection.start_line
                    && symbol.location.end >= selection.end_line
            })
            // 同行定义里的内层函数也可能有相同的行区间，遍历中较晚出现的是内层节点。
            .rev()
            .min_by_key(|symbol| symbol.location.end - symbol.location.start)
    }
}

pub fn current_function(selection: &Selection) -> Result<(usize, usize)> {
    let verified = VerifiedSelection::new(selection)?;
    let scope = verified
        .enclosing_function(selection)
        .context("选区不在可识别的函数范围内")?;
    Ok((scope.location.start, scope.location.end))
}

struct Prompt {
    text: String,
    remaining: usize,
    truncated: bool,
    sources: Vec<SourceRef>,
    used_lines: HashMap<String, BTreeSet<usize>>,
}

impl Prompt {
    fn new(max_chars: usize) -> Self {
        Self {
            text: String::new(),
            remaining: max_chars.min(MAX_CONTEXT_CHARS),
            truncated: false,
            sources: Vec::new(),
            used_lines: HashMap::new(),
        }
    }

    fn push(&mut self, text: &str) {
        let mut chars = text.chars();
        for ch in chars.by_ref().take(self.remaining) {
            self.text.push(ch);
            self.remaining -= 1;
        }
        self.truncated |= chars.next().is_some();
    }

    fn snippet(
        &mut self,
        path: &str,
        role: &str,
        title: &str,
        start_line: usize,
        lines: &[&str],
        line_limit: usize,
    ) {
        let safe_path = index::redact_secrets(path);
        let heading = format!("\n{title} · {safe_path}\n");
        let mut source = None::<SourceRef>;
        for (offset, line) in lines.iter().enumerate() {
            let number = start_line + offset;
            if self
                .used_lines
                .get(path)
                .is_some_and(|set| set.contains(&number))
            {
                continue;
            }
            let label = format!("{number} | ");
            let heading_size = if source.is_none() {
                heading.chars().count()
            } else {
                0
            };
            if self.remaining <= heading_size + label.chars().count() {
                self.truncated = true;
                break;
            }
            if let Some(last) = source.as_mut() {
                if last.end_line + 1 == number {
                    last.end_line = number;
                } else {
                    self.sources.push(source.take().expect("已有来源区间"));
                }
            } else {
                self.push(&heading);
            }
            source.get_or_insert_with(|| SourceRef {
                path: path.to_owned(),
                start_line: number,
                end_line: number,
                role: role.to_owned(),
            });
            self.used_lines
                .entry(path.to_owned())
                .or_default()
                .insert(number);
            self.push(&label);
            let mut chars = line.chars();
            let excerpt: String = chars
                .by_ref()
                .take(line_limit.min(self.remaining))
                .collect();
            self.push(&excerpt);
            if chars.next().is_some() {
                self.truncated = true;
                self.push("…");
            }
            self.push("\n");
        }
        if let Some(source) = source {
            self.sources.push(source);
        }
    }
}

pub fn build_context(
    data_dir: &Path,
    selection: &Selection,
    max_chars: usize,
) -> Result<ContextPackage> {
    let verified = VerifiedSelection::new(selection)?;
    let scope = verified.enclosing_function(selection);
    let scope_name = scope.map(|symbol| index::redact_secrets(&symbol.name));
    let mut prompt = Prompt::new(max_chars);
    let snapshot = index::redact_secrets(&selection.snapshot);
    // 选区与「选区附近」按编辑器行号展示，末尾空行要保留，否则光标在文件末尾空行时会被判为越界。
    let lines: Vec<_> = snapshot
        .split('\n')
        .map(|line| line.trim_end_matches('\r'))
        .collect();
    let mut warnings = Vec::new();
    if selection.dirty {
        warnings.push("当前文件使用编辑器中的未保存快照。".to_owned());
    }
    if matches!(
        Path::new(&selection.path)
            .extension()
            .and_then(|s| s.to_str()),
        Some("c" | "h" | "cc" | "cpp" | "cxx" | "hh" | "hpp" | "hxx")
    ) {
        warnings
            .push("C/C++ 关联来自静态语法；宏展开、条件编译与重载决议未执行编译验证。".to_owned());
    }

    if !selection.question.trim().is_empty() {
        if prompt.remaining >= 64 {
            let question = index::redact_secrets(selection.question.trim());
            let mut chars = question.chars();
            let excerpt: String = chars
                .by_ref()
                .take(1200.min(prompt.remaining / 4))
                .collect();
            prompt.push(&format!("学生问题\n{excerpt}\n"));
            prompt.truncated |= chars.next().is_some();
        } else {
            prompt.truncated = true;
        }
    }
    let selection_lines = Location {
        start: selection.start_line,
        end: selection.end_line,
    };
    snapshot_snippet(
        &mut prompt,
        &verified.path,
        &lines,
        &selection_lines,
        "selection",
        "编辑器选区",
        usize::MAX,
    );
    let nearby = Location {
        start: selection_lines.start.saturating_sub(6).max(1),
        end: selection_lines.end.saturating_add(6).min(lines.len()),
    };
    snapshot_snippet(
        &mut prompt,
        &verified.path,
        &lines,
        &nearby,
        "nearby",
        "选区附近",
        300,
    );
    if let (Some(symbol), Some(name)) = (scope, scope_name.as_deref()) {
        let head = Location {
            start: symbol.location.start,
            end: symbol.location.end.min(symbol.location.start + 27),
        };
        snapshot_snippet(
            &mut prompt,
            &verified.path,
            &lines,
            &head,
            "scope",
            &format!("所在函数 {name}"),
            260,
        );
        if symbol.location.end > head.end {
            let tail = Location {
                start: (head.end + 1).max(symbol.location.end.saturating_sub(3)),
                end: symbol.location.end,
            };
            snapshot_snippet(
                &mut prompt,
                &verified.path,
                &lines,
                &tail,
                "scope",
                &format!("所在函数 {name} 末尾"),
                260,
            );
        }
    }
    for import in verified.syntax.imports.iter().take(8) {
        let range = Location {
            start: import.start,
            end: import.end.min(import.start + 5),
        };
        snapshot_snippet(
            &mut prompt,
            &verified.path,
            &lines,
            &range,
            "import",
            "当前文件的导入",
            300,
        );
    }

    let containing_range = scope
        .map(|symbol| &symbol.location)
        .unwrap_or(&selection_lines);
    let names = referenced_names(&verified.syntax, containing_range, scope_name.as_deref());
    let mut caller_names: Vec<_> = scope_name
        .iter()
        .filter(|name| name.as_str() != "匿名函数")
        .cloned()
        .collect();
    if caller_names.is_empty() {
        caller_names.extend(names.iter().take(2).cloned());
    }
    for call in verified
        .syntax
        .calls
        .iter()
        .filter(|call| {
            caller_names.contains(&call.name)
                && (call.location.end < containing_range.start
                    || call.location.start > containing_range.end)
        })
        .take(3)
    {
        let range = Location {
            start: call.location.start,
            end: call.location.end.min(call.location.start + 3),
        };
        snapshot_snippet(
            &mut prompt,
            &verified.path,
            &lines,
            &range,
            "callCandidate",
            "同文件调用候选（静态推断）",
            300,
        );
    }

    if prompt.remaining >= 80 {
        match index::read_db(&verified.root, data_dir)? {
            Some(db) => {
                append_indexed_context(&db, &mut prompt, &verified.path, &names, &caller_names)?
            }
            None => warnings.push("当前项目尚无本地索引，现有上下文来自编辑器快照。".to_owned()),
        }
    }
    if prompt.truncated {
        warnings.push("部分上下文达到字符或片段长度上限，已截短。".to_owned());
    }
    let digest = index::sha256(prompt.text.as_bytes());
    Ok(ContextPackage {
        project_id: index::project_id(&verified.root)?,
        prompt: prompt.text,
        digest,
        scope: scope_name,
        sources: prompt.sources,
        warnings,
    })
}

fn snapshot_snippet(
    prompt: &mut Prompt,
    path: &str,
    lines: &[&str],
    range: &Location,
    role: &str,
    title: &str,
    line_limit: usize,
) {
    prompt.snippet(
        path,
        role,
        title,
        range.start,
        &lines[range.start - 1..range.end],
        line_limit,
    );
}

fn referenced_names(
    syntax: &Syntax,
    containing: &Location,
    scope_name: Option<&str>,
) -> Vec<String> {
    let mut names = Vec::new();
    for call in syntax.calls.iter().filter(|call| {
        call.location.start >= containing.start && call.location.end <= containing.end
    }) {
        if Some(call.name.as_str()) != scope_name
            && !matches!(call.name.as_str(), "import" | "require" | "print" | "log")
            && !names.contains(&call.name)
        {
            names.push(index::redact_secrets(&call.name));
            if names.len() == 6 {
                break;
            }
        }
    }
    names
}

fn append_indexed_context(
    db: &Connection,
    prompt: &mut Prompt,
    path: &str,
    names: &[String],
    caller_names: &[String],
) -> Result<()> {
    let mut definitions = db.prepare(
        "SELECT s.path, s.start_line, s.end_line FROM symbols s
        JOIN files f ON f.path = s.path WHERE s.name = ?1 AND s.path <> ?2 AND NOT f.is_test
        ORDER BY s.path, s.start_line LIMIT 1",
    )?;
    for name in names.iter().take(4) {
        if prompt.remaining < 80 {
            return Ok(());
        }
        let mut rows = definitions.query(params![name, path])?;
        if let Some(row) = rows.next()? {
            let source_path: String = row.get(0)?;
            let start: usize = row.get(1)?;
            let end: usize = row.get(2)?;
            indexed_snippet(
                db,
                prompt,
                &source_path,
                start,
                end.min(start + 7),
                "definitionCandidate",
                "同名定义候选（静态推断）",
            )?;
        }
    }

    let mut callers = db.prepare(
        "SELECT c.path, c.start_line, c.end_line FROM calls c
        JOIN files f ON f.path = c.path WHERE c.name = ?1 AND c.path <> ?2 AND NOT f.is_test
        ORDER BY c.path, c.start_line LIMIT 3",
    )?;
    for name in caller_names {
        let mut rows = callers.query(params![name, path])?;
        while let Some(row) = rows.next()? {
            if prompt.remaining < 80 {
                return Ok(());
            }
            let source_path: String = row.get(0)?;
            let start: usize = row.get(1)?;
            let end: usize = row.get(2)?;
            indexed_snippet(
                db,
                prompt,
                &source_path,
                start.saturating_sub(1).max(1),
                end.min(start + 4),
                "callCandidate",
                "跨文件调用候选（静态推断）",
            )?;
        }
    }

    let stem = Path::new(path)
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or_default();
    let terms: BTreeSet<_> = caller_names
        .iter()
        .chain(names)
        .map(String::as_str)
        .chain([stem])
        .filter(|term| term.chars().count() > 1 && term.chars().any(char::is_alphanumeric))
        .collect();
    if !terms.is_empty() && prompt.remaining >= 80 {
        append_tests(db, prompt, path, &terms)?;
    }
    if prompt.remaining >= 80 {
        let directories = index::project_directories(db, 6)?;
        if !directories.is_empty() {
            let paths = directories
                .iter()
                .map(|(path, count)| format!("{}（{count}）", index::redact_secrets(path)))
                .collect::<Vec<_>>()
                .join("、");
            prompt.push(&format!("\n项目地图 · 目录及已索引文件数\n{paths}\n"));
        }
    }
    for (file, line, evidence) in index::map_evidence(db, 6)? {
        if prompt.remaining < 80 {
            break;
        }
        prompt.snippet(&file, "projectMap", "项目地图摘录", line, &[&evidence], 220);
    }
    Ok(())
}

fn indexed_snippet(
    db: &Connection,
    prompt: &mut Prompt,
    path: &str,
    start: usize,
    end: usize,
    role: &str,
    title: &str,
) -> Result<()> {
    let mut statement = db.prepare_cached(
        "SELECT start_line, end_line, body FROM chunks
        WHERE path = ?1 AND start_line <= ?3 AND end_line >= ?2 ORDER BY start_line",
    )?;
    let mut rows = statement.query(params![path, start, end])?;
    while let Some(row) = rows.next()? {
        let chunk_start: usize = row.get(0)?;
        let chunk_end: usize = row.get(1)?;
        let body: String = row.get(2)?;
        let from = start.max(chunk_start);
        let to = end.min(chunk_end);
        let lines: Vec<_> = index::logical_lines(&body)
            .into_iter()
            .skip(from - chunk_start)
            .take(to - from + 1)
            .collect();
        prompt.snippet(path, role, title, from, &lines, 300);
    }
    Ok(())
}

fn append_tests(
    db: &Connection,
    prompt: &mut Prompt,
    path: &str,
    terms: &BTreeSet<&str>,
) -> Result<()> {
    // MATCH 参数里的每个短语都加引号，选区内容不能变成 FTS 查询操作符。
    let fts = terms
        .iter()
        .map(|term| format!("\"{}\"", term.replace('"', "\"\"")))
        .collect::<Vec<_>>()
        .join(" OR ");
    let mut statement = db.prepare(
        "SELECT c.path, c.start_line, c.body FROM chunk_search
        JOIN chunks c ON c.id = chunk_search.rowid JOIN files f ON f.path = c.path
        WHERE chunk_search MATCH ?1 AND f.is_test AND c.path <> ?2 ORDER BY rank LIMIT 4",
    )?;
    let mut rows = statement.query(params![fts, path])?;
    let needles: Vec<_> = terms.iter().map(|term| term.to_lowercase()).collect();
    while let Some(row) = rows.next()? {
        if prompt.remaining < 80 {
            break;
        }
        let test_path: String = row.get(0)?;
        let start: usize = row.get(1)?;
        let body: String = row.get(2)?;
        let lines = index::logical_lines(&body);
        let matched = lines
            .iter()
            .position(|line| {
                let line = line.to_lowercase();
                needles.iter().any(|term| line.contains(term))
            })
            .unwrap_or_default();
        let from = matched.saturating_sub(2);
        let to = (matched + 4).min(lines.len());
        prompt.snippet(
            &test_path,
            "testCandidate",
            "相关测试候选（文本匹配）",
            start + from,
            &lines[from..to],
            300,
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn selection(
        root: &Path,
        path: &str,
        snapshot: &str,
        start_line: usize,
        end_line: usize,
    ) -> Selection {
        Selection {
            root: root.to_string_lossy().into_owned(),
            path: path.into(),
            language: "python".into(),
            start_line,
            end_line,
            file_hash: index::sha256(snapshot.as_bytes()),
            git_head: None,
            dirty: true,
            snapshot: snapshot.into(),
            question: String::new(),
        }
    }

    #[test]
    fn dirty_snapshot_supplies_scope_imports_and_line_numbered_index_candidates() {
        let workspace = tempfile::tempdir().unwrap();
        let root = workspace.path().join("project");
        let data = workspace.path().join("storage");
        fs::create_dir_all(root.join("tests")).unwrap();
        fs::write(root.join("reader.py"), "def stored_disk_only(): pass\n").unwrap();
        fs::write(
            root.join("helper.py"),
            "def transform(value):\n    return value + 1\n",
        )
        .unwrap();
        fs::write(
            root.join("runner.py"),
            "from reader import run\n\ndef main():\n    return run(13)\n",
        )
        .unwrap();
        fs::write(
            root.join("tests/test_reader.py"),
            "from reader import run\n\ndef test_run():\n    assert run(3) == 4\n",
        )
        .unwrap();
        fs::write(root.join("README.md"), "# Indexed example\n\n$ pytest\n").unwrap();
        index::index_project(&root, &data, &index::IndexLimits::default()).unwrap();

        let snapshot = "from helper import transform\n\n# padding\n\n\n\n\n\n\ndef run(value):\n    edited_only = transform(value)\n    return edited_only\n";
        let mut selected = selection(&root, "reader.py", snapshot, 11, 11);
        selected.question = "这个值如何流动？示例 key 是 sk-1234567890123456789".into();
        assert_eq!(current_function(&selected).unwrap(), (10, 12));
        let context = build_context(&data, &selected, 24_000).unwrap();
        assert_eq!(context.scope.as_deref(), Some("run"));
        assert!(context
            .prompt
            .contains("11 |     edited_only = transform(value)"));
        assert!(context.prompt.contains("1 | from helper import transform"));
        assert!(context.prompt.contains("跨文件调用候选（静态推断）"));
        assert!(!context.prompt.contains("stored_disk_only"));
        assert!(!context.prompt.contains("sk-1234567890123456789"));
        for (role, path, line) in [
            ("selection", "reader.py", 11),
            ("import", "reader.py", 1),
            ("definitionCandidate", "helper.py", 1),
            ("callCandidate", "runner.py", 4),
            ("testCandidate", "tests/test_reader.py", 4),
            ("projectMap", "README.md", 3),
        ] {
            assert!(
                context.sources.iter().any(|source| source.role == role
                    && source.path == path
                    && source.start_line <= line
                    && source.end_line >= line),
                "{role}: {path}:{line}"
            );
        }
        assert_eq!(context.digest, index::sha256(context.prompt.as_bytes()));
    }

    #[test]
    fn character_limit_and_snapshot_validation() {
        let workspace = tempfile::tempdir().unwrap();
        let root = workspace.path().join("project");
        fs::create_dir(&root).unwrap();
        let data = workspace.path().join("storage");
        let snapshot = format!(
            "def outer():\n    def inner():\n        return '{}';\n    return inner()\n",
            "字符".repeat(20_000)
        );
        let mut selected = selection(&root, "new.py", &snapshot, 3, 3);
        assert_eq!(current_function(&selected).unwrap(), (2, 3));
        let context = build_context(&data, &selected, usize::MAX).unwrap();
        assert_eq!(context.prompt.chars().count(), 24_000);
        assert_eq!(context.sources.len(), 1);
        assert_eq!(
            (context.sources[0].start_line, context.sources[0].end_line),
            (3, 3)
        );
        assert!(context
            .warnings
            .iter()
            .any(|warning| warning.contains("已截短")));

        selected.path = "../outside.py".into();
        assert!(build_context(&data, &selected, 1000).is_err());
        selected.path = ".env.local".into();
        assert!(build_context(&data, &selected, 1000).is_err());
        selected.path = "C:\\outside.py".into();
        assert!(current_function(&selected).is_err());
        selected.path = "new.py".into();
        selected.file_hash = "bad hash".into();
        assert!(current_function(&selected)
            .unwrap_err()
            .to_string()
            .contains("SHA-256"));
    }

    #[test]
    fn explicit_selection_reads_sources_in_data_and_models_directories() {
        let workspace = tempfile::tempdir().unwrap();
        let root = workspace.path().join("project");
        let data = workspace.path().join("storage");
        fs::create_dir(&root).unwrap();
        let python = "def load(value):\n    return value\n";
        let typescript = "export function load(value: number) {\n  return value;\n}\n";
        for (path, snapshot) in [
            ("src/data/loader.py", python),
            ("app/models/user.py", python),
            ("secrets.py", python),
            ("credentials.ts", typescript),
        ] {
            let selected = selection(&root, path, snapshot, 1, 2);
            assert_eq!(current_function(&selected).unwrap().0, 1, "{path}");
            let context = build_context(&data, &selected, 8_000).unwrap();
            assert_eq!(context.scope.as_deref(), Some("load"), "{path}");
            assert!(context.prompt.contains("编辑器选区"), "{path}");
            assert!(context.prompt.contains("return value"), "{path}");
        }
        // 光标停在以换行结尾文件的末尾空行时，编辑器行号仍是合法行（VS Code 口径）；选中末尾空行不应被拒。
        let trailing = selection(&root, "src/data/loader.py", python, 3, 3);
        assert!(build_context(&data, &trailing, 8_000).is_ok());
        // 超出编辑器行数的选区仍会被拒绝；选区在函数之外时 current_function 报错。
        let out_of_range = selection(&root, "src/data/loader.py", python, 1, 4);
        assert!(build_context(&data, &out_of_range, 8_000).is_err());
        let over = selection(&root, "src/data/loader.py", python, 2, 3);
        assert!(current_function(&over).is_err());
        // 敏感文件与敏感目录仍不能通过显式选择读取。
        for path in [
            ".env",
            ".env.local",
            "secrets/key.pem",
            "credentials",
            "credentials.json",
            "service_account.json",
            "id_rsa",
        ] {
            let selected = selection(&root, path, "SECRET=1\n", 1, 1);
            assert!(current_function(&selected).is_err(), "{path}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn symlink_cannot_escape_project_boundary() {
        let workspace = tempfile::tempdir().unwrap();
        let root = workspace.path().join("project");
        let outside = workspace.path().join("outside.py");
        fs::create_dir(&root).unwrap();
        let snapshot = "def outside(): pass\n";
        fs::write(&outside, snapshot).unwrap();
        std::os::unix::fs::symlink(outside, root.join("link.py")).unwrap();
        let selected = selection(&root, "link.py", snapshot, 1, 1);
        assert!(current_function(&selected)
            .unwrap_err()
            .to_string()
            .contains("越出"));
    }
}
