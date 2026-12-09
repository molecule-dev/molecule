use std::{
    collections::HashMap,
    sync::{Arc, RwLock},
    time::Duration,
};

use http::Request;
use molecule_api::{
    config::{ConfigProvider, Values},
    http::HttpClient,
    secrets::SecretValue,
};
use molecule_api_http::proxy_agent::{Agents, Environment};
use reqwest::Url;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

fn config(values: &[(&str, &str)]) -> Environment {
    let variables = values.iter().copied().collect::<HashMap<_, _>>();
    Environment::read(|key| variables.get(key).map(|value| (*value).to_owned()))
}

#[test]
fn proxy_agent_selects_protocol_priority_port_exclusions_and_cached_clients() {
    let environment = config(&[
        ("HTTP_PROXY", "http://rust-general.example.test:8080"),
        ("https_proxy", "http://rust-secure.example.test:4040"),
        ("HTTPS_PROXY", "http://rust-unused.example.test:8080"),
        (
            "npm_config_https_proxy",
            "http://rust-npm-only.example.test:8080",
        ),
        (
            "NO_PROXY",
            ".rust-local.example.test, rust-port.example.test:80, [::1]:9922, rust-any.example.test:0\u{00a0}rust-nbsp.example.test",
        ),
    ]);
    let target = Url::parse("https://rust-endpoint.example.test/").unwrap();
    assert_eq!(
        environment.proxy_for(&target).unwrap().unwrap().host_str(),
        Some("rust-secure.example.test")
    );
    for address in [
        "https://child.rust-local.example.test/",
        "http://rust-port.example.test/",
        "http://rust-port.example.test:0/",
        "http://[::1]:9922/",
        "https://rust-any.example.test/",
        "https://rust-nbsp.example.test/",
    ] {
        assert!(
            environment
                .proxy_for(&Url::parse(address).unwrap())
                .unwrap()
                .is_none()
        );
    }
    assert_eq!(
        environment
            .proxy_for(&Url::parse("https://rust-port.example.test/").unwrap())
            .unwrap()
            .unwrap()
            .port(),
        Some(4040)
    );
    let agents = Agents::new(environment, Duration::from_secs(1)).unwrap();
    let one = agents.for_target(&target, true).unwrap().unwrap();
    let two = agents.for_target(&target, true).unwrap().unwrap();
    assert!(Arc::ptr_eq(&one, &two));
    let short = agents.for_target(&target, false).unwrap().unwrap();
    assert!(!Arc::ptr_eq(&one, &short));
    agents.reset().unwrap();
    assert!(!Arc::ptr_eq(
        &one,
        &agents.for_target(&target, true).unwrap().unwrap()
    ));

    let wildcard = config(&[
        ("ALL_PROXY", "http://rust-fixture.example.test"),
        ("NO_PROXY", "*"),
    ]);
    assert!(wildcard.proxy_for(&target).unwrap().is_none());
}

#[derive(Default)]
struct AppConfig(RwLock<Values>);

impl ConfigProvider for AppConfig {
    fn get(&self, key: &str) -> Option<SecretValue> {
        self.0.read().unwrap().get(key).cloned()
    }

    fn get_all(&self) -> Values {
        self.0.read().unwrap().clone()
    }
}

#[tokio::test]
async fn proxy_agent_resolves_late_app_config_and_serves_absolute_http_requests() {
    let config = Arc::new(AppConfig::default());
    let agents = Agents::with_config(config.clone(), Duration::from_secs(2)).unwrap();
    let target = Url::parse("http://rust-sdk.example.test/fixture?rust=q").unwrap();
    assert!(agents.for_target(&target, true).unwrap().is_none());

    let listen = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let proxy = format!("http://{}", listen.local_addr().unwrap());
    config
        .0
        .write()
        .unwrap()
        .insert("all_proxy".into(), SecretValue::new(proxy));
    let fixture = tokio::spawn(async move {
        let (mut stream, _) = listen.accept().await.unwrap();
        let mut headers = Vec::new();
        while !headers.ends_with(b"\r\n\r\n") && headers.len() < 4096 {
            headers.push(stream.read_u8().await.unwrap());
        }
        assert!(
            headers.starts_with(b"GET http://rust-sdk.example.test/fixture?rust=q HTTP/1.1\r\n")
        );
        stream
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 7\r\nConnection: close\r\n\r\nrust-ok")
            .await
            .unwrap();
    });
    let agent = agents.for_target(&target, true).unwrap().unwrap();
    let request = Request::get(target.as_str()).body(Vec::new()).unwrap();
    let response = agent.request(request, None).await.unwrap();
    assert_eq!(response.status().as_u16(), 200);
    assert_eq!(response.into_body(), b"rust-ok");
    config
        .0
        .write()
        .unwrap()
        .insert("NO_PROXY".into(), SecretValue::new("rust-sdk.example.test"));
    assert!(agents.for_target(&target, true).unwrap().is_none());
    tokio::time::timeout(Duration::from_secs(2), fixture)
        .await
        .unwrap()
        .unwrap();
}

#[tokio::test]
async fn proxy_agent_uses_real_connect_transport_for_https() {
    let listen = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let proxy = format!("http://{}", listen.local_addr().unwrap());
    let fixture = tokio::spawn(async move {
        let (mut stream, _) = listen.accept().await.unwrap();
        let mut received = Vec::new();
        while !received.ends_with(b"\r\n\r\n") && received.len() < 4096 {
            received.push(stream.read_u8().await.unwrap());
        }
        assert!(received.starts_with(b"CONNECT rust-sdk.example.test:443 HTTP/1.1\r\n"));
        stream
            .write_all(b"HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n")
            .await
            .unwrap();
    });
    let target = Url::parse("https://rust-sdk.example.test/").unwrap();
    let agents = Agents::new(config(&[("HTTPS_PROXY", &proxy)]), Duration::from_secs(2)).unwrap();
    let agent = agents.for_target(&target, true).unwrap().unwrap();
    let request = Request::get(target.as_str()).body(Vec::new()).unwrap();
    assert!(agent.request(request, None).await.is_err());
    tokio::time::timeout(Duration::from_secs(2), fixture)
        .await
        .unwrap()
        .unwrap();
}
