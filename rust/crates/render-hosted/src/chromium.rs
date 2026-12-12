use std::{
    collections::HashMap,
    net::{IpAddr, SocketAddr},
    path::Path,
    process::Stdio,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use axum::{
    Router,
    extract::{Path as AxumPath, State},
    http::{HeaderMap, StatusCode, header},
    response::IntoResponse,
    routing::get,
};
use futures_util::{SinkExt, StreamExt};
use molecule_api::http::{HttpError, ServiceError};
use molecule_api_http::outbound::{is_private_host, is_public_address};
use serde_json::{Value, json};
use tokio::{
    net::{TcpListener, TcpStream},
    process::{Child, Command},
    sync::Mutex as AsyncMutex,
    task::JoinHandle,
    time,
};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async_with_config,
    tungstenite::{Message, protocol::WebSocketConfig},
};

use crate::screenshot::{MAX_FULL_PAGE_HEIGHT, fits_capture};

const CONTENT_POLICY: &str = "default-src 'none'; sandbox; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'";
const WIRE_LIMIT: usize = 48 * 1024 * 1024;

pub const DEFAULT_LAUNCH_ARGS: &[&str] = &["--no-sandbox", "--disable-setuid-sandbox"];
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);

pub(crate) struct LaunchOptions<'a> {
    pub executable: &'a Path,
    pub headless: bool,
    pub launch_args: &'a [String],
    pub allow_private_networks: bool,
    pub deadline: Duration,
}

pub(crate) enum Target<'a> {
    Html(&'a str),
    Url(&'a str),
}

pub(super) enum Operation {
    Print(Value),
    Screenshot(Screenshot),
}

pub(super) struct Screenshot {
    pub width: u32,
    pub height: u32,
    pub scale: f64,
    pub full_page: bool,
    pub delay: Duration,
    pub parameters: Value,
}

enum RequestGuard {
    None,
    PublicOnly,
    DocumentOnly(String),
}

impl RequestGuard {
    fn enabled(&self) -> bool {
        !matches!(self, Self::None)
    }

    async fn allows(&self, raw: &str) -> bool {
        match self {
            Self::None => true,
            Self::PublicOnly => admits_request_url(raw).await,
            Self::DocumentOnly(allowed_url) => {
                if raw == allowed_url {
                    return true;
                }
                extract_scheme_and_host(raw)
                    .is_some_and(|(scheme, _)| matches!(scheme.as_str(), "data" | "blob" | "about"))
            }
        }
    }
}

struct Page {
    socket: WebSocketStream<MaybeTlsStream<TcpStream>>,
    session: String,
    target_id: Option<String>,
    context_id: Option<String>,
    sequence: u64,
    guard: RequestGuard,
}

struct HtmlServer {
    address: SocketAddr,
    documents: Mutex<HashMap<String, String>>,
    counter: AtomicU64,
}

struct HtmlRegistration {
    server: Arc<HtmlServer>,
    token: String,
    url: String,
}

impl Drop for HtmlRegistration {
    fn drop(&mut self) {
        if let Ok(mut docs) = self.server.documents.lock() {
            docs.remove(&self.token);
        }
    }
}

impl HtmlServer {
    async fn start(isolate: bool) -> Result<(Arc<Self>, JoinHandle<()>), HttpError> {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|_| HttpError::Unavailable)?;
        let address = listener.local_addr().map_err(|_| HttpError::Unavailable)?;
        let server = Arc::new(Self {
            address,
            documents: Mutex::new(HashMap::new()),
            counter: AtomicU64::new(0),
        });
        let host = address.to_string();
        let route = Router::new()
            .route(
                "/render/{token}",
                get(
                    move |State(state): State<Arc<HtmlServer>>,
                          AxumPath(token): AxumPath<String>,
                          headers: HeaderMap| {
                        let host = host.clone();
                        async move {
                            if headers
                                .get(header::HOST)
                                .and_then(|value| value.to_str().ok())
                                != Some(&host)
                            {
                                return StatusCode::FORBIDDEN.into_response();
                            }
                            let body = state
                                .documents
                                .lock()
                                .ok()
                                .and_then(|docs| docs.get(&token).cloned());
                            let Some(body) = body else {
                                return StatusCode::NOT_FOUND.into_response();
                            };
                            if isolate {
                                (
                                    [
                                        (header::CONTENT_TYPE, "text/html; charset=utf-8"),
                                        (header::CONTENT_SECURITY_POLICY, CONTENT_POLICY),
                                        (header::CACHE_CONTROL, "no-store"),
                                    ],
                                    body,
                                )
                                    .into_response()
                            } else {
                                (
                                    [
                                        (header::CONTENT_TYPE, "text/html; charset=utf-8"),
                                        (header::CACHE_CONTROL, "no-store"),
                                    ],
                                    body,
                                )
                                    .into_response()
                            }
                        }
                    },
                ),
            )
            .with_state(Arc::clone(&server));
        let task = tokio::spawn(async move {
            let _ = axum::serve(listener, route).await;
        });
        Ok((server, task))
    }

    fn register(self: &Arc<Self>, html: &str) -> HtmlRegistration {
        let id = self.counter.fetch_add(1, Ordering::Relaxed);
        let token = format!("doc-{id}");
        if let Ok(mut docs) = self.documents.lock() {
            docs.insert(token.clone(), html.to_owned());
        }
        let url = format!("http://{}/render/{token}", self.address);
        HtmlRegistration {
            server: Arc::clone(self),
            token,
            url,
        }
    }
}

struct PooledBrowser {
    child: AsyncMutex<Child>,
    _profile: tempfile::TempDir,
    debug_url: String,
    html_server: Arc<HtmlServer>,
    server_task: JoinHandle<()>,
}

impl PooledBrowser {
    async fn is_alive(&self) -> bool {
        let mut child = self.child.lock().await;
        matches!(child.try_wait(), Ok(None))
    }

    async fn shutdown(&self) {
        let _ = time::timeout(Duration::from_millis(500), async {
            if let Ok(mut page) = connect_browser(&self.debug_url, RequestGuard::None).await {
                let _ = page.call("Browser.close", json!({}), false).await;
            }
        })
        .await;
        let mut child = self.child.lock().await;
        let _ = child.kill().await;
        let _ = child.wait().await;
        self.server_task.abort();
    }
}

impl Drop for PooledBrowser {
    fn drop(&mut self) {
        self.server_task.abort();
        if let Ok(mut child) = self.child.try_lock() {
            let _ = child.start_kill();
        }
    }
}

/// Persistent Chromium process pool with isolated incognito browser contexts per capture.
pub(crate) struct BrowserPool {
    block_all_external: bool,
    state: AsyncMutex<Option<Arc<PooledBrowser>>>,
}

impl BrowserPool {
    pub(crate) fn new(block_all_external: bool) -> Self {
        Self {
            block_all_external,
            state: AsyncMutex::new(None),
        }
    }

    async fn acquire(&self, launch: &LaunchOptions<'_>) -> Result<Arc<PooledBrowser>, HttpError> {
        let mut slot = self.state.lock().await;
        if let Some(existing) = slot.as_ref() {
            if existing.is_alive().await {
                return Ok(Arc::clone(existing));
            }
            if let Some(dead) = slot.take() {
                dead.shutdown().await;
            }
        }
        let browser = Arc::new(self.spawn_browser(launch).await?);
        *slot = Some(Arc::clone(&browser));
        Ok(browser)
    }

    async fn invalidate(&self, target: &Arc<PooledBrowser>) {
        let removed = {
            let mut slot = self.state.lock().await;
            if slot
                .as_ref()
                .is_some_and(|current| Arc::ptr_eq(current, target))
            {
                slot.take()
            } else {
                None
            }
        };
        if let Some(browser) = removed {
            browser.shutdown().await;
        }
    }

    async fn spawn_browser(&self, launch: &LaunchOptions<'_>) -> Result<PooledBrowser, HttpError> {
        let profile = tempfile::Builder::new()
            .prefix("rust-chromium-pool-")
            .tempdir()
            .map_err(|_| HttpError::Unavailable)?;
        let (html_server, server_task) = HtmlServer::start(!launch.allow_private_networks).await?;
        let profile_arg = format!("--user-data-dir={}", profile.path().display());

        let mut process = Command::new(launch.executable);
        process
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("HOME", profile.path());
        if launch.headless {
            process.arg("--headless");
        }
        process.args([
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-background-networking",
            "--disable-component-update",
            "--disable-dev-shm-usage",
            "--disable-extensions",
            "--disable-quic",
            "--remote-debugging-address=127.0.0.1",
            "--remote-debugging-port=0",
        ]);
        process.args(launch.launch_args);
        if self.block_all_external && !launch.allow_private_networks {
            let address = html_server.address;
            process.arg(format!("--proxy-server=http://{address}"));
            process.arg(format!("--proxy-bypass-list=<-loopback>;{address}"));
        }
        process
            .args([&profile_arg, "about:blank"])
            .kill_on_drop(true)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let mut child = match process.spawn() {
            Ok(child) => child,
            Err(_) => {
                server_task.abort();
                return Err(HttpError::Unavailable);
            }
        };
        let debug_url = match debug_socket(profile.path(), &mut child).await {
            Ok(url) => url,
            Err(error) => {
                let _ = child.kill().await;
                let _ = child.wait().await;
                server_task.abort();
                return Err(error);
            }
        };
        Ok(PooledBrowser {
            child: AsyncMutex::new(child),
            _profile: profile,
            debug_url,
            html_server,
            server_task,
        })
    }

    pub(super) async fn render(
        &self,
        launch: &LaunchOptions<'_>,
        target: Target<'_>,
        operation: Operation,
    ) -> Result<Value, HttpError> {
        time::timeout(launch.deadline, async {
            let mut pooled = self.acquire(launch).await?;
            let (registration, target_url, exact_origin, guard) = match target {
                Target::Html(html) => {
                    let reg = pooled.html_server.register(html);
                    let url = reg.url.clone();
                    let guard = if !launch.allow_private_networks && !self.block_all_external {
                        RequestGuard::DocumentOnly(url.clone())
                    } else {
                        RequestGuard::None
                    };
                    (Some(reg), url, true, guard)
                }
                Target::Url(url) => {
                    let guard = if launch.allow_private_networks {
                        RequestGuard::None
                    } else {
                        RequestGuard::PublicOnly
                    };
                    (None, url.to_owned(), false, guard)
                }
            };

            let page = match Page::new_isolated(&pooled.debug_url, guard).await {
                Ok(page) => page,
                Err(HttpError::Unavailable) => {
                    // Pooled browser may have exited between health check and WS connect;
                    // drop the stale instance and retry once with a fresh browser.
                    drop(registration);
                    self.invalidate(&pooled).await;
                    pooled = self.acquire(launch).await?;
                    let (retry_reg, retry_url, retry_exact, retry_guard) = match target {
                        Target::Html(html) => {
                            let reg = pooled.html_server.register(html);
                            let url = reg.url.clone();
                            let guard =
                                if !launch.allow_private_networks && !self.block_all_external {
                                    RequestGuard::DocumentOnly(url.clone())
                                } else {
                                    RequestGuard::None
                                };
                            (Some(reg), url, true, guard)
                        }
                        Target::Url(url) => {
                            let guard = if launch.allow_private_networks {
                                RequestGuard::None
                            } else {
                                RequestGuard::PublicOnly
                            };
                            (None, url.to_owned(), false, guard)
                        }
                    };
                    let page = Page::new_isolated(&pooled.debug_url, retry_guard).await?;
                    return run_isolated_capture(
                        page,
                        &retry_url,
                        retry_exact,
                        operation,
                        retry_reg,
                    )
                    .await;
                }
                Err(error) => return Err(error),
            };
            run_isolated_capture(page, &target_url, exact_origin, operation, registration).await
        })
        .await
        .map_err(|_| HttpError::TimedOut)?
    }

    pub(crate) async fn close(&self) {
        let removed = {
            let mut slot = self.state.lock().await;
            slot.take()
        };
        if let Some(browser) = removed {
            browser.shutdown().await;
        }
    }
}

async fn run_isolated_capture(
    mut page: Page,
    target_url: &str,
    exact_origin: bool,
    operation: Operation,
    _registration: Option<HtmlRegistration>,
) -> Result<Value, HttpError> {
    let result = async {
        if page.guard.enabled() {
            page.call(
                "Fetch.enable",
                json!({"patterns":[{"urlPattern":"*"}]}),
                true,
            )
            .await?;
        }
        match operation {
            Operation::Print(options) => {
                page.navigate(target_url, exact_origin).await?;
                page.call("Page.printToPDF", options, true).await
            }
            Operation::Screenshot(options) => {
                page.screenshot(target_url, exact_origin, options).await
            }
        }
    }
    .await;
    page.cleanup_isolated().await;
    result
}

async fn connect_browser(debug: &str, guard: RequestGuard) -> Result<Page, HttpError> {
    let config = WebSocketConfig::default()
        .max_message_size(Some(WIRE_LIMIT))
        .max_frame_size(Some(WIRE_LIMIT));
    let (socket, _) = connect_async_with_config(debug, Some(config), false)
        .await
        .map_err(|_| HttpError::Unavailable)?;
    Ok(Page {
        socket,
        session: String::new(),
        target_id: None,
        context_id: None,
        sequence: 0,
        guard,
    })
}

fn extract_scheme_and_host(raw: &str) -> Option<(String, Option<&str>)> {
    let (scheme_raw, after_colon) = raw.split_once(':')?;
    let mut chars = scheme_raw.bytes();
    let first = chars.next()?;
    if !first.is_ascii_alphabetic()
        || !chars.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'))
    {
        return None;
    }
    let scheme = scheme_raw.to_ascii_lowercase();
    if matches!(scheme.as_str(), "data" | "blob" | "about") {
        return Some((scheme, None));
    }
    if matches!(scheme.as_str(), "http" | "https") {
        let rest = after_colon.strip_prefix("//")?;
        let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
        let hostport = authority.rsplit_once('@').map_or(authority, |(_, hp)| hp);
        let host = if hostport.starts_with('[') {
            let end = hostport.find(']')?;
            let trailing = &hostport[end + 1..];
            if !trailing.is_empty() && !trailing.starts_with(':') {
                return None;
            }
            &hostport[..=end]
        } else {
            hostport.split(':').next().unwrap_or_default()
        };
        if host.is_empty() {
            return None;
        }
        return Some((scheme, Some(host)));
    }
    Some((scheme, None))
}

pub(crate) async fn admits_request_url(raw: &str) -> bool {
    let Some((scheme, host)) = extract_scheme_and_host(raw) else {
        return false;
    };
    if matches!(scheme.as_str(), "data" | "blob" | "about") {
        return true;
    }
    if !matches!(scheme.as_str(), "http" | "https") {
        return false;
    }
    let Some(host) = host else {
        return false;
    };
    if is_private_host(host) {
        return false;
    }
    let bare = host.trim_matches(['[', ']']);
    if let Ok(address) = bare.parse::<IpAddr>() {
        return is_public_address(address);
    }
    let Ok(resolved) = tokio::net::lookup_host((bare, 0)).await else {
        return false;
    };
    let addresses: Vec<_> = resolved.collect();
    !addresses.is_empty()
        && addresses
            .iter()
            .all(|address| is_public_address(address.ip()))
}

pub(crate) async fn is_allowed_request_url(raw: &str, allow_private: bool) -> bool {
    if allow_private {
        return extract_scheme_and_host(raw).is_some_and(|(scheme, host)| {
            matches!(scheme.as_str(), "data" | "blob" | "about")
                || (matches!(scheme.as_str(), "http" | "https") && host.is_some())
        });
    }
    admits_request_url(raw).await
}

pub(crate) async fn assert_public_target(url: &str) -> Result<(), ServiceError> {
    if admits_request_url(url).await {
        Ok(())
    } else {
        Err(ServiceError::refused(
            403,
            Some("screenshots.error.privateTarget"),
        ))
    }
}

pub(super) async fn render(
    launch: &LaunchOptions<'_>,
    target: Target<'_>,
    operation: Operation,
) -> Result<Value, HttpError> {
    time::timeout(launch.deadline, async {
        let profile = tempfile::Builder::new()
            .prefix("rust-chromium-")
            .tempdir()
            .map_err(|_| HttpError::Unavailable)?;
        let profile_arg = format!("--user-data-dir={}", profile.path().display());

        let mut process = Command::new(launch.executable);
        process
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("HOME", profile.path());
        if launch.headless {
            process.arg("--headless");
        }
        process.args([
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-background-networking",
            "--disable-component-update",
            "--disable-dev-shm-usage",
            "--disable-extensions",
            "--disable-quic",
            "--remote-debugging-address=127.0.0.1",
            "--remote-debugging-port=0",
        ]);
        process.args(launch.launch_args);

        match target {
            Target::Html(html) => {
                let listener = TcpListener::bind("127.0.0.1:0")
                    .await
                    .map_err(|_| HttpError::Unavailable)?;
                let address = listener.local_addr().map_err(|_| HttpError::Unavailable)?;
                let document = format!("http://{address}/render");
                if !launch.allow_private_networks {
                    process.arg(format!("--proxy-server=http://{address}"));
                    process.arg(format!("--proxy-bypass-list=<-loopback>;{address}"));
                }
                process
                    .args([&profile_arg, "about:blank"])
                    .kill_on_drop(true)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null());
                let mut browser = process.spawn().map_err(|_| HttpError::Unavailable)?;

                let body = html.to_owned();
                let host = address.to_string();
                let isolate = !launch.allow_private_networks;
                let route = Router::new().route(
                    "/render",
                    get(move |headers: HeaderMap| async move {
                        if headers
                            .get(header::HOST)
                            .and_then(|value| value.to_str().ok())
                            != Some(&host)
                        {
                            return StatusCode::FORBIDDEN.into_response();
                        }
                        if isolate {
                            (
                                [
                                    (header::CONTENT_TYPE, "text/html; charset=utf-8"),
                                    (header::CONTENT_SECURITY_POLICY, CONTENT_POLICY),
                                    (header::CACHE_CONTROL, "no-store"),
                                ],
                                body,
                            )
                                .into_response()
                        } else {
                            (
                                [
                                    (header::CONTENT_TYPE, "text/html; charset=utf-8"),
                                    (header::CACHE_CONTROL, "no-store"),
                                ],
                                body,
                            )
                                .into_response()
                        }
                    }),
                );
                tokio::select! {
                    biased;
                    result = drive_browser(profile.path(), &mut browser, &document, true, false, operation) => {
                        let _ = browser.kill().await;
                        result
                    },
                    _ = axum::serve(listener, route).into_future() => Err(HttpError::Unavailable),
                }
            }
            Target::Url(url) => {
                process
                    .args([&profile_arg, "about:blank"])
                    .kill_on_drop(true)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null());
                let mut browser = process.spawn().map_err(|_| HttpError::Unavailable)?;
                let guard = !launch.allow_private_networks;
                let result =
                    drive_browser(profile.path(), &mut browser, url, false, guard, operation).await;
                let _ = browser.kill().await;
                result
            }
        }
    })
    .await
    .map_err(|_| HttpError::TimedOut)?
}

async fn drive_browser(
    profile: &Path,
    browser: &mut Child,
    target_url: &str,
    exact_origin: bool,
    guard_requests: bool,
    operation: Operation,
) -> Result<Value, HttpError> {
    let debug = debug_socket(profile, browser).await?;
    let guard = if guard_requests {
        RequestGuard::PublicOnly
    } else {
        RequestGuard::None
    };
    let mut page = Page::new(&debug, guard).await?;
    if page.guard.enabled() {
        page.call(
            "Fetch.enable",
            json!({"patterns":[{"urlPattern":"*"}]}),
            true,
        )
        .await?;
    }
    let result = match operation {
        Operation::Print(options) => {
            page.navigate(target_url, exact_origin).await?;
            page.call("Page.printToPDF", options, true).await?
        }
        Operation::Screenshot(options) => {
            page.screenshot(target_url, exact_origin, options).await?
        }
    };
    let _ = time::timeout(
        Duration::from_millis(500),
        page.call("Browser.close", json!({}), false),
    )
    .await;
    Ok(result)
}

async fn debug_socket(profile: &Path, browser: &mut Child) -> Result<String, HttpError> {
    let port_file = profile.join("DevToolsActivePort");
    loop {
        if browser
            .try_wait()
            .map_err(|_| HttpError::Unavailable)?
            .is_some()
        {
            return Err(HttpError::Unavailable);
        }
        if let Ok(text) = tokio::fs::read_to_string(&port_file).await {
            let mut fields = text.lines();
            let port = fields.next().and_then(|text| text.parse::<u16>().ok());
            let key = fields
                .next()
                .and_then(|path| path.strip_prefix("/devtools/browser/"));
            if let (Some(port), Some(key)) = (port, key) {
                if !key.is_empty()
                    && key.len() <= 50
                    && key
                        .bytes()
                        .all(|byte| byte.is_ascii_hexdigit() || byte == b'-')
                {
                    return Ok(format!("ws://127.0.0.1:{port}/devtools/browser/{key}"));
                }
                return Err(HttpError::InvalidResponse);
            }
        }
        time::sleep(Duration::from_millis(20)).await;
    }
}

impl Page {
    async fn new(debug: &str, guard: RequestGuard) -> Result<Self, HttpError> {
        let mut page = connect_browser(debug, guard).await?;
        let created = page
            .call("Target.createTarget", json!({"url":"about:blank"}), false)
            .await?;
        let target = created["targetId"]
            .as_str()
            .ok_or(HttpError::InvalidResponse)?;
        let attached = page
            .call(
                "Target.attachToTarget",
                json!({"targetId":target,"flatten":true}),
                false,
            )
            .await?;
        page.session = attached["sessionId"]
            .as_str()
            .ok_or(HttpError::InvalidResponse)?
            .to_owned();
        Ok(page)
    }

    async fn new_isolated(debug: &str, guard: RequestGuard) -> Result<Self, HttpError> {
        let mut page = connect_browser(debug, guard).await?;
        let context = page
            .call(
                "Target.createBrowserContext",
                json!({"disposeOnDetach": true}),
                false,
            )
            .await?;
        let context_id = context["browserContextId"]
            .as_str()
            .ok_or(HttpError::InvalidResponse)?
            .to_owned();
        page.context_id = Some(context_id.clone());

        let created = match page
            .call(
                "Target.createTarget",
                json!({"url":"about:blank","browserContextId":context_id}),
                false,
            )
            .await
        {
            Ok(created) => created,
            Err(error) => {
                page.cleanup_isolated().await;
                return Err(error);
            }
        };
        let target_id = match created["targetId"].as_str() {
            Some(id) => id.to_owned(),
            None => {
                page.cleanup_isolated().await;
                return Err(HttpError::InvalidResponse);
            }
        };
        page.target_id = Some(target_id.clone());

        let attached = match page
            .call(
                "Target.attachToTarget",
                json!({"targetId":target_id,"flatten":true}),
                false,
            )
            .await
        {
            Ok(attached) => attached,
            Err(error) => {
                page.cleanup_isolated().await;
                return Err(error);
            }
        };
        let Some(session) = attached["sessionId"].as_str() else {
            page.cleanup_isolated().await;
            return Err(HttpError::InvalidResponse);
        };
        page.session = session.to_owned();
        Ok(page)
    }

    async fn cleanup_isolated(&mut self) {
        if let Some(target_id) = self.target_id.take() {
            let _ = time::timeout(
                Duration::from_millis(500),
                self.call("Target.closeTarget", json!({"targetId": target_id}), false),
            )
            .await;
        }
        if let Some(context_id) = self.context_id.take() {
            let _ = time::timeout(
                Duration::from_millis(500),
                self.call(
                    "Target.disposeBrowserContext",
                    json!({"browserContextId": context_id}),
                    false,
                ),
            )
            .await;
        }
    }

    async fn navigate(&mut self, origin: &str, exact_origin: bool) -> Result<(), HttpError> {
        self.call("Page.enable", json!({}), true).await?;
        let output = self
            .call("Page.navigate", json!({"url":origin}), true)
            .await?;
        if output.get("errorText").is_some() {
            return Err(HttpError::Unavailable);
        }
        loop {
            let state = self.call(
                "Runtime.evaluate",
                json!({"expression":"({ready: document.readyState, url: location.href})","returnByValue":true}),
                true,
            ).await?;
            let value = &state["result"]["value"];
            let loaded = if exact_origin {
                value["ready"] == "complete" && value["url"] == origin
            } else {
                value["ready"] == "complete"
                    && value["url"]
                        .as_str()
                        .is_some_and(|url| !url.is_empty() && url != "about:blank")
            };
            if loaded {
                return Ok(());
            }
            time::sleep(Duration::from_millis(20)).await;
        }
    }

    async fn screenshot(
        &mut self,
        origin: &str,
        exact_origin: bool,
        mut options: Screenshot,
    ) -> Result<Value, HttpError> {
        self.call(
            "Emulation.setDeviceMetricsOverride",
            json!({"width":options.width,"height":options.height,"deviceScaleFactor":options.scale,"mobile":false}),
            true,
        )
        .await?;
        self.navigate(origin, exact_origin).await?;
        time::sleep(options.delay).await;
        if options.full_page {
            let metrics = self.call("Page.getLayoutMetrics", json!({}), true).await?;
            let height = metrics["cssContentSize"]["height"]
                .as_f64()
                .ok_or(HttpError::InvalidResponse)?
                .floor()
                .clamp(1.0, f64::from(MAX_FULL_PAGE_HEIGHT));
            if !fits_capture(options.width, height, options.scale) {
                return Err(HttpError::Rejected(413));
            }
            options.parameters["captureBeyondViewport"] = json!(true);
            options.parameters["clip"] =
                json!({"x":0,"y":0,"width":options.width,"height":height,"scale":1});
        }
        self.call("Page.captureScreenshot", options.parameters, true)
            .await
    }

    async fn send_command(
        &mut self,
        method: &str,
        params: Value,
        session: bool,
    ) -> Result<u64, HttpError> {
        self.sequence += 1;
        let id = self.sequence;
        let mut request = json!({"id":id,"method":method,"params":params});
        if session {
            request["sessionId"] = json!(self.session);
        }
        self.socket
            .send(Message::Text(request.to_string().into()))
            .await
            .map_err(|_| HttpError::Unavailable)?;
        Ok(id)
    }

    async fn call(
        &mut self,
        method: &str,
        params: Value,
        session: bool,
    ) -> Result<Value, HttpError> {
        let call_id = self.send_command(method, params, session).await?;
        while let Some(message) = self.socket.next().await {
            let Message::Text(value) = message.map_err(|_| HttpError::Unavailable)? else {
                continue;
            };
            let mut response: Value =
                serde_json::from_str(&value).map_err(|_| HttpError::InvalidResponse)?;
            if response["id"].as_u64() == Some(call_id) {
                return response
                    .as_object_mut()
                    .and_then(|object| object.remove("result"))
                    .ok_or(HttpError::InvalidResponse);
            }
            if self.guard.enabled() && response["method"].as_str() == Some("Fetch.requestPaused") {
                if let Some(request_id) = response["params"]["requestId"].as_str() {
                    let url = response["params"]["request"]["url"]
                        .as_str()
                        .unwrap_or_default();
                    if self.guard.allows(url).await {
                        let _ = self
                            .send_command(
                                "Fetch.continueRequest",
                                json!({"requestId": request_id}),
                                true,
                            )
                            .await;
                    } else {
                        let _ = self
                            .send_command(
                                "Fetch.failRequest",
                                json!({"requestId": request_id, "errorReason": "BlockedByClient"}),
                                true,
                            )
                            .await;
                    }
                }
            }
        }
        Err(HttpError::Unavailable)
    }
}
