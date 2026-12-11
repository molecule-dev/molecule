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
use molecule_api_http::proxy_agent::{Agents, Environment, SdkAgent};
use reqwest::Url;
use serde_json::{Value, json};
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

#[test]
fn proxy_sdk_options_are_absent_for_direct_targets_and_select_only_the_matching_transport() {
    let target = Url::parse("http://rust-sdk.example.test/").unwrap();
    let secure = Url::parse("https://rust-sdk.example.test/").unwrap();
    let bypassed = Url::parse("http://rust-direct.example.test/").unwrap();
    let agents = Agents::new(config(&[]), Duration::from_secs(1)).unwrap();
    assert!(agents.proxy_url(&target).unwrap().is_none());
    assert!(!agents.should_proxy(&secure).unwrap());
    assert!(agents.for_sdk(&secure, true).unwrap().is_none());

    let agents = Agents::new(
        config(&[
            ("ALL_PROXY", "http://rust-fixture.example.test:8080"),
            ("no_proxy", "rust-direct.example.test"),
            ("NO_PROXY", "*"),
        ]),
        Duration::from_secs(1),
    )
    .unwrap();
    assert_eq!(
        agents.proxy_url(&secure).unwrap().unwrap().port(),
        Some(8080)
    );
    assert!(agents.should_proxy(&target).unwrap());
    assert!(agents.for_sdk(&bypassed, true).unwrap().is_none());
    let Some(SdkAgent::Https(https)) = agents.for_sdk(&secure, true).unwrap() else {
        panic!("expected an HTTPS proxy agent");
    };
    let Some(SdkAgent::Http(http)) = agents.for_sdk(&target, true).unwrap() else {
        panic!("expected an HTTP proxy agent");
    };
    assert!(!Arc::ptr_eq(&https, &http));
    assert!(Arc::ptr_eq(
        &https,
        &agents.for_target(&secure, true).unwrap().unwrap()
    ));
}

#[test]
#[ignore = "requires the published Molecule proxy-agent module"]
fn proxy_resolution_and_pool_options_match_the_published_provider() {
    let module = std::env::var_os("MOLECULE_TEST_PROXY_AGENT_JS_MODULE").unwrap();
    let cases = json!([
        {"env": {}, "targets": ["http://rust-target.test/", "https://rust-target.test/"]},
        {"env": {
            "http_proxy": "rust-lower-proxy.test:8080",
            "HTTP_PROXY": "http://rust-upper-proxy.test:8081",
            "https_proxy": "",
            "HTTPS_PROXY": "https://rust-tls-proxy.test:8443",
            "ALL_PROXY": "http://rust-fallback.test:8000",
            "no_proxy": ".rust-local.test, *.rust-port.test:8443 [::1]:9922 rust-zero.test:0000\u{feff}rust-spaced.test\u{00a0}rust-web.test",
            "NO_PROXY": "*"
        }, "targets": [
            "http://rust-target.test/", "https://rust-target.test/",
            "https://child.rust-local.test/", "https://rust-local.test/",
            "https://host.rust-port.test:8443/", "https://host.rust-port.test/",
            "http://[::1]:9922/", "http://[::1]:9923/", "http://rust-zero.test:0/",
            "http://rust-spaced.test/", "https://rust-web.test/"
        ]},
        {"env": {
            "ALL_PROXY": "http://rust-fallback.test:8000",
            "NO_PROXY": "rust-\u{212a}elvin.test rust-one.test\u{0085}rust-two.test, rust-port.test:000080"
        }, "targets": [
            "http://rust-kelvin.test/", "https://rust-one.test/", "https://rust-two.test/",
            "http://rust-port.test/", "https://rust-port.test/", "http://rust-target.test/"
        ]},
        {"env": {"ALL_PROXY": "http://rust-fallback.test:8000", "NO_PROXY": "rust-one.test,*"},
         "targets": ["https://rust-target.test/"]}
    ]);
    let mut native = Vec::new();
    for case in cases.as_array().unwrap() {
        let environment = Environment::read(|key| case["env"][key].as_str().map(str::to_owned));
        let agents = Agents::new(environment, Duration::from_secs(1)).unwrap();
        let mut outcomes = Vec::new();
        for target in case["targets"].as_array().unwrap() {
            let url = Url::parse(target.as_str().unwrap()).unwrap();
            let agent = agents.for_target(&url, true).unwrap();
            let transport = agents
                .for_sdk(&url, true)
                .unwrap()
                .map(|agent| match agent {
                    SdkAgent::Http(_) => "httpAgent",
                    SdkAgent::Https(_) => "httpsAgent",
                });
            let reused = agent.as_ref().is_some_and(|existing| {
                Arc::ptr_eq(existing, &agents.for_target(&url, true).unwrap().unwrap())
            });
            let separate_keep_alive = agent.as_ref().is_some_and(|existing| {
                !Arc::ptr_eq(existing, &agents.for_target(&url, false).unwrap().unwrap())
            });
            agents.reset().unwrap();
            let replaced_after_reset = agent.as_ref().is_some_and(|existing| {
                !Arc::ptr_eq(existing, &agents.for_target(&url, true).unwrap().unwrap())
            });
            outcomes.push(json!({
                "proxy": agents.proxy_url(&url).unwrap().map(|proxy| proxy.to_string()),
                "shouldProxy": agents.should_proxy(&url).unwrap(),
                "transport": transport,
                "reused": reused,
                "separateKeepAlive": separate_keep_alive,
                "replacedAfterReset": replaced_after_reset,
            }));
        }
        native.push(outcomes);
    }
    let command = || {
        let mut command = std::process::Command::new("node");
        command
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap());
        command
    };
    let output = command()
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/proxy-agent-reference.mjs"
        ))
        .arg(&module)
        .arg(cases.to_string())
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "published proxy-agent exited with {}",
        output.status
    );
    assert_eq!(
        json!(native),
        serde_json::from_slice::<Value>(&output.stdout).unwrap()
    );
    let status = command()
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/proxy-agent-socket-reference.mjs"
        ))
        .arg(module)
        .status()
        .unwrap();
    assert!(
        status.success(),
        "published proxy did not retire the idle socket"
    );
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
async fn proxy_agent_authenticates_http_requests_and_honors_socket_pooling() {
    use tokio::{net::TcpStream, time::timeout};

    async fn expect_request(socket: &mut TcpStream) {
        let mut request = Vec::new();
        while !request.ends_with(b"\r\n\r\n") && request.len() < 4096 {
            request.push(socket.read_u8().await.unwrap());
        }
        assert!(request.starts_with(b"GET http://rust-sdk.example.test/rust-test HTTP/1.1\r\n"));
        let request = String::from_utf8(request).unwrap().to_ascii_lowercase();
        assert!(
            request
                .lines()
                .any(|line| line.starts_with("proxy-authorization: basic "))
        );
        socket
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 7\r\n\r\nrust-ok")
            .await
            .unwrap();
    }

    for keep_alive in [true, false] {
        let listen = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy = format!(
            "http://rust-fixture:rust-dummy@{}",
            listen.local_addr().unwrap()
        );
        let fixture = tokio::spawn(async move {
            let (mut socket, _) = listen.accept().await.unwrap();
            expect_request(&mut socket).await;
            if !keep_alive {
                let (fresh, _) = listen.accept().await.unwrap();
                socket = fresh;
            }
            expect_request(&mut socket).await;
            if keep_alive {
                assert_eq!(socket.read(&mut [0; 1]).await.unwrap(), 0);
                let (mut fresh, _) = listen.accept().await.unwrap();
                expect_request(&mut fresh).await;
            }
        });
        let target = Url::parse("http://rust-sdk.example.test/rust-test").unwrap();
        let agents =
            Agents::new(config(&[("HTTP_PROXY", &proxy)]), Duration::from_secs(2)).unwrap();
        let Some(SdkAgent::Http(agent)) = agents.for_sdk(&target, keep_alive).unwrap() else {
            panic!("expected an HTTP proxy agent");
        };
        for _ in 0..2 {
            let request = Request::get(target.as_str()).body(Vec::new()).unwrap();
            assert_eq!(
                agent.request(request, None).await.unwrap().into_body(),
                b"rust-ok"
            );
        }
        if keep_alive {
            agents.reset().unwrap();
            let request = Request::get(target.as_str()).body(Vec::new()).unwrap();
            assert_eq!(
                agent.request(request, None).await.unwrap().into_body(),
                b"rust-ok"
            );
        }
        timeout(Duration::from_secs(2), fixture)
            .await
            .unwrap()
            .unwrap();
    }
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

#[test]
fn proxy_agent_handles_no_proxy_wildcards_ports_precedence_and_from_env() {
    let env = config(&[
        ("http_proxy", "lower-proxy.test:8080"),
        ("HTTP_PROXY", "http://upper-proxy.test:8081"),
        ("https_proxy", ""),
        ("HTTPS_PROXY", "https://tls-proxy.test:8443"),
        ("ALL_PROXY", "http://fallback.test:8000"),
        (
            "no_proxy",
            ".local.test, *.port.test:8443 [::1]:9922 zero.test:0000\u{feff}bom.test, exact-port.test:000080",
        ),
        ("NO_PROXY", "*"),
    ]);

    assert_eq!(
        env.proxy_for(&Url::parse("http://target.test/").unwrap())
            .unwrap()
            .unwrap()
            .as_str(),
        "http://lower-proxy.test:8080/"
    );
    assert_eq!(
        env.proxy_for(&Url::parse("https://target.test/").unwrap())
            .unwrap()
            .unwrap()
            .as_str(),
        "https://tls-proxy.test:8443/"
    );
    for bypassed in [
        "https://child.local.test/",
        "https://host.port.test:8443/",
        "http://[::1]:9922/",
        "http://zero.test:0/",
        "http://bom.test/",
        "http://exact-port.test/",
    ] {
        assert!(
            env.proxy_for(&Url::parse(bypassed).unwrap())
                .unwrap()
                .is_none(),
            "expected bypass for {bypassed}"
        );
    }
    for proxied in [
        "https://local.test/",
        "https://host.port.test/",
        "http://[::1]:9923/",
        "https://exact-port.test/",
    ] {
        assert!(
            env.proxy_for(&Url::parse(proxied).unwrap())
                .unwrap()
                .is_some(),
            "expected proxy for {proxied}"
        );
    }
    assert!(Agents::from_env(Duration::from_secs(1)).is_ok());
    assert!(Agents::from_env(Duration::ZERO).is_err());

    let agents = Agents::new(env, Duration::from_secs(5)).unwrap();
    assert!(agents.proxy_url_str("api.stripe.com").unwrap().is_none());
    assert!(!agents.should_proxy_str("not a url").unwrap());
    assert!(
        agents
            .for_target_str("api.stripe.com", true)
            .unwrap()
            .is_none()
    );
    assert!(
        agents
            .for_sdk_str("api.stripe.com", true)
            .unwrap()
            .is_none()
    );
    let sdk = agents
        .for_sdk_str("https://target.test/", true)
        .unwrap()
        .unwrap();
    assert!(matches!(sdk, SdkAgent::Https(_)));
    let _cloned = sdk.clone();
    let _arc = sdk.as_fetch().clone();
    let _inner = sdk.into_inner();
}
