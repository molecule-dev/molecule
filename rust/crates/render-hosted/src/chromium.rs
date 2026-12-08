use std::{path::Path, process::Stdio, time::Duration};

use axum::{
    Router,
    http::{HeaderMap, StatusCode, header},
    response::IntoResponse,
    routing::get,
};
use futures_util::{SinkExt, StreamExt};
use molecule_api::http::HttpError;
use serde_json::{Value, json};
use tokio::{
    net::{TcpListener, TcpStream},
    process::{Child, Command},
    time,
};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async_with_config,
    tungstenite::{Message, protocol::WebSocketConfig},
};

use crate::screenshot::{MAX_FULL_PAGE_HEIGHT, fits_capture};

const CONTENT_POLICY: &str = "default-src 'none'; sandbox; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'";
const WIRE_LIMIT: usize = 48 * 1024 * 1024;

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

struct Page {
    socket: WebSocketStream<MaybeTlsStream<TcpStream>>,
    session: String,
    sequence: u64,
}

pub(super) async fn render_document(
    executable: &Path,
    html: &str,
    deadline: Duration,
    operation: Operation,
) -> Result<Value, HttpError> {
    time::timeout(deadline, async {
        let listener = TcpListener::bind("127.0.0.1:0").await.map_err(|_| HttpError::Unavailable)?;
        let address = listener.local_addr().map_err(|_| HttpError::Unavailable)?;
        let document = format!("http://{address}/render");
        let proxy = format!("--proxy-server=http://{address}");
        let bypass = format!("--proxy-bypass-list=<-loopback>;{address}");
        let profile = tempfile::Builder::new()
            .prefix("rust-chromium-")
            .tempdir()
            .map_err(|_| HttpError::Unavailable)?;
        let profile_arg = format!("--user-data-dir={}", profile.path().display());
        let mut process = Command::new(executable);
        process
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("HOME", profile.path())
            .args([
                "--headless",
                "--no-first-run",
                "--no-default-browser-check",
                "--disable-background-networking",
                "--disable-component-update",
                "--disable-dev-shm-usage",
                "--disable-extensions",
                "--disable-quic",
                "--remote-debugging-address=127.0.0.1",
                "--remote-debugging-port=0",
                &proxy,
                &bypass,
                &profile_arg,
                "about:blank",
            ])
            .kill_on_drop(true)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let mut browser = process.spawn().map_err(|_| HttpError::Unavailable)?;

        let body = html.to_owned();
        let host = address.to_string();
        let route = Router::new().route("/render", get(move |headers: HeaderMap| async move {
            if headers.get(header::HOST).and_then(|value| value.to_str().ok()) != Some(&host) {
                return StatusCode::FORBIDDEN.into_response();
            }
            ([
                (header::CONTENT_TYPE, "text/html; charset=utf-8"),
                (header::CONTENT_SECURITY_POLICY, CONTENT_POLICY),
                (header::CACHE_CONTROL, "no-store"),
            ], body).into_response()
        }));
        tokio::select! {
            biased;
            result = async {
                let debug = debug_socket(profile.path(), &mut browser).await?;
                let mut page = Page::new(&debug).await?;
                let result = match operation {
                    Operation::Print(options) => {
                        page.navigate(&document).await?;
                        page.call("Page.printToPDF", options, true).await?
                    }
                    Operation::Screenshot(options) => page.screenshot(&document, options).await?,
                };
                let _ = time::timeout(Duration::from_millis(500), page.call("Browser.close", json!({}), false)).await;
                Ok(result)
            } => {
                let _ = browser.kill().await;
                result
            },
            _ = axum::serve(listener, route).into_future() => Err(HttpError::Unavailable),
        }
    })
    .await
    .map_err(|_| HttpError::TimedOut)?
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
    async fn new(debug: &str) -> Result<Self, HttpError> {
        let config = WebSocketConfig::default()
            .max_message_size(Some(WIRE_LIMIT))
            .max_frame_size(Some(WIRE_LIMIT));
        let (socket, _) = connect_async_with_config(debug, Some(config), false)
            .await
            .map_err(|_| HttpError::Unavailable)?;
        let mut page = Self {
            socket,
            session: String::new(),
            sequence: 0,
        };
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

    async fn navigate(&mut self, origin: &str) -> Result<(), HttpError> {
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
            if value["ready"] == "complete" && value["url"] == origin {
                return Ok(());
            }
            time::sleep(Duration::from_millis(20)).await;
        }
    }

    async fn screenshot(
        &mut self,
        origin: &str,
        mut options: Screenshot,
    ) -> Result<Value, HttpError> {
        self.call(
            "Emulation.setDeviceMetricsOverride",
            json!({"width":options.width,"height":options.height,"deviceScaleFactor":options.scale,"mobile":false}),
            true,
        )
        .await?;
        self.navigate(origin).await?;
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

    async fn call(
        &mut self,
        method: &str,
        params: Value,
        session: bool,
    ) -> Result<Value, HttpError> {
        self.sequence += 1;
        let mut request = json!({"id":self.sequence,"method":method,"params":params});
        if session {
            request["sessionId"] = json!(self.session);
        }
        self.socket
            .send(Message::Text(request.to_string().into()))
            .await
            .map_err(|_| HttpError::Unavailable)?;
        while let Some(message) = self.socket.next().await {
            let Message::Text(value) = message.map_err(|_| HttpError::Unavailable)? else {
                continue;
            };
            let mut response: Value =
                serde_json::from_str(&value).map_err(|_| HttpError::InvalidResponse)?;
            if response["id"].as_u64() == Some(self.sequence) {
                return response
                    .as_object_mut()
                    .and_then(|object| object.remove("result"))
                    .ok_or(HttpError::InvalidResponse);
            }
        }
        Err(HttpError::Unavailable)
    }
}
