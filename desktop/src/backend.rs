use anyhow::{bail, ensure, Context, Result};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{path::Path, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, BufReader},
    net::TcpStream,
    process::Command,
    time::timeout,
};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{client::IntoClientRequest, http::header::AUTHORIZATION, Message},
    MaybeTlsStream, WebSocketStream,
};

pub struct Connection(WebSocketStream<MaybeTlsStream<TcpStream>>);

#[derive(Deserialize)]
struct Startup {
    protocol: u8,
    port: u16,
    token: String,
    shared: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Pair {
    session_token: String,
}

const CREATE_NO_WINDOW: u32 = 0x08000000;

impl Connection {
    pub async fn open(executable: &Path, data_dir: &Path) -> Result<Self> {
        let mut command = Command::new(executable);
        command
            .arg("--shared")
            .arg("--data-dir")
            .arg(data_dir)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(windows)]
        command.creation_flags(CREATE_NO_WINDOW);
        let mut child = command
            .spawn()
            .context("无法启动 Code Reader 本地后台，请检查后台文件路径")?;
        let stdout = child.stdout.take().context("后台没有返回启动信息")?;
        let mut line = String::new();
        timeout(
            Duration::from_secs(8),
            BufReader::new(stdout).take(4096).read_line(&mut line),
        )
        .await
        .context("等待本地后台启动超时")??;
        // 退出的可能只是配对进程，关闭管理器仅由 WS 结束此客户端。
        let startup: Startup = serde_json::from_str(&line)
            .map_err(|_| anyhow::anyhow!("本地后台未返回有效启动信息，请检查数据目录和后台版本"))?;
        ensure!(
            startup.shared && startup.protocol == 1 && startup.port > 0,
            "本地后台版本不支持共享连接"
        );
        ensure!(valid_token(&startup.token), "本地后台启动令牌无效");
        let authority = format!("127.0.0.1:{}", startup.port);
        let pair = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(5))
            .build()?
            .post(format!("http://{authority}/pair"))
            .bearer_auth(startup.token)
            .send()
            .await
            .context("本地后台配对失败")?
            .error_for_status()
            .context("本地后台拒绝配对")?
            .json::<Pair>()
            .await
            .context("本地后台配对响应无效")?;
        ensure!(valid_token(&pair.session_token), "本地后台会话令牌无效");
        let mut request = format!("ws://{authority}/ws").into_client_request()?;
        request.headers_mut().insert(
            AUTHORIZATION,
            format!("Bearer {}", pair.session_token).parse()?,
        );
        let (socket, _) = timeout(Duration::from_secs(5), connect_async(request))
            .await
            .context("等待本地后台连接超时")?
            .context("无法连接本地后台")?;
        Ok(Self(socket))
    }

    pub async fn call(&mut self, method: &str, params: Value) -> Result<Value> {
        let id = self.send(method, params).await?;
        loop {
            let reply = self.receive().await?;
            if reply["id"] == id {
                match reply["type"].as_str() {
                    Some("result" | "done") => return Ok(reply["data"].clone()),
                    Some("error") => return Ok(json!({"_error":reply["data"]["message"]})),
                    _ => {}
                }
            }
        }
    }

    pub async fn send(&mut self, method: &str, params: Value) -> Result<String> {
        let id = uuid::Uuid::new_v4().to_string();
        self.0
            .send(Message::Text(
                json!({"id": id, "method": method, "params": params})
                    .to_string()
                    .into(),
            ))
            .await?;
        Ok(id)
    }

    pub async fn receive(&mut self) -> Result<Value> {
        while let Some(frame) = self.0.next().await {
            match frame? {
                Message::Text(raw) => {
                    return serde_json::from_str(&raw).context("本地后台响应格式无效");
                }
                Message::Ping(_) => self.0.flush().await?,
                Message::Close(_) => break,
                _ => {}
            }
        }
        bail!("本地后台连接已关闭，请重新操作")
    }
}

pub fn result(value: Value) -> Result<Value> {
    if let Some(message) = value.get("_error") {
        bail!("{}", message.as_str().unwrap_or("本地后台请求失败"));
    }
    Ok(value)
}

fn valid_token(token: &str) -> bool {
    (16..=256).contains(&token.len())
        && token
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_.~-".contains(&byte))
}
