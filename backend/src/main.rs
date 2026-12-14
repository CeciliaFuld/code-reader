mod app;
mod conversations;
mod memory;
mod migration;
mod project;
mod runtime;
mod sessions;

use anyhow::{bail, Context, Result};
use axum::{
    extract::{State, WebSocketUpgrade},
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    routing::{get, post},
    Json, Router,
};
use serde_json::json;
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tokio::{net::TcpListener, sync::Notify, time::Instant};
use tokio_util::sync::CancellationToken;

#[derive(Clone)]
struct ServerState {
    app: Arc<app::App>,
    pairing_token: String,
    session_token: String,
    paired: Arc<AtomicBool>,
    connected: Arc<AtomicBool>,
    shutdown: CancellationToken,
    port: u16,
    shared: Option<Arc<Shared>>,
}

const IDLE: Duration = Duration::from_secs(30);
const TICKET_TTL: Duration = Duration::from_secs(12);

#[derive(Clone, Copy, PartialEq)]
enum Stage {
    Pair,
    Socket,
}

struct Shared {
    state: Mutex<SharedState>,
    changed: Notify,
}

struct SharedState {
    tickets: HashMap<String, (Stage, Instant)>,
    clients: usize,
    idle_since: Instant,
    accepting: bool,
}

struct Lease(Arc<Shared>);

impl Drop for Lease {
    fn drop(&mut self) {
        let mut state = self.0.state.lock().unwrap();
        state.clients -= 1;
        if state.clients == 0 {
            state.idle_since = Instant::now();
        }
        self.0.changed.notify_one();
    }
}

fn secret() -> String {
    format!("{}{}", uuid::Uuid::new_v4(), uuid::Uuid::new_v4())
}

impl SharedState {
    fn issue(&mut self, stage: Stage, now: Instant) -> String {
        let token = secret();
        self.tickets
            .insert(token.clone(), (stage, now + TICKET_TTL));
        self.idle_since = now;
        token
    }

    fn consume(&mut self, token: &str, stage: Stage, now: Instant) -> bool {
        if !self.accepting
            || !self
                .tickets
                .get(token)
                .is_some_and(|(kind, until)| *kind == stage && *until > now)
        {
            return false;
        }
        self.tickets.remove(token);
        true
    }
}

impl Shared {
    fn new() -> Self {
        Self {
            state: Mutex::new(SharedState {
                tickets: HashMap::new(),
                clients: 0,
                idle_since: Instant::now(),
                accepting: true,
            }),
            changed: Notify::new(),
        }
    }

    fn startup(&self, port: u16) -> Option<serde_json::Value> {
        let mut state = self.state.lock().unwrap();
        let now = Instant::now();
        state.tickets.retain(|_, (_, expires)| *expires > now);
        if !state.accepting || state.tickets.len() >= 64 {
            return None;
        }
        let token = state.issue(Stage::Pair, now);
        self.changed.notify_one();
        Some(json!({"protocol":1,"port":port,"token":token,"shared":true}))
    }

    fn pair(&self, token: &str) -> Option<String> {
        let mut state = self.state.lock().unwrap();
        let now = Instant::now();
        if !state.consume(token, Stage::Pair, now) {
            return None;
        }
        let token = state.issue(Stage::Socket, now);
        self.changed.notify_one();
        Some(token)
    }

    fn connect(self: &Arc<Self>, token: &str) -> Option<Lease> {
        let mut state = self.state.lock().unwrap();
        if state.clients >= 32 || !state.consume(token, Stage::Socket, Instant::now()) {
            return None;
        }
        state.clients += 1;
        self.changed.notify_one();
        Some(Lease(self.clone()))
    }

    async fn wait_until_idle(&self, app: &app::App) {
        loop {
            let changed = self.changed.notified();
            let delay = {
                let mut state = self.state.lock().unwrap();
                (state.clients == 0).then(|| {
                    let now = Instant::now();
                    let until = state.idle_since + IDLE;
                    if until > now {
                        return until - now;
                    }
                    if app.busy() {
                        return Duration::from_secs(1);
                    }
                    // 锁内关闭配对，避免空闲退出与新连接同时成功。
                    state.accepting = false;
                    Duration::ZERO
                })
            };
            match delay {
                Some(d) if d.is_zero() => return,
                Some(d) => tokio::select! {
                    _ = tokio::time::sleep(d) => {},
                    _ = changed => {},
                },
                None => changed.await,
            }
        }
    }
}

fn bearer(headers: &HeaderMap, port: u16) -> Option<&str> {
    // 扩展宿主使用原生HTTP/WS；浏览器来源一律拒绝，避免网页跨站请求本机服务。
    if headers.contains_key("origin")
        || headers.get("host").and_then(|v| v.to_str().ok())
            != Some(format!("127.0.0.1:{port}").as_str())
    {
        return None;
    }
    headers
        .get("authorization")?
        .to_str()
        .ok()?
        .strip_prefix("Bearer ")
}

fn authorized(headers: &HeaderMap, secret: &str, port: u16) -> bool {
    bearer(headers, port) == Some(secret)
}

async fn pair(State(s): State<ServerState>, headers: HeaderMap) -> impl IntoResponse {
    if let Some(shared) = s.shared {
        let session = bearer(&headers, s.port).and_then(|token| shared.pair(token));
        return match session {
            Some(token) => (StatusCode::OK, Json(json!({"sessionToken": token}))),
            None => (
                StatusCode::UNAUTHORIZED,
                Json(json!({"error":"invalid or consumed pairing token"})),
            ),
        };
    }
    if !authorized(&headers, &s.pairing_token, s.port) || s.paired.swap(true, Ordering::SeqCst) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({"error":"invalid or consumed pairing token"})),
        );
    }
    (
        StatusCode::OK,
        Json(json!({"sessionToken":s.session_token})),
    )
}

async fn websocket(
    State(s): State<ServerState>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> impl IntoResponse {
    if let Some(shared) = &s.shared {
        let Some(lease) = bearer(&headers, s.port).and_then(|token| shared.connect(token)) else {
            return StatusCode::UNAUTHORIZED.into_response();
        };
        return ws
            .max_message_size(2 * 1024 * 1024)
            .max_frame_size(2 * 1024 * 1024)
            .on_upgrade(move |socket| async move {
                let _lease = lease;
                s.app.serve(socket, s.shutdown.child_token()).await;
            });
    }
    if !s.paired.load(Ordering::SeqCst) || !authorized(&headers, &s.session_token, s.port) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    if s.connected.swap(true, Ordering::SeqCst) {
        return StatusCode::CONFLICT.into_response();
    }
    let connection_flag = s.connected.clone();
    ws.max_message_size(2 * 1024 * 1024)
        .max_frame_size(2 * 1024 * 1024)
        .on_failed_upgrade(move |_| {
            connection_flag.store(false, Ordering::SeqCst);
        })
        .on_upgrade(move |socket| async move {
            s.app.clone().serve(socket, s.shutdown.clone()).await;
            s.connected.store(false, Ordering::SeqCst);
        })
}

#[tokio::main(worker_threads = 2)]
async fn main() -> Result<()> {
    let args: Vec<_> = std::env::args().collect();
    if args.iter().any(|a| a == "--version") {
        println!("code-reader-backend {}", env!("CARGO_PKG_VERSION"));
        return Ok(());
    }
    if args.iter().any(|a| a == "--usage-worker") {
        use std::io::Read;
        let i = args
            .iter()
            .position(|a| a == "--work-dir")
            .context("额度工作进程缺少目录")?;
        let directory = PathBuf::from(args.get(i + 1).context("额度工作目录为空")?);
        let mut input = String::new();
        std::io::stdin()
            .take(1024 * 1024 + 1)
            .read_to_string(&mut input)?;
        if input.len() > 1024 * 1024 {
            bail!("额度工作进程配置过大");
        }
        let config = serde_json::from_str(&input).context("额度工作进程配置无效")?;
        let reading = code_reader_backend::providers::read_usage_worker(&config, &directory)?;
        println!("{}", serde_json::to_string(&reading)?);
        return Ok(());
    }
    let Some(i) = args.iter().position(|a| a == "--data-dir") else {
        bail!("需要 --data-dir <应用数据目录>");
    };
    let dir = PathBuf::from(args.get(i + 1).context("缺少数据目录")?);
    let shared = args.iter().any(|a| a == "--shared");
    #[cfg(not(windows))]
    anyhow::ensure!(!shared, "共享后台目前仅支持 Windows");
    #[cfg(windows)]
    let (dir, pipe) = if shared {
        std::fs::create_dir_all(&dir).context("创建共享应用数据目录失败")?;
        let dir = std::fs::canonicalize(&dir).context("读取共享应用数据目录失败")?;
        match runtime::pipe::start(&dir).await? {
            runtime::pipe::Start::Attach(handshake) => {
                print_startup(&handshake)?;
                return Ok(());
            }
            runtime::pipe::Start::Server(endpoint, server) => (dir, Some((endpoint, server))),
        }
    } else {
        (dir, None)
    };
    let runtime_temp = std::path::absolute(dir.join("tmp"))?;
    std::fs::create_dir_all(&runtime_temp).context("创建应用临时目录失败")?;
    // 只调整本进程和其CLI子进程，避免用户TEMP的8.3别名在受限宿主中不可写。
    std::env::set_var("TEMP", &runtime_temp);
    std::env::set_var("TMP", &runtime_temp);
    let shutdown = CancellationToken::new();
    let app = Arc::new(app::App::new(dir).context("初始化应用数据目录失败")?);
    let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
        .await
        .context("绑定本机随机端口失败")?;
    let port = listener.local_addr()?.port();
    let state = ServerState {
        app: app.clone(),
        pairing_token: secret(),
        session_token: secret(),
        paired: Arc::new(AtomicBool::new(false)),
        connected: Arc::new(AtomicBool::new(false)),
        shutdown: shutdown.clone(),
        port,
        shared: shared.then(|| Arc::new(Shared::new())),
    };
    let clients = state.shared.clone();
    if let Some(clients) = &clients {
        print_startup(
            &clients
                .startup(port)
                .context("共享后台无法签发首个配对令牌")?,
        )?;
    } else {
        print_startup(&json!({"protocol":1,"port":port,"token":state.pairing_token}))?;
    }
    let router = Router::new()
        .route("/pair", post(pair))
        .route("/ws", get(websocket))
        .with_state(state);
    if let Some(clients) = clients {
        #[cfg(windows)]
        if let Some((endpoint, server)) = pipe {
            let (stop, tickets) = (shutdown.clone(), clients.clone());
            tokio::spawn(async move {
                if let Err(error) = endpoint
                    .serve(server, stop.clone(), || tickets.startup(port))
                    .await
                {
                    stop.cancel();
                    use std::io::Write;
                    let _ = writeln!(std::io::stderr().lock(), "共享后台管道关闭：{error}");
                }
            });
        }
        let (stop, idle_app) = (shutdown.clone(), app.clone());
        tokio::spawn(async move {
            clients.wait_until_idle(&idle_app).await;
            stop.cancel();
        });
    } else {
        let (stop, idle_app) = (shutdown.clone(), app.clone());
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(30)).await;
                // 仍有窗口连接（哪怕暂时没发请求）时不退出；只按最后活动时间与本机任务判断空闲。
                if !idle_app.has_clients() && idle_app.idle_for() >= 600 && !idle_app.busy() {
                    stop.cancel();
                    break;
                }
            }
        });
        let stop = shutdown.clone();
        std::thread::spawn(move || {
            use std::io::Read;
            let mut byte = [0u8; 1];
            loop {
                match std::io::stdin().read(&mut byte) {
                    Ok(0) | Err(_) => {
                        stop.cancel();
                        break;
                    }
                    _ => {}
                }
            }
        });
    }
    axum::serve(listener, router)
        .with_graceful_shutdown(shutdown.cancelled_owned())
        .await?;
    for _ in 0..50 {
        if !app.busy() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    Ok(())
}

fn print_startup(value: &serde_json::Value) -> Result<()> {
    use std::io::Write;
    // stdout 是私有启动通道。共享后台启动后无需保留父进程的管道。
    let mut stdout = std::io::stdout().lock();
    writeln!(stdout, "{value}")?;
    stdout.flush()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn browser_origins_never_authorize() {
        let mut h = HeaderMap::new();
        h.insert("authorization", "Bearer secret".parse().unwrap());
        h.insert("host", "127.0.0.1:12345".parse().unwrap());
        assert!(authorized(&h, "secret", 12345));
        h.insert("origin", "https://example.com".parse().unwrap());
        assert!(!authorized(&h, "secret", 12345));
    }
}
