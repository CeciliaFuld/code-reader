use anyhow::{bail, Context, Result};
use std::path::{Path, PathBuf};

pub fn open_manager(data_dir: &Path, executable: Option<&str>) -> Result<()> {
    #[cfg(windows)]
    use std::os::windows::process::CommandExt;

    let executable = if let Some(path) = executable.filter(|path| !path.trim().is_empty()) {
        let path = PathBuf::from(path);
        if !path.is_absolute() {
            bail!("codeReader.managerPath 需要绝对路径");
        }
        path
    } else {
        let backend = std::env::current_exe()?;
        let bin = backend.parent().context("找不到本地后台所在目录")?;
        [
            bin.join("code-reader-manager.exe"),
            bin.join("..").join("code-reader-manager.exe"),
        ]
        .into_iter()
        .find(|path| path.is_file())
        .context("找不到 Code Reader 管理器，请安装管理器或设置 codeReader.managerPath")?
    };
    let mut command = std::process::Command::new(executable);
    command
        .arg("--data-dir")
        .arg(data_dir)
        .arg("--backend")
        .arg(std::env::current_exe()?)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    #[cfg(windows)]
    command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    command.spawn().context("无法启动 Code Reader 管理器")?;
    Ok(())
}

#[cfg(windows)]
pub mod pipe {
    use anyhow::{bail, ensure, Context, Result};
    use serde_json::Value;
    use sha2::{Digest, Sha256};
    use std::{
        ffi::c_void, io, os::windows::io::AsRawHandle, path::Path, ptr::null_mut, time::Duration,
    };
    use tokio::{
        io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
        net::windows::named_pipe::{
            ClientOptions, NamedPipeClient, NamedPipeServer, ServerOptions,
        },
        time::{sleep, timeout, Instant},
    };
    use tokio_util::sync::CancellationToken;
    use windows_sys::Win32::{
        Foundation::{
            CloseHandle, LocalFree, ERROR_ACCESS_DENIED, ERROR_BROKEN_PIPE, ERROR_FILE_NOT_FOUND,
            ERROR_NO_DATA, ERROR_PIPE_BUSY,
        },
        Security::{
            Authorization::{
                ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
                GetSecurityInfo, SDDL_REVISION_1, SE_KERNEL_OBJECT,
            },
            GetTokenInformation, TokenUser, OWNER_SECURITY_INFORMATION, PSID, SECURITY_ATTRIBUTES,
            TOKEN_QUERY, TOKEN_USER,
        },
        System::Threading::{GetCurrentProcess, OpenProcessToken},
    };

    struct LocalAllocation(*mut c_void);
    impl Drop for LocalAllocation {
        fn drop(&mut self) {
            unsafe { LocalFree(self.0) };
        }
    }

    fn disconnected(error: &io::Error) -> bool {
        matches!(
            error.raw_os_error(),
            Some(code) if code == ERROR_NO_DATA as i32 || code == ERROR_BROKEN_PIPE as i32
        )
    }

    fn sid_text(sid: PSID) -> io::Result<String> {
        let mut text = null_mut();
        if unsafe { ConvertSidToStringSidW(sid, &mut text) } == 0 {
            return Err(io::Error::last_os_error());
        }
        let _allocation = LocalAllocation(text.cast());
        // Windows 返回以 NUL 终止的 SID 字符串，并由上面的所有者负责释放。
        let len = (0..).find(|&i| unsafe { *text.add(i) } == 0).unwrap();
        Ok(String::from_utf16_lossy(unsafe {
            std::slice::from_raw_parts(text, len)
        }))
    }

    fn current_user_sid() -> io::Result<String> {
        let mut token = null_mut();
        if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
            return Err(io::Error::last_os_error());
        }
        let mut size = 0;
        // TOKEN_USER 首部需要按指针对齐，SID 字节紧随其后。
        unsafe { GetTokenInformation(token, TokenUser, null_mut(), 0, &mut size) };
        let mut buffer = vec![0usize; (size as usize).div_ceil(std::mem::size_of::<usize>())];
        let ok = unsafe {
            GetTokenInformation(
                token,
                TokenUser,
                buffer.as_mut_ptr().cast(),
                size,
                &mut size,
            )
        };
        let result = if ok == 0 {
            Err(io::Error::last_os_error())
        } else {
            let user = unsafe { &*buffer.as_ptr().cast::<TOKEN_USER>() };
            sid_text(user.User.Sid)
        };
        unsafe { CloseHandle(token) };
        result
    }

    pub struct Endpoint {
        name: String,
        user_sid: String,
    }

    pub enum Start {
        Server(Endpoint, NamedPipeServer),
        Attach(Value),
    }

    impl Endpoint {
        fn new(dir: &Path) -> Result<Self> {
            let user_sid = current_user_sid().context("读取当前 Windows 用户失败")?;
            let mut hash = Sha256::new();
            // canonicalize 消除符号链接和相对路径，还原磁盘上的真实路径。
            hash.update(dir.as_os_str().as_encoded_bytes());
            hash.update([0]);
            hash.update(user_sid.as_bytes());
            let name = format!(r"\\.\pipe\CodeReader-v1-{:x}", hash.finalize());
            Ok(Self { name, user_sid })
        }

        fn listen(&self, first: bool) -> io::Result<NamedPipeServer> {
            // 明确指定所有者，允许客户端校验同一用户，并禁止继承更宽的 DACL。
            let sddl: Vec<u16> = format!(
                "O:{}D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;{})",
                self.user_sid, self.user_sid
            )
            .encode_utf16()
            .chain([0])
            .collect();
            let mut descriptor = null_mut();
            if unsafe {
                ConvertStringSecurityDescriptorToSecurityDescriptorW(
                    sddl.as_ptr(),
                    SDDL_REVISION_1,
                    &mut descriptor,
                    null_mut(),
                )
            } == 0
            {
                return Err(io::Error::last_os_error());
            }
            let _descriptor = LocalAllocation(descriptor);
            let mut attributes = SECURITY_ATTRIBUTES {
                nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
                lpSecurityDescriptor: descriptor,
                bInheritHandle: 0,
            };
            // 描述符在创建调用期间有效，句柄不会由子进程继承。
            unsafe {
                ServerOptions::new()
                    .first_pipe_instance(first)
                    .reject_remote_clients(true)
                    .create_with_security_attributes_raw(
                        &self.name,
                        std::ptr::from_mut(&mut attributes).cast(),
                    )
            }
        }

        fn verify(&self, client: &NamedPipeClient) -> Result<()> {
            let mut owner = null_mut();
            let mut descriptor = null_mut();
            let code = unsafe {
                GetSecurityInfo(
                    client.as_raw_handle(),
                    SE_KERNEL_OBJECT,
                    OWNER_SECURITY_INFORMATION,
                    &mut owner,
                    null_mut(),
                    null_mut(),
                    null_mut(),
                    &mut descriptor,
                )
            };
            if code != 0 {
                return Err(io::Error::from_raw_os_error(code as i32))
                    .context("无法验证共享后台管道所有者");
            }
            let _descriptor = LocalAllocation(descriptor);
            ensure!(
                !owner.is_null() && sid_text(owner)? == self.user_sid,
                "共享后台管道不属于当前 Windows 用户"
            );
            Ok(())
        }

        pub async fn serve(
            self,
            mut pipe: NamedPipeServer,
            stop: CancellationToken,
            mut startup: impl FnMut() -> Option<Value>,
        ) -> Result<()> {
            loop {
                let accepted = tokio::select! {
                    _ = stop.cancelled() => return Ok(()),
                    accepted = pipe.connect() => accepted,
                };
                if let Err(error) = accepted {
                    if disconnected(&error) {
                        pipe = self.listen(false)?;
                        continue;
                    }
                    return Err(error).context("无法接受新的共享后台连接");
                }
                let mut client = std::mem::replace(&mut pipe, self.listen(false)?);
                if let Some(value) = startup() {
                    let line = format!("{value}\n");
                    // 回执保证客户端已经读取，避免管道关闭时丢弃尚未读取的缓冲区。
                    let _ = timeout(Duration::from_secs(1), async {
                        client.write_all(line.as_bytes()).await?;
                        client.read_u8().await
                    })
                    .await;
                }
            }
        }
    }

    pub async fn start(dir: &Path) -> Result<Start> {
        let endpoint = Endpoint::new(dir)?;
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            match endpoint.listen(true) {
                Ok(server) => return Ok(Start::Server(endpoint, server)),
                Err(error) if error.raw_os_error() == Some(ERROR_ACCESS_DENIED as i32) => {}
                Err(error) => return Err(error).context("无法启动共享后台管道"),
            }
            match ClientOptions::new().open(&endpoint.name) {
                Ok(mut client) => {
                    endpoint.verify(&client)?;
                    let mut line = String::new();
                    let read = timeout(deadline.saturating_duration_since(Instant::now()), async {
                        BufReader::new(&mut client)
                            .take(4096)
                            .read_line(&mut line)
                            .await
                    })
                    .await
                    .context("等待现有共享后台启动超时")?;
                    match read {
                        Ok(0) => {} // 后台可能恰好正在闲退，可重新争取首实例。
                        Ok(_) => {
                            let value: Value =
                                serde_json::from_str(&line).context("无法取得共享后台连接")?;
                            ensure!(
                                value["protocol"] == 1 && value["shared"] == true,
                                "共享后台协议版本不兼容"
                            );
                            client.write_all(&[1]).await?;
                            return Ok(Start::Attach(value));
                        }
                        Err(error) if disconnected(&error) => {}
                        Err(error) => return Err(error).context("无法读取共享后台启动信息"),
                    }
                }
                Err(error)
                    if matches!(
                        error.raw_os_error(),
                        Some(code) if code == ERROR_PIPE_BUSY as i32 || code == ERROR_FILE_NOT_FOUND as i32
                    ) => {}
                Err(error) => return Err(error).context("无法连接共享后台管道"),
            }
            if Instant::now() >= deadline {
                bail!("等待现有共享后台退出或接受连接超时");
            }
            sleep(Duration::from_millis(30)).await;
        }
    }
}
