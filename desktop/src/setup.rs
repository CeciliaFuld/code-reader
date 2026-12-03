use anyhow::{bail, ensure, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    env, fs,
    io::ErrorKind,
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::{process::Command, time::timeout};

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Bootstrap {
    pub data_dir: Option<PathBuf>,
    pub backend_path: Option<PathBuf>,
    pub manager_path: Option<PathBuf>,
}

pub fn home() -> Result<PathBuf> {
    Ok(
        PathBuf::from(env::var_os("LOCALAPPDATA").context("找不到 Windows 本地应用数据目录")?)
            .join("CodeReader"),
    )
}

impl Bootstrap {
    pub fn load() -> Result<Self> {
        match fs::read(home()?.join("bootstrap.json")) {
            Ok(bytes) => {
                serde_json::from_slice(&bytes).context("Code Reader 的 bootstrap.json 无效")
            }
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(Self::default()),
            Err(error) => Err(error).context("无法读取 Code Reader 路径设置"),
        }
    }

    pub fn save(&self) -> Result<()> {
        let home = home()?;
        fs::create_dir_all(&home)?;
        let temporary = home.join(format!("bootstrap-{}.tmp", uuid::Uuid::new_v4()));
        fs::write(&temporary, serde_json::to_vec_pretty(self)?)?;
        if let Err(error) = fs::rename(&temporary, home.join("bootstrap.json")) {
            let _ = fs::remove_file(&temporary);
            return Err(error).context("无法保存 Code Reader 路径设置");
        }
        Ok(())
    }
}

fn code_data() -> Option<PathBuf> {
    env::var_os("APPDATA")
        .map(PathBuf::from)
        .map(|dir| dir.join("Code"))
}

pub fn legacy_dirs() -> Vec<PathBuf> {
    let Some(user) = code_data().map(|dir| dir.join("User")) else {
        return Vec::new();
    };
    let mut profiles = vec![user.clone()];
    if let Ok(entries) = fs::read_dir(user.join("profiles")) {
        profiles.extend(entries.filter_map(Result::ok).map(|entry| entry.path()));
    }
    profiles
        .into_iter()
        .map(|dir| {
            dir.join("globalStorage")
                .join("code-reader-local.code-reader")
                .join("backend")
        })
        .filter(|dir| dir.join("sessions.sqlite").is_file())
        .collect()
}

pub fn vscode_profiles() -> Vec<String> {
    let mut profiles = vec!["Default".to_owned()];
    let Some(data) = code_data() else {
        return profiles;
    };
    // VS Code 持久化配置文件的显示名称。只展示已记录的 profile，避免安装命令隐式新建。
    for file in [
        data.join("storage.json"),
        data.join("User").join("globalStorage").join("storage.json"),
    ] {
        if let Ok(bytes) = fs::read(file) {
            if let Ok(value) = serde_json::from_slice::<Value>(&bytes) {
                if let Some(entries) = value["userDataProfiles"].as_array() {
                    for name in entries.iter().filter_map(|entry| entry["name"].as_str()) {
                        if !name.is_empty() && !profiles.iter().any(|profile| profile == name) {
                            profiles.push(name.to_owned());
                        }
                    }
                }
            }
        }
    }
    profiles
}

pub fn vscode_path() -> Option<PathBuf> {
    let candidates = [
        env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .map(|p| p.join("Programs")),
        env::var_os("ProgramFiles").map(PathBuf::from),
        env::var_os("ProgramFiles(x86)").map(PathBuf::from),
    ];
    let installed = candidates
        .into_iter()
        .flatten()
        .map(|dir| dir.join("Microsoft VS Code"));
    let path = env::var_os("PATH").unwrap_or_default();
    let path_roots = env::split_paths(&path)
        .filter(|dir| dir.is_absolute())
        .flat_map(|dir| {
            // 官方 Windows 安装把 bin/code.cmd 加进 PATH，Code.exe 在上一层。
            let parent = dir
                .file_name()
                .is_some_and(|name| name.eq_ignore_ascii_case("bin"))
                .then(|| dir.parent().map(Path::to_path_buf))
                .flatten();
            [Some(dir), parent].into_iter().flatten()
        });
    installed
        .chain(path_roots)
        .map(|dir| dir.join("Code.exe"))
        .find(|path| vscode_cli(path).is_ok())
}

pub fn vscode_cli(code: &Path) -> Result<Command> {
    validate_file(code, "exe")?;
    ensure!(
        code.file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.eq_ignore_ascii_case("Code.exe")),
        "请选择 Visual Studio Code 的 Code.exe"
    );
    let cli = code
        .parent()
        .context("找不到 VS Code 安装目录")?
        .join("resources")
        .join("app")
        .join("out")
        .join("cli.js");
    ensure!(cli.is_file(), "此 Code.exe 旁找不到 VS Code 的命令行入口");
    let mut command = Command::new(code);
    command
        .env("ELECTRON_RUN_AS_NODE", "1")
        .env_remove("VSCODE_DEV")
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .arg(cli)
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    Ok(command)
}

pub async fn code_version(code: &Path) -> Result<String> {
    let mut command = vscode_cli(code)?;
    let output = timeout(Duration::from_secs(8), command.arg("--version").output())
        .await
        .context("等待 VS Code 版本响应超时")??;
    ensure!(output.status.success(), "无法读取 VS Code 版本");
    let stdout = String::from_utf8_lossy(&output.stdout);
    Ok(stdout
        .lines()
        .next()
        .context("VS Code 未返回版本")?
        .trim()
        .to_owned())
}

pub async fn install(code: &Path, vsix: &Path, profile: &str) -> Result<String> {
    ensure!(
        vscode_profiles().iter().any(|name| name == profile),
        "VS Code 的所选配置文件已发生变化，请重新检查"
    );
    validate_file(vsix, "vsix")?;
    let mut command = vscode_cli(code)?;
    // 同一版本号的本地构建也要替换指定配置文件中的旧副本。
    command.arg("--install-extension").arg(vsix).arg("--force");
    // 省略 --profile 指向默认配置，避免某些本地化版本将 Default 当作新名称。
    if profile != "Default" {
        command.arg("--profile").arg(profile);
    }
    let output = timeout(Duration::from_secs(90), command.output())
        .await
        .context("等待 VS Code 完成安装超时")??;
    let detail = String::from_utf8_lossy(if output.status.success() {
        &output.stdout
    } else {
        &output.stderr
    });
    let detail = detail.trim().chars().take(1200).collect::<String>();
    if !output.status.success() {
        bail!("安装命令返回 {} {detail}", output.status);
    }
    Ok(detail)
}

pub fn qoder() -> Option<PathBuf> {
    let path = env::var_os("PATH")?;
    env::split_paths(&path)
        .filter(|dir| dir.is_absolute())
        .flat_map(|dir| {
            [
                "qodercli.exe",
                "qoderclicn.exe",
                "qodercli.cmd",
                "qoderclicn.cmd",
            ]
            .map(|name| dir.join(name))
        })
        .find(|path| path.is_absolute() && path.is_file())
}

pub fn validate_file(path: &Path, extension: &str) -> Result<()> {
    ensure!(
        path.is_absolute()
            && path.is_file()
            && path
                .extension()
                .and_then(|part| part.to_str())
                .is_some_and(|part| part.eq_ignore_ascii_case(extension)),
        "请选择有效的 .{extension} 文件"
    );
    Ok(())
}

pub fn nearby(resource_dir: Option<&Path>, filename: &str) -> Option<PathBuf> {
    let executable = env::current_exe().ok()?;
    let dir = executable.parent()?;
    resource_dir
        .into_iter()
        .map(Path::to_path_buf)
        .chain([dir.to_owned(), dir.join("resources")])
        .map(|dir| dir.join(filename))
        .find(|file| file.is_file())
}
