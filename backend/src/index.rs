use anyhow::{bail, ensure, Context, Result};
use ignore::gitignore::{Gitignore, GitignoreBuilder};
use regex::Regex;
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeSet,
    fs,
    io::{self, BufRead, BufReader, Read},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{mpsc, LazyLock},
    time::{Duration, Instant, UNIX_EPOCH},
};
use tree_sitter::{Language, Node, Parser};

pub(crate) const DEFAULT_FILE_BYTES: usize = 512 * 1024;
const CHUNK_LINES: usize = 48;
const MAX_GIT_OUTPUT_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct IndexLimits {
    pub max_files: usize,
    pub max_file_bytes: usize,
    pub max_total_bytes: usize,
    pub max_entries: usize,
    pub max_scan_time: Duration,
}

impl Default for IndexLimits {
    fn default() -> Self {
        Self {
            max_files: 4000,
            max_file_bytes: DEFAULT_FILE_BYTES,
            max_total_bytes: 64 * 1024 * 1024,
            max_entries: 30_000,
            max_scan_time: Duration::from_secs(10),
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexReport {
    pub project_id: String,
    pub files: usize,
    pub symbols: usize,
    pub skipped: usize,
    pub truncated: bool,
    pub map_path: String,
    pub duration_ms: u128,
    pub warnings: Vec<String>,
}

#[derive(Clone, Debug)]
pub(crate) struct Location {
    pub start: usize,
    pub end: usize,
}

#[derive(Debug)]
pub(crate) struct Symbol {
    pub name: String,
    pub kind: String,
    pub location: Location,
    pub function: bool,
    top_level: bool,
}

pub(crate) struct Call {
    pub name: String,
    pub location: Location,
}

#[derive(Default)]
pub(crate) struct Syntax {
    pub symbols: Vec<Symbol>,
    pub imports: Vec<Location>,
    pub calls: Vec<Call>,
    entry_lines: Vec<usize>,
}

#[derive(Default)]
struct Scan {
    files: usize,
    bytes: usize,
    skipped: usize,
    truncated: bool,
    warnings: Vec<String>,
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum FileKind {
    Source,
    ProjectEvidence,
}

pub(crate) fn sha256(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

pub fn project_id(root: &Path) -> Result<String> {
    Ok(root_id(&canonical_root(root)?))
}

pub(crate) fn canonical_root(root: &Path) -> Result<PathBuf> {
    let root = root.canonicalize().context("无法访问项目根目录")?;
    ensure!(root.is_dir(), "项目根路径须为目录");
    Ok(root)
}

fn root_id(root: &Path) -> String {
    sha256(root.as_os_str().as_encoded_bytes())
}

pub(crate) fn normalize_relative(path: &str) -> Result<String> {
    let path = path.replace('\\', "/");
    ensure!(
        path.split('/').all(|part| {
            !part.is_empty()
                && part != "."
                && part != ".."
                && !part.contains([':', '\0'])
                && (!cfg!(windows) || !part.ends_with(['.', ' ']))
        }),
        "文件路径须位于项目内，且不能包含路径跳转"
    );
    Ok(path)
}

// 与编辑器和 str::lines() 对齐：末尾换行不额外产生一行；空文本仍保留一行。
pub(crate) fn logical_lines(text: &str) -> Vec<&str> {
    let mut lines: Vec<&str> = text
        .split('\n')
        .map(|line| line.trim_end_matches('\r'))
        .collect();
    if text.ends_with('\n') && lines.len() > 1 {
        lines.pop();
    }
    lines
}

// 未保存的新文件也需要检查已存在的父目录和其中的符号链接。
fn resolved_location(path: &Path) -> Result<PathBuf> {
    match path.canonicalize() {
        Ok(path) => Ok(path),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            if path.symlink_metadata().is_ok() {
                return Err(error.into());
            }
            let name = path.file_name().context("无法解析路径")?;
            let parent = path.parent().context("路径缺少父目录")?;
            let parent = if parent.as_os_str().is_empty() {
                std::env::current_dir()?.canonicalize()?
            } else {
                resolved_location(parent)?
            };
            Ok(parent.join(name))
        }
        Err(error) => Err(error.into()),
    }
}

pub(crate) fn project_file(root: &Path, relative: &str) -> Result<PathBuf> {
    ensure!(!sensitive_file(relative), "该文件属于敏感文件或位于敏感目录");
    let path = resolved_location(&join_relative(root, relative)).context("无法解析项目文件路径")?;
    let canonical_relative = path.strip_prefix(root).context("文件路径越出项目根目录")?;
    let canonical_relative = canonical_relative.to_string_lossy().replace('\\', "/");
    ensure!(
        !canonical_relative.is_empty() && !sensitive_file(&canonical_relative),
        "该文件属于敏感文件或位于敏感目录"
    );
    ensure!(
        canonical_relative == relative
            || (cfg!(windows) && canonical_relative.eq_ignore_ascii_case(relative)),
        "项目文件路径包含符号链接或目录联接"
    );
    Ok(path)
}

fn join_relative(root: &Path, relative: &str) -> PathBuf {
    let mut path = root.to_path_buf();
    path.extend(relative.split('/'));
    path
}

fn project_dir(root: &Path, data_dir: &Path) -> Result<PathBuf> {
    let base = resolved_location(data_dir).context("无法解析后台数据目录")?;
    let path = resolved_location(&base.join(root_id(root)))?;
    ensure!(
        !base.starts_with(root) && !path.starts_with(root) && path.starts_with(&base),
        "后台数据目录须位于被阅读的项目之外"
    );
    Ok(path)
}

fn excluded_directory(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        ".git"
            | ".hg"
            | ".svn"
            | ".venv"
            | "venv"
            | "node_modules"
            | "vendor"
            | "third_party"
            | "site-packages"
            | "__pypackages__"
            | "__pycache__"
            | ".tox"
            | ".nox"
            | ".mypy_cache"
            | ".pytest_cache"
            | ".ruff_cache"
            | ".yarn"
            | ".pnpm-store"
            | ".tools"
            | ".codex"
            | ".vscode-test"
            | "target"
            | "dist"
            | "build"
            | "out"
            | ".next"
            | ".nuxt"
            | ".svelte-kit"
            | ".cache"
            | "coverage"
            | "data"
            | "dataset"
            | "datasets"
            | "models"
            | "videos"
            | "weights"
            | "checkpoints"
            | "secrets"
            | "credentials"
            | "private_keys"
            | ".aws"
            | ".ssh"
            | ".gnupg"
    )
}

// 显式选择文件时只拦截真正敏感的目录；data/models/build 等常见源码目录允许阅读。
fn sensitive_directory(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        ".git" | ".hg" | ".svn" | "secrets" | "credentials" | "private_keys" | ".aws" | ".ssh" | ".gnupg"
    )
}

// 允许显式讲解的源码扩展名。凭据类文件名只有落在这些扩展名上才按源码放行，
// 以免把 credentials.json、service_account.json 这类真正的数据文件送进模型上下文。
fn source_extension(name: &str) -> bool {
    matches!(
        name.rsplit('.').next().unwrap_or_default(),
        "py" | "pyi"
            | "ts"
            | "tsx"
            | "js"
            | "jsx"
            | "mjs"
            | "cjs"
            | "rs"
            | "c"
            | "h"
            | "cc"
            | "cpp"
            | "cxx"
            | "hpp"
            | "hh"
            | "java"
            | "kt"
            | "kts"
            | "go"
            | "rb"
            | "php"
            | "cs"
            | "swift"
            | "m"
            | "mm"
            | "scala"
            | "sh"
            | "bash"
            | "zsh"
            | "ps1"
            | "psm1"
            | "lua"
            | "r"
            | "dart"
            | "vue"
            | "svelte"
            | "sql"
            | "css"
            | "scss"
            | "less"
    )
}

// 显式文件可读性：不按首段拦截 secrets.py、credentials.ts 等常见源码文件名，
// 也不拦截索引扫描排除的数据/产物目录。
fn sensitive_file(path: &str) -> bool {
    let mut parts = path.rsplit('/');
    let name = parts.next().unwrap_or_default().to_ascii_lowercase();
    parts.any(sensitive_directory)
        || name == ".env"
        || name.starts_with(".env.")
        || name.starts_with("id_rsa")
        || name.starts_with("id_ed25519")
        || matches!(
            name.as_str(),
            ".npmrc"
                | ".netrc"
                | "_netrc"
                | ".pypirc"
                | ".git-credentials"
                | ".git"
                | "credentials"
                | "secrets"
                | "htpasswd"
                | ".htpasswd"
        )
        || matches!(
            name.rsplit('.').next().unwrap_or_default(),
            "pem" | "key" | "p8" | "p12" | "pfx" | "jks" | "kdbx"
        )
        || (!source_extension(&name)
            && matches!(
                name.split('.').next().unwrap_or_default(),
                "credential"
                    | "credentials"
                    | "secret"
                    | "secrets"
                    | "service-account"
                    | "service_account"
                    | "private-key"
                    | "private_key"
            ))
}

fn excluded(path: &str) -> bool {
    let mut parts = path.rsplit('/');
    let name = parts.next().unwrap_or_default().to_ascii_lowercase();
    parts.any(excluded_directory)
        || name == ".env"
        || name.starts_with(".env.")
        || name.starts_with("id_rsa")
        || name.starts_with("id_ed25519")
        || matches!(
            name.as_str(),
            ".npmrc"
                | ".netrc"
                | "_netrc"
                | ".pypirc"
                | ".git-credentials"
                | ".git"
                | "credentials"
                | "secrets"
                | "htpasswd"
                | ".htpasswd"
        )
        || matches!(
            name.split('.').next().unwrap_or_default(),
            "credential"
                | "credentials"
                | "secret"
                | "secrets"
                | "service-account"
                | "service_account"
                | "private-key"
                | "private_key"
        )
        || matches!(
            name.rsplit('.').next().unwrap_or_default(),
            "pem"
                | "key"
                | "p8"
                | "p12"
                | "pfx"
                | "jks"
                | "kdbx"
                | "mp4"
                | "mkv"
                | "mov"
                | "avi"
                | "webm"
                | "onnx"
                | "pt"
                | "pth"
                | "safetensors"
                | "gguf"
                | "h5"
                | "parquet"
                | "csv"
                | "tsv"
                | "jsonl"
                | "arrow"
                | "npy"
                | "npz"
        )
}

fn file_kind(path: &str) -> Option<FileKind> {
    let name = path.rsplit('/').next()?.to_ascii_lowercase();
    if name == "readme"
        || name.starts_with("readme.")
        || (name.starts_with("requirements-") && name.ends_with(".txt"))
        || matches!(
            name.as_str(),
            "package.json"
                | "cargo.toml"
                | "pyproject.toml"
                | "setup.cfg"
                | "requirements.txt"
                | "pipfile"
                | "pytest.ini"
                | "makefile"
                | "cmakelists.txt"
                | "dockerfile"
                | "go.mod"
                | "pom.xml"
                | "build.gradle"
                | "setup.py"
                | "build.rs"
                | "build.sh"
                | "build.ps1"
                | "test.sh"
                | "test.ps1"
                | ".gitlab-ci.yml"
                | "justfile"
                | "taskfile.yml"
                | "taskfile.yaml"
        )
        || (path.starts_with(".github/workflows/")
            && (name.ends_with(".yml") || name.ends_with(".yaml")))
        || (path.starts_with("scripts/")
            && [".sh", ".ps1", ".bat", ".cmd"]
                .iter()
                .any(|&ext| name.ends_with(ext)))
    {
        return Some(FileKind::ProjectEvidence);
    }
    let ext = name.rsplit_once('.')?.1;
    matches!(
        ext,
        "py" | "pyi"
            | "js"
            | "jsx"
            | "cjs"
            | "mjs"
            | "ts"
            | "tsx"
            | "cts"
            | "mts"
            | "rs"
            | "go"
            | "java"
            | "kt"
            | "kts"
            | "swift"
            | "cs"
            | "c"
            | "cc"
            | "cpp"
            | "cxx"
            | "h"
            | "hh"
            | "hpp"
            | "hxx"
            | "rb"
            | "php"
            | "sh"
            | "bash"
            | "zsh"
            | "ps1"
            | "psm1"
            | "sql"
            | "lua"
            | "vue"
            | "svelte"
            | "zig"
            | "r"
            | "dart"
    )
    .then_some(FileKind::Source)
}

fn is_test(path: &str) -> bool {
    let path = path.to_ascii_lowercase();
    let mut parts = path.rsplit('/');
    let name = parts.next().unwrap_or_default();
    parts.any(|part| matches!(part, "test" | "tests" | "__tests__" | "spec" | "specs"))
        || name.starts_with("test_")
        || name.contains(".test.")
        || name.contains(".spec.")
        || name.contains("_test.")
        || name.ends_with("test.java")
}

pub(crate) fn parse_syntax(path: &str, text: &str) -> Result<Syntax> {
    let extension = path
        .rsplit_once('.')
        .map(|(_, ext)| ext.to_ascii_lowercase());
    let (language, python): (Language, bool) = match extension.as_deref() {
        Some("py" | "pyi") => (tree_sitter_python::LANGUAGE.into(), true),
        Some("js" | "jsx" | "cjs" | "mjs") => (tree_sitter_javascript::LANGUAGE.into(), false),
        Some("ts" | "cts" | "mts") => (tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(), false),
        Some("tsx") => (tree_sitter_typescript::LANGUAGE_TSX.into(), false),
        Some("c") => (tree_sitter_c::LANGUAGE.into(), false),
        // .h 也可能包含 C++ 类声明，使用 C++ grammar 同时覆盖常见 C 头文件。
        Some("h" | "hh" | "hpp" | "hxx" | "cc" | "cpp" | "cxx") => {
            (tree_sitter_cpp::LANGUAGE.into(), false)
        }
        _ => return Ok(Syntax::default()),
    };
    let mut parser = Parser::new();
    parser.set_language(&language)?;
    let tree = parser.parse(text, None).context("tree-sitter 未生成 AST")?;
    let mut cursor = tree.walk();
    let mut syntax = Syntax::default();
    loop {
        let node = cursor.node();
        if node.is_named() {
            inspect_node(node, text, python, &mut syntax);
        }
        if cursor.goto_first_child() {
            continue;
        }
        while !cursor.goto_next_sibling() {
            if !cursor.goto_parent() {
                return Ok(syntax);
            }
        }
    }
}

fn inspect_node(node: Node<'_>, text: &str, python: bool, syntax: &mut Syntax) {
    let kind = node.kind();
    if python
        && kind == "if_statement"
        && node
            .parent()
            .is_some_and(|parent| parent.kind() == "module")
    {
        if node
            .child_by_field_name("condition")
            .and_then(|condition| condition.utf8_text(text.as_bytes()).ok())
            .is_some_and(|condition| PYTHON_MAIN.is_match(condition))
        {
            syntax.entry_lines.push(node.start_position().row + 1);
        }
    }
    let function = matches!(
        kind,
        "function_definition"
            | "function_declaration"
            | "generator_function_declaration"
            | "function_expression"
            | "generator_function"
            | "arrow_function"
            | "method_definition"
    );
    if function
        || matches!(
            kind,
            "class_definition"
                | "class_declaration"
                | "class"
                | "abstract_class_declaration"
                | "interface_declaration"
                | "type_alias_declaration"
                | "enum_declaration"
                | "class_specifier"
                | "struct_specifier"
                | "enum_specifier"
                | "type_definition"
        )
    {
        let parent = node.parent();
        let binding = parent.and_then(|parent| match parent.kind() {
            "variable_declarator" if parent.child_by_field_name("value") == Some(node) => {
                parent.child_by_field_name("name")
            }
            "pair" if parent.child_by_field_name("value") == Some(node) => {
                parent.child_by_field_name("key")
            }
            _ => None,
        });
        let name = node
            .child_by_field_name("name")
            .or_else(|| {
                node.child_by_field_name("declarator")
                    .and_then(declarator_name)
            })
            .or(binding)
            .and_then(|name| name.utf8_text(text.as_bytes()).ok())
            .filter(|name| name.chars().count() <= 120)
            .unwrap_or(if function {
                "匿名函数"
            } else {
                "匿名类型"
            });
        let declaration = parent
            .filter(|parent| matches!(parent.kind(), "decorated_definition" | "export_statement"))
            .unwrap_or(node);
        let top_level = declaration.parent().is_some_and(|parent| {
            matches!(
                parent.kind(),
                "module" | "program" | "translation_unit" | "declaration_list"
            ) || (parent.kind() == "variable_declarator"
                && parent
                    .parent()
                    .and_then(|declaration| declaration.parent())
                    .is_some_and(|outer| matches!(outer.kind(), "program" | "export_statement")))
        });
        syntax.symbols.push(Symbol {
            name: name.to_owned(),
            kind: kind.to_owned(),
            location: node_location(declaration),
            function,
            top_level,
        });
        if function && name == "main" && !python {
            syntax.entry_lines.push(node.start_position().row + 1);
        }
    }
    if matches!(
        kind,
        "import_statement"
            | "import_from_statement"
            | "future_import_statement"
            | "import_alias"
            | "preproc_include"
    ) {
        syntax.imports.push(node_location(node));
    }
    if matches!(kind, "call" | "call_expression" | "new_expression") {
        let callee = node
            .child_by_field_name("function")
            .or_else(|| node.child_by_field_name("constructor"));
        let name = callee.and_then(|callee| {
            match callee.kind() {
                "identifier" | "type_identifier" | "super" | "import" => Some(callee),
                "attribute" => callee.child_by_field_name("attribute"),
                "member_expression" => callee.child_by_field_name("property"),
                "field_expression" => callee.child_by_field_name("field"),
                "qualified_identifier" => callee.child_by_field_name("name"),
                _ => None,
            }
            .and_then(|name| name.utf8_text(text.as_bytes()).ok())
            .filter(|name| name.chars().count() <= 120)
        });
        if let Some(name) = name {
            if !python
                && matches!(name, "require" | "import")
                && node
                    .child_by_field_name("arguments")
                    .and_then(|arguments| arguments.named_child(0))
                    .is_some_and(|argument| argument.kind() == "string")
            {
                syntax.imports.push(node_location(node));
            }
            syntax.calls.push(Call {
                name: name.to_owned(),
                location: node_location(node),
            });
        }
    }
}

fn declarator_name(mut node: Node<'_>) -> Option<Node<'_>> {
    // C/C++ 的函数名可能套在函数、指针和限定名声明器中。
    loop {
        if matches!(
            node.kind(),
            "identifier"
                | "field_identifier"
                | "type_identifier"
                | "destructor_name"
                | "operator_name"
        ) {
            return Some(node);
        }
        node = node
            .child_by_field_name("declarator")
            .or_else(|| node.child_by_field_name("name"))?;
    }
}

fn node_location(node: Node<'_>) -> Location {
    let start = node.start_position().row + 1;
    let end = node.end_position();
    Location {
        start,
        end: (end.row + usize::from(end.column > 0)).max(start),
    }
}

static SECRET_BLOCK: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?s)-----BEGIN [^\r\n-]*PRIVATE KEY-----.*?(?:-----END [^\r\n-]*PRIVATE KEY-----|\z)",
    )
    .unwrap()
});
static SECRET_VALUE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)(\b(?:[a-z0-9_]+_)?(?:(?:api|access|private)[_ -]?key|(?:access|session)[_ -]?token|client[_ -]?secret|secret(?:[_ -]?key)?|token|password|authorization)\b["']?[ \t]*[:=][ \t]*)(?:"[^"\r\n]+"|'[^'\r\n]+')"#).unwrap()
});
static SECRET_ENV: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?m)^([A-Z_0-9]*(?:(?:API|ACCESS|SECRET|PRIVATE)_KEY|ACCESS_TOKEN|CLIENT_SECRET|PASSWORD)=[ \t]*)([A-Za-z0-9_./+=-]{8,})[ \t]*$").unwrap()
});
static SECRET_TOKEN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(?:bearer[ \t]+[a-z0-9_.~+/=-]{8,}|sk[-_][a-z0-9_-]{12,}|gh[pousr]_[a-z0-9]{12,}|github_pat_[a-z0-9_]{12,}|(?:akia|asia)[a-z0-9]{16}|xox[baprs]-[a-z0-9-]{10,}|npm_[a-z0-9]{12,})\b").unwrap()
});

pub fn redact_secrets(text: &str) -> String {
    let text = SECRET_BLOCK.replace_all(text, |matches: &regex::Captures<'_>| {
        format!(
            "[已屏蔽]{}",
            "\n".repeat(matches[0].bytes().filter(|byte| *byte == b'\n').count())
        )
    });
    let text = SECRET_TOKEN.replace_all(&text, "[已屏蔽]");
    let text = SECRET_VALUE.replace_all(&text, "${1}[已屏蔽]");
    SECRET_ENV.replace_all(&text, "${1}[已屏蔽]").into_owned()
}

const SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS files (
        path TEXT PRIMARY KEY, hash TEXT NOT NULL, mtime TEXT NOT NULL,
        bytes INTEGER NOT NULL, directory TEXT NOT NULL, is_test INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS symbols (
        path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
        name TEXT NOT NULL, kind TEXT NOT NULL, start_line INTEGER NOT NULL, end_line INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS symbols_name ON symbols(name);
    CREATE INDEX IF NOT EXISTS symbols_path ON symbols(path);
    CREATE TABLE IF NOT EXISTS imports (
        path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
        start_line INTEGER NOT NULL, end_line INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS imports_path ON imports(path);
    CREATE TABLE IF NOT EXISTS calls (
        path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
        name TEXT NOT NULL, start_line INTEGER NOT NULL, end_line INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS calls_name ON calls(name);
    CREATE INDEX IF NOT EXISTS calls_path ON calls(path);
    CREATE TABLE IF NOT EXISTS chunks (
        id INTEGER PRIMARY KEY, path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
        start_line INTEGER NOT NULL, end_line INTEGER NOT NULL, body TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS chunks_path_line ON chunks(path, start_line);
    CREATE VIRTUAL TABLE IF NOT EXISTS chunk_search USING fts5(body, content='chunks', content_rowid='id');
    CREATE TRIGGER IF NOT EXISTS chunks_insert AFTER INSERT ON chunks BEGIN
        INSERT INTO chunk_search(rowid, body) VALUES (new.id, new.body);
    END;
    CREATE TRIGGER IF NOT EXISTS chunks_delete AFTER DELETE ON chunks BEGIN
        INSERT INTO chunk_search(chunk_search, rowid, body) VALUES ('delete', old.id, old.body);
    END;
    CREATE TABLE IF NOT EXISTS map_evidence (
        path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
        line INTEGER NOT NULL, kind INTEGER NOT NULL, priority INTEGER NOT NULL,
        body TEXT NOT NULL, PRIMARY KEY(path, line, kind, body)
    );
    CREATE TABLE IF NOT EXISTS index_state (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
";

fn has_map_kinds(db: &Connection) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS (SELECT 1 FROM pragma_table_info('map_evidence') WHERE name = 'kind')",
        [],
        |row| row.get(0),
    )?)
}

fn write_db(directory: &Path) -> Result<Connection> {
    fs::create_dir_all(directory)?;
    let mut db = Connection::open(directory.join("index.sqlite3"))?;
    db.busy_timeout(std::time::Duration::from_secs(2))?;
    db.execute_batch(
        "PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;",
    )?;
    db.execute_batch(SCHEMA)?;
    if !has_map_kinds(&db)? {
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        // 地图字段来自索引派生数据，旧条目在下一次扫描时按新规则重新提取。
        if !has_map_kinds(&tx)? {
            tx.execute_batch("DROP TABLE map_evidence; UPDATE files SET hash = '';")?;
            tx.execute_batch(SCHEMA)?;
        }
        tx.commit()?;
    }
    Ok(db)
}

pub(crate) fn read_db(root: &Path, data_dir: &Path) -> Result<Option<Connection>> {
    let db = project_dir(root, data_dir)?.join("index.sqlite3");
    if !db.try_exists()? {
        return Ok(None);
    }
    let connection = Connection::open_with_flags(db, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    connection.busy_timeout(std::time::Duration::from_secs(2))?;
    Ok(Some(connection))
}

pub fn index_project(root: &Path, data_dir: &Path, limits: &IndexLimits) -> Result<IndexReport> {
    let start = Instant::now();
    let root = canonical_root(root)?;
    let directory = project_dir(&root, data_dir)?;
    let mut db = write_db(&directory)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute_batch("CREATE TEMP TABLE seen (path TEXT PRIMARY KEY);")?;
    let mut scan = Scan::default();

    let mut visit = |relative: &str| -> Result<bool> {
        let Ok(relative) = normalize_relative(relative) else {
            scan.skipped += 1;
            return Ok(true);
        };
        if tx
            .query_row(
                "SELECT 1 FROM seen WHERE path = ?1",
                [&relative],
                |_| Ok(()),
            )
            .optional()?
            .is_some()
        {
            return Ok(true);
        }
        let Some(input) = candidate(&root, &relative, limits, &mut scan) else {
            return Ok(true);
        };
        if scan.files == limits.max_files || scan.bytes + input.text.len() > limits.max_total_bytes
        {
            scan.skipped += 1;
            scan.truncated = true;
            return Ok(false);
        }
        scan.files += 1;
        scan.bytes += input.text.len();
        store_file(&tx, &relative, input)?;
        tx.execute("INSERT INTO seen VALUES (?1)", [&relative])?;
        Ok(true)
    };

    let deadline = Instant::now() + limits.max_scan_time;
    let traversal_truncated = if in_git(&root)? {
        visit_git(&root, limits.max_entries, deadline, &mut visit)?
    } else {
        visit_directory(&root, limits.max_entries, deadline, &mut visit)?
    };
    scan.truncated |= traversal_truncated;
    tx.execute(
        "DELETE FROM files WHERE path NOT IN (SELECT path FROM seen)",
        [],
    )?;
    save_truncation(&tx, scan.truncated)?;
    let report = finish_report(&tx, &root, &directory, scan, start)?;
    tx.commit()?;
    Ok(report)
}

pub fn refresh_paths(
    root: &Path,
    data_dir: &Path,
    paths: &[String],
    limits: &IndexLimits,
) -> Result<IndexReport> {
    let start = Instant::now();
    let root = canonical_root(root)?;
    let directory = project_dir(&root, data_dir)?;
    let git = in_git(&root)?;
    let mut db = write_db(&directory)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut scan = Scan::default();
    let mut existing = BTreeSet::new();
    let deadline = Instant::now() + limits.max_scan_time;
    for (index, path) in paths.iter().enumerate() {
        if index == limits.max_entries || Instant::now() >= deadline {
            scan.truncated = true;
            break;
        }
        let relative = normalize_relative(path)?;
        if existing.contains(&relative) {
            continue;
        }
        let resolved = project_file(&root, &relative).ok();
        let ignore_changed = !excluded(&relative)
            && relative
                .rsplit('/')
                .next()
                .is_some_and(|name| matches!(name, ".gitignore" | ".ignore"));
        let added_directory = if let Some(directory) = resolved.as_ref().filter(|path| {
            path.is_dir() && !relative.rsplit('/').next().is_some_and(excluded_directory)
        }) {
            fs::read_dir(directory)?.next().transpose()?.is_some()
        } else {
            false
        };
        if ignore_changed || added_directory {
            // 忽略规则和目录重命名会影响整组路径，复用有明确预算的扫描。
            drop(tx);
            return index_project(&root, data_dir, limits);
        }
        let readable =
            file_kind(&relative).is_some() && resolved.is_some_and(|path| path.is_file());
        let ignored = if !readable {
            false
        } else if git {
            git_ignored(&root, &relative)?
        } else {
            directory_ignored(&root, &relative)?
        };
        if !readable || ignored {
            tx.execute(
                "DELETE FROM files WHERE path = ?1 OR (path >= ?1 || '/' AND path < ?1 || '0')",
                [&relative],
            )?;
            scan.skipped += usize::from(ignored || excluded(&relative));
        } else {
            existing.insert(relative);
        }
    }
    // 先删失效路径，重命名仍能在文件上限内完成。
    (scan.files, scan.bytes) = tx.query_row(
        "SELECT count(*), coalesce(sum(bytes), 0) FROM files",
        [],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    for path in existing {
        if Instant::now() >= deadline {
            scan.truncated = true;
            break;
        }
        let previous: Option<usize> = tx
            .query_row("SELECT bytes FROM files WHERE path = ?1", [&path], |row| {
                row.get(0)
            })
            .optional()?;
        scan.files -= usize::from(previous.is_some());
        scan.bytes -= previous.unwrap_or_default();
        if let Some(input) = candidate(&root, &path, limits, &mut scan) {
            if scan.files < limits.max_files
                && scan.bytes + input.text.len() <= limits.max_total_bytes
            {
                scan.files += 1;
                scan.bytes += input.text.len();
                store_file(&tx, &path, input)?;
                continue;
            }
            scan.truncated = true;
            scan.skipped += 1;
        }
        tx.execute("DELETE FROM files WHERE path = ?1", [&path])?;
    }
    scan.truncated |= tx
        .query_row(
            "SELECT value FROM index_state WHERE key = 'truncated'",
            [],
            |row| row.get::<_, bool>(0),
        )
        .optional()?
        .unwrap_or(false);
    save_truncation(&tx, scan.truncated)?;
    let report = finish_report(&tx, &root, &directory, scan, start)?;
    tx.commit()?;
    Ok(report)
}

fn save_truncation(tx: &Transaction<'_>, truncated: bool) -> Result<()> {
    tx.execute(
        "INSERT OR REPLACE INTO index_state VALUES ('truncated', ?1)",
        [truncated],
    )?;
    Ok(())
}

fn git_command(root: &Path) -> Command {
    let mut command = Command::new("git");
    command
        .current_dir(root)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .stdin(Stdio::null());
    command
}

fn in_git(root: &Path) -> Result<bool> {
    match git_command(root)
        .args(["rev-parse", "--is-inside-work-tree"])
        .output()
    {
        Ok(output) => Ok(output.status.success() && output.stdout.starts_with(b"true")),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error).context("无法判断 Git 工作区"),
    }
}

fn visit_git(
    root: &Path,
    max_entries: usize,
    deadline: Instant,
    visit: &mut impl FnMut(&str) -> Result<bool>,
) -> Result<bool> {
    let mut child = git_command(root)
        .args([
            "ls-files",
            "-z",
            "--cached",
            "--others",
            "--exclude-standard",
            "--",
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .context("无法运行 git ls-files")?;
    let stdout = child.stdout.take().context("无法读取 Git 文件清单")?;
    let result = std::thread::scope(|scope| {
        let (send, receive) = mpsc::sync_channel(2);
        // Git 可能先枚举目录再输出。主线程用限长队列等待，超时就结束子进程。
        scope.spawn(move || {
            for record in BufReader::new(stdout)
                .take(MAX_GIT_OUTPUT_BYTES as u64 + 1)
                .split(0)
            {
                if send.send(record).is_err() {
                    break;
                }
            }
        });
        let result = (|| -> Result<bool> {
            let mut bytes = 0;
            let mut entries = 0;
            loop {
                let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                    return Ok(true);
                };
                let record = match receive.recv_timeout(remaining) {
                    Ok(record) => record?,
                    Err(mpsc::RecvTimeoutError::Disconnected) => return Ok(false),
                    Err(mpsc::RecvTimeoutError::Timeout) => return Ok(true),
                };
                bytes += record.len() + 1;
                entries += 1;
                if entries > max_entries || bytes > MAX_GIT_OUTPUT_BYTES {
                    return Ok(true);
                }
                if let Ok(path) = std::str::from_utf8(&record) {
                    if !visit(path)? {
                        return Ok(true);
                    }
                }
            }
        })();
        drop(receive);
        if !matches!(result, Ok(false)) {
            let _ = child.kill();
        }
        result
    });
    let status = child.wait()?;
    if matches!(result, Ok(false)) {
        ensure!(status.success(), "git ls-files 执行失败");
    }
    result
}

fn visit_directory(
    root: &Path,
    max_entries: usize,
    deadline: Instant,
    visit: &mut impl FnMut(&str) -> Result<bool>,
) -> Result<bool> {
    let mut directories = vec![(fs::read_dir(root)?, read_ignore_rules(root)?)];
    let mut visited = 0;
    // 逐项读取目录，把忽略项也计入遍历上限。
    while let Some((entries, _)) = directories.last_mut() {
        if Instant::now() >= deadline {
            return Ok(true);
        }
        let Some(entry) = entries.next() else {
            directories.pop();
            continue;
        };
        visited += 1;
        if visited > max_entries {
            return Ok(true);
        }
        let entry = entry.context("读取项目文件清单失败")?;
        let kind = entry.file_type()?;
        let path = entry.path();
        if ignored_by(
            directories.iter().map(|(_, rules)| rules),
            &path,
            kind.is_dir(),
        ) {
            continue;
        }
        if kind.is_dir() && !excluded_directory(&entry.file_name().to_string_lossy()) {
            let relative = path
                .strip_prefix(root)?
                .to_string_lossy()
                .replace('\\', "/");
            if project_file(root, &relative).is_ok() {
                directories.push((fs::read_dir(&path)?, read_ignore_rules(&path)?));
            }
        } else if kind.is_file() {
            if let Some(relative) = path.strip_prefix(root)?.to_str() {
                if !visit(relative)? {
                    return Ok(true);
                }
            }
        }
    }
    Ok(Instant::now() >= deadline)
}

type IgnoreRules = [Option<Gitignore>; 2];

fn read_ignore_rules(directory: &Path) -> Result<IgnoreRules> {
    let mut rules = [None, None];
    for (index, name) in [".ignore", ".gitignore"].into_iter().enumerate() {
        let path = directory.join(name);
        let metadata = match path.symlink_metadata() {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error.into()),
        };
        ensure!(
            metadata.is_file() && metadata.len() <= DEFAULT_FILE_BYTES as u64,
            "无法安全读取项目忽略规则 {name}"
        );
        let mut builder = GitignoreBuilder::new(directory);
        if let Some(error) = builder.add(path) {
            return Err(error.into());
        }
        rules[index] = Some(builder.build()?);
    }
    Ok(rules)
}

fn ignored_by<'a>(
    rules: impl DoubleEndedIterator<Item = &'a IgnoreRules> + Clone,
    path: &Path,
    is_dir: bool,
) -> bool {
    for index in 0..2 {
        for group in rules.clone().rev() {
            if let Some(rule) = &group[index] {
                let outcome = rule.matched(path, is_dir);
                if !outcome.is_none() {
                    return outcome.is_ignore();
                }
            }
        }
    }
    false
}

fn git_ignored(root: &Path, relative: &str) -> Result<bool> {
    let output = git_command(root)
        .args(["check-ignore", "-q", "--", relative])
        .output()?;
    match output.status.code() {
        Some(0) => Ok(true),
        Some(1) => Ok(false),
        _ => bail!(
            "Git 忽略规则检查失败：{}",
            String::from_utf8_lossy(&output.stderr).trim()
        ),
    }
}

fn directory_ignored(root: &Path, relative: &str) -> Result<bool> {
    let full_path = join_relative(root, relative);
    let directories = full_path
        .parent()
        .context("文件路径缺少父目录")?
        .ancestors()
        .take_while(|path| path.starts_with(root))
        .collect::<Vec<_>>();
    let mut rules = Vec::new();
    for directory in directories.into_iter().rev() {
        if ignored_by(rules.iter(), directory, true) {
            return Ok(true);
        }
        rules.push(read_ignore_rules(directory)?);
    }
    Ok(ignored_by(rules.iter(), &full_path, false))
}

struct Input {
    text: String,
    kind: FileKind,
    mtime: String,
}

fn candidate(root: &Path, relative: &str, limits: &IndexLimits, scan: &mut Scan) -> Option<Input> {
    let Some(kind) = file_kind(relative).filter(|_| !excluded(relative)) else {
        scan.skipped += 1;
        return None;
    };
    let result = (|| -> Result<Option<Input>> {
        let path = project_file(root, relative)?;
        let metadata = match path.metadata() {
            Ok(metadata) if metadata.is_file() => metadata,
            Ok(_) => return Ok(None),
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.into()),
        };
        let max = limits.max_file_bytes as u64;
        if metadata.len() > max {
            scan.truncated = true;
            return Ok(None);
        }
        let mut bytes = Vec::new();
        fs::File::open(path)?
            .take(max.saturating_add(1))
            .read_to_end(&mut bytes)?;
        if bytes.len() > limits.max_file_bytes {
            scan.truncated = true;
            return Ok(None);
        }
        if bytes.contains(&0) {
            return Ok(None);
        }
        let Ok(text) = String::from_utf8(bytes) else {
            return Ok(None);
        };
        let mtime = metadata
            .modified()
            .ok()
            .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
            .map(|time| time.as_nanos().to_string())
            .unwrap_or_default();
        Ok(Some(Input { text, kind, mtime }))
    })();
    match result {
        Ok(Some(input)) => Some(input),
        Ok(None) => {
            scan.skipped += 1;
            None
        }
        Err(error) => {
            scan.skipped += 1;
            if scan.warnings.len() < 8 {
                scan.warnings
                    .push(redact_secrets(&format!("跳过 {relative}：{error:#}")));
            }
            None
        }
    }
}

fn store_file(tx: &Transaction<'_>, path: &str, input: Input) -> Result<()> {
    let hash = sha256(input.text.as_bytes());
    let previous: Option<(String, String)> = tx
        .query_row(
            "SELECT hash, mtime FROM files WHERE path = ?1",
            [path],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    if let Some((previous_hash, previous_mtime)) = previous {
        // 内容哈希避免重新解析，也能识别保留 mtime 的改动。
        if hash == previous_hash {
            if input.mtime != previous_mtime {
                tx.execute(
                    "UPDATE files SET mtime = ?2 WHERE path = ?1",
                    params![path, input.mtime],
                )?;
            }
            return Ok(());
        }
        tx.execute("DELETE FROM files WHERE path = ?1", [path])?;
    }
    let directory = path.split_once('/').map(|(dir, _)| dir).unwrap_or(".");
    tx.execute(
        "INSERT INTO files VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            path,
            hash,
            input.mtime,
            input.text.len(),
            directory,
            is_test(path)
        ],
    )?;

    let syntax = parse_syntax(path, &input.text)?;
    let mut symbols = tx.prepare_cached("INSERT INTO symbols VALUES (?1, ?2, ?3, ?4, ?5)")?;
    for symbol in &syntax.symbols {
        symbols.execute(params![
            path,
            redact_secrets(&symbol.name),
            symbol.kind,
            symbol.location.start,
            symbol.location.end
        ])?;
    }
    let mut imports = tx.prepare_cached("INSERT INTO imports VALUES (?1, ?2, ?3)")?;
    for import in &syntax.imports {
        imports.execute(params![path, import.start, import.end])?;
    }
    let mut calls = tx.prepare_cached("INSERT INTO calls VALUES (?1, ?2, ?3, ?4)")?;
    for call in &syntax.calls {
        calls.execute(params![
            path,
            redact_secrets(&call.name),
            call.location.start,
            call.location.end
        ])?;
    }

    let text = redact_secrets(&input.text);
    write_chunks(tx, path, &text, &syntax)?;
    write_evidence(tx, path, &input, &text, &syntax.entry_lines)?;
    Ok(())
}

fn write_chunks(tx: &Transaction<'_>, path: &str, text: &str, syntax: &Syntax) -> Result<()> {
    let boundaries: BTreeSet<_> = syntax
        .symbols
        .iter()
        .filter(|symbol| symbol.top_level)
        .map(|symbol| symbol.location.start)
        .collect();
    let mut insert = tx.prepare_cached(
        "INSERT INTO chunks(path, start_line, end_line, body) VALUES(?1, ?2, ?3, ?4)",
    )?;
    let mut chunk = String::new();
    let mut start = 1;
    let mut end = 1;
    for (index, line) in logical_lines(text).into_iter().enumerate() {
        let number = index + 1;
        if number > start && (number - start == CHUNK_LINES || boundaries.contains(&number)) {
            insert.execute(params![path, start, end, chunk])?;
            chunk.clear();
            start = number;
        }
        if number > start {
            chunk.push('\n');
        }
        chunk.push_str(line);
        end = number;
    }
    insert.execute(params![path, start, end, chunk])?;
    Ok(())
}

#[derive(Clone, Copy)]
enum MapKind {
    Purpose,
    Entry,
    Build,
    Run,
    Test,
}

static PYTHON_MAIN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"^__name__\s*==\s*(?:"__main__"|'__main__')$"#).unwrap());
static COMMAND_START: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?ix)^(?:
        (?:npm|pnpm|yarn|npx|bun|cargo|python(?:3|w)?(?:\.exe)?|py|uv|pytest|go|node|make|cmake|docker|uvicorn|flask|streamlit|tsc|vitest|jest|dotnet|mvn|gradle)\b
        |\.{1,2}[\\/]|"?[a-z]:[\\/]
    )"#).unwrap()
});
static TEST_COMMAND: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(?:test|pytest|unittest|vitest|jest|mocha|tox)\b").unwrap()
});
static BUILD_COMMAND: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\b(?:build|compile|bundle|package|assemble|tsc)\b").unwrap());
static RUN_COMMAND: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)(?:\b(?:cargo|go)\s+run\b|\b(?:start|serve|dev|uvicorn)\b|\.(?:py|js|mjs|cjs|bat|cmd)(?:\s|["'`）)。,，]|$))"#).unwrap()
});
static WINDOWS_SCRIPT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?i)\.(?:bat|cmd)(?:\s|["'`）)。,，]|$)"#).unwrap());

fn command_kind(command: &str) -> Option<MapKind> {
    if TEST_COMMAND.is_match(command) {
        Some(MapKind::Test)
    } else if BUILD_COMMAND.is_match(command) {
        Some(MapKind::Build)
    } else if RUN_COMMAND.is_match(command) {
        Some(MapKind::Run)
    } else {
        None
    }
}

fn command_excerpt(line: &str, readme: bool) -> Option<MapKind> {
    let command = line.trim_start_matches([' ', '$', '>', '`']);
    let command = command
        .strip_prefix("- run:")
        .or_else(|| command.strip_prefix("run:"))
        .unwrap_or(command)
        .trim();
    if COMMAND_START.is_match(command) {
        return command_kind(command);
    }
    if readme {
        // README 可能把可运行的脚本写在自然语言或行内代码里。
        if let Some((_, code)) = line.split_once('`') {
            let code = code.split('`').next().unwrap_or_default();
            if COMMAND_START.is_match(code) {
                return command_kind(code);
            }
        }
        if WINDOWS_SCRIPT.is_match(line) {
            return Some(MapKind::Run);
        }
    }
    None
}

fn json_key_offset(text: &str, key: &str) -> Option<usize> {
    let quoted = serde_json::to_string(key).ok()?;
    text.match_indices(&quoted).find_map(|(offset, token)| {
        text[offset + token.len()..]
            .trim_start()
            .starts_with(':')
            .then_some(offset)
    })
}

fn package_evidence(
    text: &str,
    mut record: impl FnMut(usize, MapKind, usize, &str) -> Result<()>,
) -> Result<()> {
    let Ok(package) = serde_json::from_str::<serde_json::Value>(text) else {
        return Ok(());
    };
    let line_at = |offset: usize| {
        text.as_bytes()[..offset]
            .iter()
            .filter(|&&byte| byte == b'\n')
            .count()
            + 1
    };
    for key in ["main", "bin"] {
        if let Some(value) = package
            .get(key)
            .filter(|value| value.is_string() || value.is_object())
        {
            if let Some(offset) = json_key_offset(text, key) {
                record(
                    line_at(offset),
                    MapKind::Entry,
                    0,
                    &format!("{key} = {value}"),
                )?;
            }
        }
    }
    if let (Some(scripts), Some(start)) = (
        package
            .get("scripts")
            .and_then(|scripts| scripts.as_object()),
        json_key_offset(text, "scripts"),
    ) {
        let standard = ["build", "start", "dev", "serve", "test", "verify"];
        let scripts = standard
            .iter()
            .filter_map(|&name| scripts.get(name).map(|value| (name, value)))
            .chain(
                scripts
                    .iter()
                    .filter(|(name, _)| !standard.contains(&name.as_str()))
                    .take(64)
                    .map(|(name, value)| (name.as_str(), value)),
            );
        for (name, value) in scripts {
            let Some(command) = value.as_str() else {
                continue;
            };
            let Some(kind) = command_kind(name).or_else(|| command_kind(command)) else {
                continue;
            };
            let Some(offset) = json_key_offset(&text[start..], name) else {
                continue;
            };
            record(
                line_at(start + offset),
                kind,
                0,
                &format!("scripts.{name} = {}", redact_secrets(command)),
            )?;
        }
    }
    Ok(())
}

fn write_evidence(
    tx: &Transaction<'_>,
    path: &str,
    input: &Input,
    text: &str,
    entry_lines: &[usize],
) -> Result<()> {
    if input.kind != FileKind::ProjectEvidence && entry_lines.is_empty() {
        return Ok(());
    }
    let name = path
        .rsplit('/')
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    let mut insert =
        tx.prepare_cached("INSERT OR IGNORE INTO map_evidence VALUES (?1, ?2, ?3, ?4, ?5)")?;
    let mut counts = [0; 5];
    let mut record = |line: usize, kind: MapKind, priority: usize, body: &str| -> Result<()> {
        let count = &mut counts[kind as usize];
        if *count < 4 {
            let body: String = redact_secrets(body)
                .replace(['\n', '\r'], " ")
                .chars()
                .take(220)
                .collect();
            insert.execute(params![path, line, kind as usize, priority, body])?;
            *count += 1;
        }
        Ok(())
    };
    if name == "package.json" {
        return package_evidence(&input.text, record);
    }
    let readme = name == "readme" || name.starts_with("readme.");
    let priority = if readme {
        1
    } else if path.starts_with(".github/workflows/") || name == ".gitlab-ci.yml" {
        2
    } else {
        3
    };
    let mut title = false;
    let mut introduction = 0;
    let mut introduction_ended = false;
    let mut fenced = false;
    let mut script_hint = [".sh", ".ps1", ".bat", ".cmd"]
        .iter()
        .any(|&ext| name.ends_with(ext))
        .then(|| command_kind(&name))
        .flatten();
    for (index, original) in text.lines().enumerate() {
        let number = index + 1;
        if entry_lines.binary_search(&number).is_ok() {
            record(number, MapKind::Entry, 3, original.trim())?;
        }
        if input.kind != FileKind::ProjectEvidence || index >= 300 {
            continue;
        }
        let line = original.trim();
        if readme && (line.starts_with("```") || line.starts_with("~~~")) {
            fenced = !fenced;
            introduction_ended |= introduction > 0;
            continue;
        }
        if let Some(kind) = command_excerpt(line, readme) {
            record(number, kind, priority, line)?;
            if script_hint.is_some_and(|hint| hint as usize == kind as usize) {
                script_hint = None;
            }
            introduction_ended |= introduction > 0;
            continue;
        }
        if readme && !fenced {
            if !title && line.starts_with("# ") {
                record(
                    number,
                    MapKind::Purpose,
                    priority,
                    line.trim_start_matches("# "),
                )?;
                title = true;
            }
            let prose = !line.starts_with(['#', '-', '*', '!', '[', '<', '>', '|', '`', '='])
                && !original.starts_with("    ")
                && line.chars().count() >= 12;
            if !introduction_ended && prose && introduction < 3 {
                record(number, MapKind::Purpose, priority, line)?;
                introduction += 1;
            } else if introduction > 0 {
                introduction_ended = true;
            }
        }
    }
    if let Some(kind) = script_hint {
        if let Some((index, line)) = text
            .lines()
            .enumerate()
            .find(|(_, line)| !line.trim().is_empty())
        {
            record(index + 1, kind, 4, &format!("脚本线索 · {}", line.trim()))?;
        }
    }
    Ok(())
}

pub(crate) fn map_evidence(db: &Connection, limit: usize) -> Result<Vec<(String, usize, String)>> {
    let sql = if has_map_kinds(db)? {
        "SELECT path, line, body FROM map_evidence
         ORDER BY (kind <> 0), (instr(path, '/') > 0), priority, kind, path, line LIMIT ?1"
    } else {
        "SELECT path, line, body FROM map_evidence
         ORDER BY (instr(path, '/') > 0), (lower(path) NOT LIKE 'readme%'), path, line LIMIT ?1"
    };
    let mut statement = db.prepare(sql)?;
    let rows = statement.query_map([limit], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

pub(crate) fn project_directories(db: &Connection, limit: usize) -> Result<Vec<(String, usize)>> {
    let mut statement = db.prepare("SELECT directory, count(*) FROM files GROUP BY directory ORDER BY count(*) DESC, directory LIMIT ?1")?;
    let rows = statement.query_map([limit], |row| Ok((row.get(0)?, row.get(1)?)))?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

fn write_project_map(db: &Connection, directory: &Path, scan: &Scan) -> Result<PathBuf> {
    let mut map = format!("# 项目地图\n\n已索引 {} 个文件。\n", scan.files);
    if scan.truncated {
        map.push_str("索引达到资源上限，地图可能不完整。\n");
    }
    let mut facts = db.prepare(
        "SELECT path, line, body FROM map_evidence WHERE kind IN (?1, ?2)
        ORDER BY (instr(path, '/') > 0 AND kind = 0), priority, kind, path, line LIMIT 6",
    )?;
    for (title, first, second) in [
        ("项目做什么", MapKind::Purpose, MapKind::Purpose),
        ("入口候选", MapKind::Entry, MapKind::Run),
        ("构建命令", MapKind::Build, MapKind::Build),
        ("运行命令", MapKind::Run, MapKind::Run),
        ("测试命令", MapKind::Test, MapKind::Test),
    ] {
        map.push_str(&format!("\n## {title}\n\n"));
        let mut rows = facts.query(params![first as usize, second as usize])?;
        let mut found = false;
        while let Some(row) = rows.next()? {
            let path: String = row.get(0)?;
            let line: usize = row.get(1)?;
            let body: String = row.get(2)?;
            map.push_str(&format!("- `{}:{line}` {body}\n", redact_secrets(&path)));
            found = true;
        }
        if !found {
            map.push_str("未发现相关证据。\n");
        }
    }
    map.push_str("\n## 模块地图\n\n");
    for (name, count) in project_directories(db, 16)? {
        map.push_str(&format!(
            "- `{}` · {} 个文件\n",
            redact_secrets(&name),
            count
        ));
    }
    let mut representatives = db.prepare("SELECT path, start_line, name FROM (
        SELECT s.path, s.start_line, s.name,
            row_number() OVER (PARTITION BY f.directory ORDER BY s.path, s.start_line) AS position
        FROM symbols s JOIN files f ON f.path = s.path WHERE NOT f.is_test AND s.name NOT LIKE '匿名%'
    ) WHERE position = 1 ORDER BY path LIMIT 6")?;
    let mut rows = representatives.query([])?;
    while let Some(row) = rows.next()? {
        let path: String = row.get(0)?;
        let line: usize = row.get(1)?;
        let symbol: String = row.get(2)?;
        map.push_str(&format!(
            "- `{}:{line}` 代表符号 `{symbol}`\n",
            redact_secrets(&path)
        ));
    }
    let temporary = directory.join("project-map.md.tmp");
    let path = directory.join("project-map.md");
    fs::write(&temporary, map)?;
    fs::rename(temporary, &path)?;
    Ok(path)
}

fn finish_report(
    db: &Connection,
    root: &Path,
    directory: &Path,
    mut scan: Scan,
    start: Instant,
) -> Result<IndexReport> {
    let symbols = db.query_row("SELECT count(*) FROM symbols", [], |row| row.get(0))?;
    let map_path = write_project_map(db, directory, &scan)?;
    if scan.truncated {
        scan.warnings.push(
            "索引达到文件大小、文件数、累计字节、遍历条目或时间上限，索引可能不完整。".into(),
        );
    }
    let map_path = map_path.to_string_lossy();
    let map_path = if let Some(unc) = map_path.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else {
        map_path
            .strip_prefix(r"\\?\")
            .unwrap_or(&map_path)
            .to_owned()
    };
    Ok(IndexReport {
        project_id: root_id(root),
        files: scan.files,
        symbols,
        skipped: scan.skipped,
        truncated: scan.truncated,
        map_path,
        duration_ms: start.elapsed().as_millis(),
        warnings: scan.warnings,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn c_and_cpp_extract_functions_includes_calls_and_entries() -> Result<()> {
        let c=parse_syntax("main.c","#include \"math.h\"\nint add(int a, int b) { return a+b; }\nint main(void) { return add(1,2); }\n")?;
        assert!(c.symbols.iter().any(|s| s.name == "add" && s.function));
        assert!(c.symbols.iter().any(|s| s.name == "main" && s.function));
        assert_eq!(c.imports.len(), 1);
        assert!(c.calls.iter().any(|s| s.name == "add"));
        assert_eq!(c.entry_lines, vec![3]);
        let cpp=parse_syntax("sample.cpp","#include <vector>\nclass Counter { public: int value() const { return 1; } };\nint main() { Counter c; return c.value(); }\n")?;
        assert!(cpp
            .symbols
            .iter()
            .any(|s| s.name == "Counter" && !s.function));
        assert!(cpp.symbols.iter().any(|s| s.name == "value" && s.function));
        assert!(cpp.calls.iter().any(|s| s.name == "value"));
        assert_eq!(cpp.imports.len(), 1);
        Ok(())
    }

    fn fixture() -> (tempfile::TempDir, PathBuf, PathBuf) {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().join("project");
        fs::create_dir(&root).unwrap();
        let data = directory.path().join("storage");
        (directory, root, data)
    }

    fn write(root: &Path, relative: &str, text: impl AsRef<[u8]>) {
        let path = root.join(relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    fn open(root: &Path, storage: &Path) -> Connection {
        read_db(&canonical_root(root).unwrap(), storage)
            .unwrap()
            .unwrap()
    }

    fn paths(db: &Connection) -> Vec<String> {
        db.prepare("SELECT path FROM files ORDER BY path")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap()
    }

    fn count(db: &Connection, sql: &str) -> usize {
        db.query_row(sql, [], |row| row.get(0)).unwrap()
    }

    #[test]
    fn non_git_ignores_sensitive_files_and_extracts_index_evidence() {
        let (_temp, root, data) = fixture();
        write(&root, ".gitignore", "private.py\n");
        write(&root, ".ignore", "scratch.ts\n");
        write(&root, "private.py", "private\n");
        write(&root, "scratch.ts", "scratch\n");
        write(&root, "node_modules/thing.js", "const dep = true;\n");
        write(&root, ".tools/cache/huge.py", "def dependency(): return 0\n");
        write(&root, "secrets/internal.py", "hidden_value = True\n");
        write(&root, "source/weights.gguf", "model weights\n");
        write(&root, "source/binary.py", b"\0code");
        write(&root, "README.md", "# Example\n\n$ npm test\n");
        write(
            &root,
            "package.json",
            "{\n  \"scripts\": {\n    \"verify\": \"pytest\"\n  }\n}\n",
        );
        write(
            &root,
            "source/a.py",
            "from math import sqrt\n\ndef square_root(x):\n    return sqrt(x)\n",
        );
        write(
            &root,
            "source/view.tsx",
            "import React from 'react';\nexport const Panel = () => <div>{renderValue()}</div>;\n",
        );
        write(
            &root,
            "source/config.js",
            "const apiKey = 'sk-synthetic-placeholder';\n",
        );

        let report = index_project(&root, &data, &IndexLimits::default()).unwrap();
        assert_eq!(report.files, 5);
        assert!(!report.truncated);
        assert!(!root.join("project-map.md").exists());
        let db = open(&root, &data);
        assert_eq!(count(&db, "SELECT count(*) FROM imports"), 2);
        assert_eq!(
            count(
                &db,
                "SELECT count(*) FROM calls WHERE name IN ('sqrt', 'renderValue')"
            ),
            2
        );
        assert_eq!(
            count(
                &db,
                "SELECT count(*) FROM symbols WHERE name IN ('square_root', 'Panel')"
            ),
            2
        );
        assert_eq!(
            count(
                &db,
                "SELECT count(*) FROM chunks WHERE path='source/a.py' AND start_line=3"
            ),
            1
        );
        assert_eq!(
            count(
                &db,
                "SELECT count(*) FROM chunk_search WHERE chunk_search MATCH 'square_root'"
            ),
            1
        );
        assert_eq!(
            count(
                &db,
                "SELECT count(*) FROM chunks WHERE body LIKE '%sk-synthetic-placeholder%'"
            ),
            0
        );
        let map = fs::read_to_string(report.map_path).unwrap();
        assert!(map.contains("README.md:3") && map.contains("npm test"));
        assert!(map.contains("package.json:3") && map.contains("pytest"));
    }

    #[test]
    fn git_scan_includes_tracked_and_unignored_files() {
        let (_temp, root, data) = fixture();
        assert!(git_command(&root)
            .args(["init", "-q"])
            .status()
            .unwrap()
            .success());
        write(&root, "tracked.py", "def archived(): pass\n");
        assert!(git_command(&root)
            .args(["add", "--", "tracked.py"])
            .status()
            .unwrap()
            .success());
        write(&root, ".gitignore", "tracked.py\nignored.py\n");
        write(&root, "ignored.py", "def nope(): pass\n");
        write(&root, "new.ts", "export function recent() {}\n");

        let mut report = index_project(&root, &data, &IndexLimits::default()).unwrap();
        assert_eq!(report.files, 2);
        assert_eq!(paths(&open(&root, &data)), ["new.ts", "tracked.py"]);
        write(&root, "added.js", "const added = () => 2;\n");
        report = refresh_paths(
            &root,
            &data,
            &["ignored.py".into(), "added.js".into()],
            &IndexLimits::default(),
        )
        .unwrap();
        assert_eq!(report.files, 3);
        assert_eq!(
            paths(&open(&root, &data)),
            ["added.js", "new.ts", "tracked.py"]
        );
    }

    #[test]
    fn refresh_replaces_and_deletes_fts_rows_under_file_limit() {
        let (_temp, root, data) = fixture();
        let limits = IndexLimits {
            max_files: 1,
            ..IndexLimits::default()
        };
        write(&root, "before.py", "def old_name():\n    return 'before'\n");
        index_project(&root, &data, &limits).unwrap();
        write(&root, "before.py", "def new_name():\n    return 'after'\n");
        refresh_paths(&root, &data, &["before.py".into()], &limits).unwrap();
        let db = open(&root, &data);
        assert_eq!(
            count(
                &db,
                "SELECT count(*) FROM chunk_search WHERE chunk_search MATCH 'old_name'"
            ),
            0
        );
        assert_eq!(
            count(
                &db,
                "SELECT count(*) FROM chunk_search WHERE chunk_search MATCH 'new_name'"
            ),
            1
        );
        drop(db);

        fs::rename(root.join("before.py"), root.join("after.py")).unwrap();
        let report = refresh_paths(
            &root,
            &data,
            &["after.py".into(), "before.py".into()],
            &limits,
        )
        .unwrap();
        assert_eq!(report.files, 1);
        assert!(!report.truncated);
        assert_eq!(paths(&open(&root, &data)), ["after.py"]);
        fs::remove_file(root.join("after.py")).unwrap();
        let report = refresh_paths(&root, &data, &["after.py".into()], &limits).unwrap();
        assert_eq!(report.files, 0);
        assert_eq!(
            count(
                &open(&root, &data),
                "SELECT count(*) FROM chunk_search WHERE chunk_search MATCH 'new_name'"
            ),
            0
        );
    }

    #[test]
    fn traversal_reports_limits_and_refuses_storage_inside_target() {
        let (_temp, root, data) = fixture();
        write(&root, "a.py", "def a(): pass\n");
        write(&root, "b.py", "def b(): pass\n");
        let limits = IndexLimits {
            max_entries: 1,
            ..IndexLimits::default()
        };
        let report = index_project(&root, &data, &limits).unwrap();
        assert_eq!(report.files, 1);
        assert!(report.truncated);
        assert!(report
            .warnings
            .iter()
            .any(|warning| warning.contains("上限")));
        let timeout = IndexLimits {
            max_scan_time: Duration::ZERO,
            ..IndexLimits::default()
        };
        let report = index_project(&root, &data, &timeout).unwrap();
        assert_eq!(report.files, 0);
        assert!(report.truncated);
        assert!(index_project(&root, &root.join("write-here"), &limits).is_err());
        assert!(!root.join("write-here").exists());
    }

    #[test]
    fn directory_rename_and_changed_ignore_rules_refresh_descendants() {
        let (_temp, root, data) = fixture();
        let limits = IndexLimits::default();
        write(&root, "old_dir/one.py", "def one(): pass\n");
        index_project(&root, &data, &limits).unwrap();
        fs::rename(root.join("old_dir"), root.join("new_dir")).unwrap();
        refresh_paths(&root, &data, &["old_dir".into(), "new_dir".into()], &limits).unwrap();
        assert_eq!(paths(&open(&root, &data)), ["new_dir/one.py"]);
        write(&root, ".ignore", "new_dir/\n");
        refresh_paths(&root, &data, &[".ignore".into()], &limits).unwrap();
        assert!(paths(&open(&root, &data)).is_empty());
    }

    #[test]
    fn map_groups_purpose_entry_and_commands_with_line_evidence() {
        let (_temp, root, data) = fixture();
        write(
            &root,
            "README.md",
            concat!(
                "# 工作台\n\n",
                "这个项目把传感器日记整理成可检索的报告。\n\n",
                "双击 `运行主程序.bat` 打开项目。\n\n",
                "```powershell\nC:\\Python314\\python.exe src\\app.py\n```\n",
            ),
        );
        write(&root, "package.json", "{\n  \"main\": \"dist/index.js\",\n  \"scripts\": {\n    \"build\": \"tsc\",\n    \"test\": \"vitest run\",\n    \"start\": \"node dist/index.js\"\n  }\n}\n");
        write(
            &root,
            "requirements.txt",
            "# requirements comment\n".repeat(90),
        );
        write(
            &root,
            "src/app.py",
            "def main():\n    return 'ready'\n\nif __name__ == '__main__':\n    main()\n",
        );
        let report = index_project(&root, &data, &IndexLimits::default()).unwrap();
        let map = fs::read_to_string(report.map_path).unwrap();
        for excerpt in [
            "## 项目做什么",
            "`README.md:1` 工作台",
            "`README.md:3` 这个项目把传感器日记整理成可检索的报告。",
            "## 入口候选",
            "`src/app.py:4` if __name__ == '__main__':",
            "`package.json:2` main =",
            "## 构建命令",
            "`package.json:4` scripts.build = tsc",
            "## 运行命令",
            "`package.json:6` scripts.start = node dist/index.js",
            "运行主程序.bat",
            "`README.md:8` C:\\Python314\\python.exe",
            "## 测试命令",
            "`package.json:5` scripts.test = vitest run",
            "`src/app.py:1` 代表符号 `main`",
        ] {
            assert!(map.contains(excerpt), "地图遗漏 {excerpt}\n{map}");
        }
        assert!(!map.contains("requirements comment"));
        assert!(map.lines().count() <= 80);
    }

    #[test]
    fn upgrades_legacy_map_evidence_without_losing_file_or_fts_rows() {
        let (_temp, root, data) = fixture();
        let limits = IndexLimits::default();
        write(
            &root,
            "README.md",
            "# Example\n\nA small sensor report reader.\n",
        );
        index_project(&root, &data, &limits).unwrap();
        let directory = project_dir(&canonical_root(&root).unwrap(), &data).unwrap();
        let db = write_db(&directory).unwrap();
        db.execute_batch("DROP TABLE map_evidence;
            CREATE TABLE map_evidence (path TEXT NOT NULL, line INTEGER NOT NULL, body TEXT NOT NULL,
                PRIMARY KEY(path, line));
            INSERT INTO map_evidence VALUES ('README.md', 1, '# Example');").unwrap();
        drop(db);

        let read = open(&root, &data);
        assert_eq!(map_evidence(&read, 1).unwrap()[0].1, 1);
        drop(read);
        let upgraded = write_db(&directory).unwrap();
        assert!(has_map_kinds(&upgraded).unwrap());
        assert_eq!(paths(&upgraded), ["README.md"]);
        assert_eq!(
            count(
                &upgraded,
                "SELECT count(*) FROM chunk_search WHERE chunk_search MATCH 'sensor'"
            ),
            1
        );
        drop(upgraded);

        let report = index_project(&root, &data, &limits).unwrap();
        let map = fs::read_to_string(report.map_path).unwrap();
        assert!(map.contains("`README.md:3` A small sensor report reader."));
    }

    #[test]
    fn explicit_selection_allows_common_source_directories_and_keeps_sensitive_paths_blocked() {
        let (_temp, root, data) = fixture();
        let root = canonical_root(&root).unwrap();
        // 显式选择要能读到 data/models/build/out/vendor 里的源码，以及名字像凭据的源码文件。
        for path in [
            "src/data/loader.py",
            "app/models/user.py",
            "src/build/step.py",
            "src/out/report.py",
            "src/vendor/x.py",
            "secrets.py",
            "credentials.ts",
            "private_key.py",
            "service_account.py",
        ] {
            write(&root, path, "def ok(): return 1\n");
            assert!(project_file(&root, path).is_ok(), "{path} 应可显式读取");
        }
        for path in [
            ".env",
            ".env.local",
            "secrets/key.pem",
            "credentials",
            "id_rsa",
            "id_ed25519.pub",
            ".git/config",
            ".ssh/config",
            "private_keys/account.txt",
            "cert.pem",
            "api.key",
            "vault.kdbx",
        ] {
            assert!(project_file(&root, path).is_err(), "{path} 应被拒绝");
        }
        // 索引扫描仍沿用范围更宽的排除规则，不因显式选择放宽。
        write(&root, "src/main.py", "def main(): return 0\n");
        let report = index_project(&root, &data, &IndexLimits::default()).unwrap();
        assert_eq!(report.files, 1);
        assert_eq!(paths(&open(&root, &data)), ["src/main.py"]);
    }

    #[test]
    fn chunks_end_at_the_last_logical_line() {
        let (_temp, root, data) = fixture();
        let functions = 60;
        let text = (1..=functions)
            .map(|i| format!("def f{i}():\n    return {i}\n"))
            .collect::<String>();
        write(&root, "many.py", &text);
        write(&root, "short.py", "def only():\n    return 1\n");
        index_project(&root, &data, &IndexLimits::default()).unwrap();
        let db = open(&root, &data);
        for (path, expected_lines) in [("many.py", functions * 2), ("short.py", 2)] {
            let mut stmt = db
                .prepare(
                    "SELECT start_line, end_line, body FROM chunks WHERE path = ?1 ORDER BY start_line",
                )
                .unwrap();
            let chunks: Vec<(usize, usize, String)> = stmt
                .query_map([path], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
                .unwrap()
                .collect::<rusqlite::Result<_>>()
                .unwrap();
            assert!(!chunks.is_empty(), "{path}");
            assert_eq!(chunks.last().unwrap().1, expected_lines, "{path}");
            for (start, end, body) in chunks {
                assert_eq!(
                    body.lines().count(),
                    end - start + 1,
                    "{path}:{start}-{end}"
                );
            }
        }
        assert_eq!(text.lines().count(), functions * 2);
    }
}
