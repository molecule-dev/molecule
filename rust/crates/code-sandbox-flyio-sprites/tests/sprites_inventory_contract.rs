use std::collections::BTreeMap;

use axum::{
    Json, Router,
    extract::{Path, Query as HttpQuery},
    http::{HeaderMap, StatusCode, header},
    response::IntoResponse,
    routing::get,
};
use molecule_api::{
    code_sandbox::{Query, SandboxError, SandboxInventory, Status},
    secrets::SecretValue,
};
use molecule_api_code_sandbox_flyio_sprites::{Config, Sprites, sprite_name_for};
use serde_json::{Value, json};

fn sprite(name: &str, status: &str) -> Value {
    json!({
        "name":name, "status":status,"created_at":"2026-12-08T10:00:00Z",
        "last_running_at":"2026-12-08T14:00:00Z",
        "labels":{"projectId":"rust-project"}
    })
}

async fn fixture(repeat: bool) -> (String, tokio::task::JoinHandle<()>) {
    let app=Router::new()
        .route("/v1/sprites",get(move |headers:HeaderMap,HttpQuery(query):HttpQuery<BTreeMap<String,String>>| async move {
            assert_eq!(headers[header::AUTHORIZATION],"Bearer rust-fixture-value");
            assert_eq!(query["prefix"],"rust-sprite-");
            assert_eq!(query["max_results"],"50");
            match query.get("continuation_token").map(String::as_str) {
                None => Json(json!({"sprites":[sprite("rust-sprite-one","running"),sprite("elsewhere","cold")],"has_more":true,"next_continuation_token":"opaque=next"})),
                Some("opaque=next") if repeat => Json(json!({"sprites":[],"has_more":true,"next_continuation_token":"opaque=next"})),
                Some("opaque=next") => Json(json!({"sprites":[sprite("rust-sprite-two","warm"),sprite("rust-sprite-three","cold")],"has_more":false})),
                _ => panic!("unexpected pagination cursor"),
            }
        }))
        .route("/v1/sprites/{name}",get(|Path(name):Path<String>| async move {
            if name=="rust-sprite-one" { return Json(sprite(&name,"running")).into_response(); }
            StatusCode::NOT_FOUND.into_response()
        }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let task = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    (endpoint, task)
}

fn provider(endpoint: String) -> Sprites {
    Sprites::new(
        &SecretValue::new("rust-fixture-value"),
        Config {
            endpoint,
            prefix: "rust-sprite-".into(),
            ..Config::default()
        },
    )
    .unwrap()
}

#[tokio::test]
async fn sprites_inventory_paginates_the_pinned_api_and_scopes_names() {
    let (endpoint, task) = fixture(false).await;
    let provider = provider(endpoint);
    let found = provider
        .find(&Query {
            project_id: Some("rust-project".into()),
            ..Query::default()
        })
        .await
        .unwrap();
    assert_eq!(found.len(), 3);
    assert_eq!(found[0].status, Status::Running);
    assert_eq!(found[1].status, Status::Sleeping);
    assert_eq!(found[2].status, Status::Stopped);
    assert!(found[0].started_at.is_some() && found[0].created_at.is_some());
    assert_eq!(
        provider.describe(&found[0].id).await.unwrap().unwrap(),
        found[0]
    );
    assert!(
        provider
            .describe("rust-sprite-missing")
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(
        provider.describe("elsewhere").await,
        Err(SandboxError::InvalidConfiguration)
    );
    task.abort();
}

#[tokio::test]
async fn sprites_inventory_rejects_repeated_pages_and_matches_naming_rules() {
    let (endpoint, task) = fixture(true).await;
    assert_eq!(
        provider(endpoint).find(&Query::default()).await,
        Err(SandboxError::RepeatedPage)
    );
    assert_eq!(
        sprite_name_for("rust-sprite-", " RUST/Example 01 ").unwrap(),
        "rust-sprite-rust-example-01"
    );
    assert_eq!(
        sprite_name_for("rust-sprite-", &"p".repeat(200))
            .unwrap()
            .len(),
        63
    );
    assert!(sprite_name_for("rust-sprite-", " / ").is_err());
    task.abort();
}

#[test]
fn sprites_helpers_block_env_injection_and_map_statuses() {
    use molecule_api_code_sandbox_flyio_sprites::{
        SPRITES_ACCESS_SHIM_PATH, SPRITES_ACCESS_SHIM_SOURCE, map_sprite_status,
        render_platform_env,
    };

    assert_eq!(SPRITES_ACCESS_SHIM_PATH, "/etc/mol/sprites-access-shim.cjs");
    assert!(SPRITES_ACCESS_SHIM_SOURCE.contains("fs.accessSync ="));
    assert!(SPRITES_ACCESS_SHIM_SOURCE.contains("fs.existsSync ="));

    assert_eq!(map_sprite_status(Some("running")), Status::Running);
    assert_eq!(map_sprite_status(Some("RUNNING")), Status::Running);
    assert_eq!(map_sprite_status(Some("warm")), Status::Sleeping);
    assert_eq!(map_sprite_status(Some("cold")), Status::Stopped);
    assert_eq!(map_sprite_status(Some("provisioning")), Status::Creating);
    assert_eq!(map_sprite_status(None), Status::Creating);

    let env = BTreeMap::from([
        ("A".into(), "it's".into()),
        ("B".into(), "x\nrm -rf /\r".into()),
    ]);
    let rendered = render_platform_env(&env).unwrap();
    assert!(rendered.contains("export A='it'\"'\"'s'\n"));
    assert!(rendered.contains("export B='xrm -rf /'\n"));

    for bad in [
        "X\nevil",
        "A`id`",
        "A$(id)",
        "A B",
        "1ABC",
        "",
        "A;B",
        "A=B",
        "Ünïcode",
    ] {
        let map = BTreeMap::from([(bad.into(), "v".into())]);
        assert_eq!(
            render_platform_env(&map),
            Err(SandboxError::InvalidConfiguration)
        );
    }
}

#[tokio::test]
async fn sprites_rest_lifecycle_filesystem_policies_and_service_reconciliation() {
    use std::sync::{Arc, Mutex};

    use axum::{
        body::Bytes,
        routing::{delete, post, put},
    };
    use molecule_api_code_sandbox_flyio_sprites::{
        CreateSandboxConfig, DirEntry, DirEntryKind, PolicyRule, SPRITES_ACCESS_SHIM_PATH,
        SandboxResources, ServiceSpec, UrlAuth, ensure_service,
    };

    #[derive(Default)]
    struct State {
        created: Vec<Value>,
        files: BTreeMap<String, Vec<u8>>,
        network_policies: Vec<Value>,
        resource_policies: Vec<Value>,
        services: BTreeMap<String, Value>,
        service_stops: Vec<String>,
        service_deletes: Vec<String>,
        deleted_sprites: Vec<String>,
        ignore_service_put: bool,
    }

    let state = Arc::new(Mutex::new(State::default()));
    let s1 = state.clone();
    let s2 = state.clone();
    let s3 = state.clone();
    let s4 = state.clone();
    let s5 = state.clone();
    let s6 = state.clone();
    let s7 = state.clone();
    let s8 = state.clone();
    let s9 = state.clone();
    let s10 = state.clone();
    let s11 = state.clone();
    let s12 = state.clone();

    let app = Router::new()
        .route(
            "/v1/sprites",
            post(move |Json(body): Json<Value>| async move {
                let name = body["name"].as_str().unwrap().to_owned();
                let mut guard = s1.lock().unwrap();
                if guard
                    .created
                    .iter()
                    .any(|item| item["name"].as_str() == Some(name.as_str()))
                {
                    return StatusCode::CONFLICT.into_response();
                }
                guard.created.push(body);
                Json(json!({
                    "name": name,
                    "status": "running",
                    "url": format!("https://{name}.sprites.app")
                }))
                .into_response()
            }),
        )
        .route(
            "/v1/sprites/{name}",
            get(move |Path(name): Path<String>| async move {
                let guard = s2.lock().unwrap();
                if guard
                    .created
                    .iter()
                    .any(|item| item["name"].as_str() == Some(name.as_str()))
                {
                    return Json(json!({
                        "name": name,
                        "status": "warm",
                        "url": format!("https://{name}.sprites.app")
                    }))
                    .into_response();
                }
                StatusCode::NOT_FOUND.into_response()
            })
            .delete(move |Path(name): Path<String>| async move {
                let mut guard = s3.lock().unwrap();
                let existed = guard
                    .created
                    .iter()
                    .any(|item| item["name"].as_str() == Some(name.as_str()));
                if !existed {
                    return StatusCode::NOT_FOUND.into_response();
                }
                guard.deleted_sprites.push(name);
                StatusCode::NO_CONTENT.into_response()
            }),
        )
        .route(
            "/v1/sprites/{name}/fs/write",
            put(
                move |HttpQuery(q): HttpQuery<BTreeMap<String, String>>, body: Bytes| async move {
                    assert_eq!(q.get("workingDir").map(String::as_str), Some("/"));
                    assert_eq!(q.get("mkdirParents").map(String::as_str), Some("true"));
                    s4.lock()
                        .unwrap()
                        .files
                        .insert(q["path"].clone(), body.to_vec());
                    StatusCode::OK
                },
            ),
        )
        .route(
            "/v1/sprites/{name}/fs/read",
            get(
                move |HttpQuery(q): HttpQuery<BTreeMap<String, String>>| async move {
                    match s5.lock().unwrap().files.get(&q["path"]) {
                        Some(data) => (StatusCode::OK, data.clone()).into_response(),
                        None => StatusCode::NOT_FOUND.into_response(),
                    }
                },
            ),
        )
        .route(
            "/v1/sprites/{name}/fs/list",
            get(
                move |HttpQuery(q): HttpQuery<BTreeMap<String, String>>| async move {
                    let _ = &s6;
                    if q["path"] == "/workspace" {
                        return Json(json!({
                            "entries": [
                                { "name": "app", "isDir": true },
                                { "name": "package.json", "isDir": false }
                            ]
                        }))
                        .into_response();
                    }
                    StatusCode::NOT_FOUND.into_response()
                },
            ),
        )
        .route(
            "/v1/sprites/{name}/fs/delete",
            delete(
                move |HttpQuery(q): HttpQuery<BTreeMap<String, String>>| async move {
                    s7.lock().unwrap().files.remove(&q["path"]);
                    StatusCode::NO_CONTENT
                },
            ),
        )
        .route(
            "/v1/sprites/{name}/policy/network",
            post(move |Json(body): Json<Value>| async move {
                s8.lock().unwrap().network_policies.push(body);
                StatusCode::OK
            }),
        )
        .route(
            "/v1/sprites/{name}/policy/resources",
            post(move |Json(body): Json<Value>| async move {
                s9.lock().unwrap().resource_policies.push(body);
                StatusCode::OK
            }),
        )
        .route(
            "/v1/sprites/{name}/services/{svc}",
            get(move |Path((_, svc)): Path<(String, String)>| async move {
                match s10.lock().unwrap().services.get(&svc) {
                    Some(def) => Json(def.clone()).into_response(),
                    None => StatusCode::NOT_FOUND.into_response(),
                }
            })
            .put(
                move |Path((_, svc)): Path<(String, String)>, Json(body): Json<Value>| async move {
                    let mut guard = s11.lock().unwrap();
                    if !guard.ignore_service_put {
                        guard.services.insert(svc, body);
                    }
                    StatusCode::OK
                },
            )
            .delete(move |Path((_, svc)): Path<(String, String)>| async move {
                let mut guard = s12.lock().unwrap();
                guard.service_deletes.push(svc.clone());
                if !guard.ignore_service_put {
                    guard.services.remove(&svc);
                }
                StatusCode::NO_CONTENT
            }),
        )
        .route(
            "/v1/sprites/{name}/services/{svc}/stop",
            post({
                let s = state.clone();
                move |Path((_, svc)): Path<(String, String)>| async move {
                    s.lock().unwrap().service_stops.push(svc);
                    StatusCode::OK
                }
            }),
        );

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let task = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });

    let sprites = Sprites::new(
        &SecretValue::new("rust-fixture-value"),
        Config {
            endpoint,
            prefix: "mol-".into(),
            url_auth: UrlAuth::Sprite,
            default_network_rules: vec![PolicyRule {
                domain: "registry.npmjs.org".into(),
                action: "allow".into(),
            }],
            extra_vite_allowed_hosts: vec![".mlcl.dev".into()],
            ..Config::default()
        },
    )
    .unwrap();

    // Rejects templateId and bad env names BEFORE creating any sprite
    assert_eq!(
        sprites
            .create(&CreateSandboxConfig {
                project_id: "p1".into(),
                template_id: Some("tpl-x".into()),
                ..CreateSandboxConfig::default()
            })
            .await
            .err(),
        Some(SandboxError::InvalidConfiguration)
    );
    assert_eq!(
        sprites
            .create(&CreateSandboxConfig {
                project_id: "p1".into(),
                env: BTreeMap::from([("BAD\nNAME".into(), "v".into())]),
                ..CreateSandboxConfig::default()
            })
            .await
            .err(),
        Some(SandboxError::InvalidConfiguration)
    );
    assert!(state.lock().unwrap().created.is_empty());

    // Create with resources, NODE_OPTIONS preservation, shim, VITE_ALLOWED_HOSTS, and network rules
    let sandbox = sprites
        .create(&CreateSandboxConfig {
            project_id: "P1".into(),
            template_id: None,
            env: BTreeMap::from([
                ("K".into(), "v".into()),
                ("NODE_OPTIONS".into(), "--max-old-space-size=4096".into()),
            ]),
            resources: Some(SandboxResources {
                cpu: Some(2),
                memory_mb: Some(2048),
                disk_mb: Some(1500),
            }),
        })
        .await
        .unwrap();
    assert_eq!(sandbox.id, "mol-p1");
    assert_eq!(
        sandbox.get_preview_url(Some(5173)),
        "https://mol-p1.sprites.app"
    );
    sandbox.start().await.unwrap();
    sandbox.stop().await.unwrap();
    sandbox.sleep().await.unwrap();
    sandbox.wake().await.unwrap();

    {
        let guard = state.lock().unwrap();
        assert_eq!(guard.created[0]["url_settings"]["auth"], "sprite");
        assert_eq!(guard.created[0]["config"]["storage_gb"], 2);
        let env_file = String::from_utf8(guard.files["/etc/mol/env"].clone()).unwrap();
        assert!(env_file.contains("export K='v'\n"));
        assert!(env_file.contains("export VITE_ALLOWED_HOSTS='.sprites.app,.mlcl.dev'\n"));
        assert!(env_file.contains(&format!(
            "export NODE_OPTIONS='--max-old-space-size=4096 --require {SPRITES_ACCESS_SHIM_PATH}'\n"
        )));
        assert!(guard.files.contains_key(SPRITES_ACCESS_SHIM_PATH));
        assert_eq!(guard.network_policies.len(), 1);
    }

    // Adopting existing sprite on 409 conflict
    let adopted = sprites
        .create(&CreateSandboxConfig {
            project_id: "P1".into(),
            ..CreateSandboxConfig::default()
        })
        .await
        .unwrap();
    assert_eq!(adopted.status, Status::Sleeping);

    // Filesystem operations
    sandbox.write_file("/a.txt", "hello").await.unwrap();
    assert_eq!(sandbox.read_file("/a.txt").await.unwrap(), "hello");
    assert_eq!(
        sandbox.read_dir("/workspace").await.unwrap(),
        vec![
            DirEntry {
                name: "app".into(),
                kind: DirEntryKind::Directory,
            },
            DirEntry {
                name: "package.json".into(),
                kind: DirEntryKind::File,
            }
        ]
    );
    assert!(sandbox.read_dir("/nope").await.is_err());
    sandbox.delete_file("/a.txt").await.unwrap();
    assert!(sandbox.read_file("/a.txt").await.is_err());

    // set_resources: memory allowed, cpu/disk rejected
    sandbox
        .set_resources(&SandboxResources {
            memory_mb: Some(4096),
            ..SandboxResources::default()
        })
        .await
        .unwrap();
    assert_eq!(
        state.lock().unwrap().resource_policies[0],
        json!({ "memory": { "limit_mb": 4096 } })
    );
    assert_eq!(
        sandbox
            .set_resources(&SandboxResources {
                cpu: Some(4),
                ..SandboxResources::default()
            })
            .await,
        Err(SandboxError::InvalidConfiguration)
    );

    // ensure_service: create, no-op when matching, stop+delete+recreate on drift, fail when stale sticks
    let vite = ServiceSpec {
        name: "vite".into(),
        cmd: "npx".into(),
        args: vec!["vite".into(), "--port".into(), "5173".into()],
        dir: Some("/workspace/app".into()),
        env: Some(BTreeMap::from([("BROWSER".into(), "none".into())])),
        http_port: Some(5173),
    };
    ensure_service(&sandbox, &vite).await.unwrap();
    ensure_service(&sandbox, &vite).await.unwrap();
    assert!(state.lock().unwrap().service_stops.is_empty());

    let updated = ServiceSpec {
        http_port: Some(5174),
        ..vite.clone()
    };
    ensure_service(&sandbox, &updated).await.unwrap();
    assert_eq!(state.lock().unwrap().service_stops, vec!["vite"]);
    assert_eq!(state.lock().unwrap().service_deletes, vec!["vite"]);

    state.lock().unwrap().ignore_service_put = true;
    assert!(ensure_service(&sandbox, &vite).await.is_err());

    // Destroy existing and already-gone sprites
    sprites.destroy("mol-p1").await.unwrap();
    sprites.destroy("mol-missing").await.unwrap();
    assert_eq!(state.lock().unwrap().deleted_sprites, vec!["mol-p1"]);

    task.abort();
}

#[tokio::test]
async fn sprites_provider_sandbox_apply_network_keep_alive_and_egress_verdict_contract() {
    use std::{
        sync::{Arc, Mutex},
        time::Duration,
    };

    use axum::{
        body::Bytes,
        routing::{delete, post, put},
    };
    use molecule_api::code_sandbox::{
        DirEntryType, EgressFilterState, ProviderCapability, SandboxCapability, SandboxConfig,
        SandboxProvider, SandboxResourcesPatch,
    };
    use molecule_api_code_sandbox_flyio_sprites::classify_egress_verdict;

    #[derive(Default)]
    struct Stub {
        files: BTreeMap<String, Vec<u8>>,
        network_rules: Vec<Value>,
        resource_updates: Vec<Value>,
    }
    let state = Arc::new(Mutex::new(Stub::default()));
    let s_write = Arc::clone(&state);
    let s_read = Arc::clone(&state);
    let s_list = Arc::clone(&state);
    let s_del = Arc::clone(&state);
    let s_net = Arc::clone(&state);
    let s_res = Arc::clone(&state);

    let app = Router::new()
        .route(
            "/v1/sprites",
            post(|Json(body): Json<Value>| async move {
                let name = body["name"].as_str().unwrap().to_owned();
                Json(json!({
                    "name": name,
                    "status": "running",
                    "url": format!("https://{name}.sprites.app")
                }))
            })
            .get(|| async {
                Json(json!({
                    "sprites": [{ "name": "mol-alpha", "status": "running", "url": "https://mol-alpha.sprites.app" }],
                    "has_more": false
                }))
            }),
        )
        .route(
            "/v1/sprites/{name}",
            get(|Path(name): Path<String>| async move {
                Json(json!({
                    "name": name,
                    "status": "running",
                    "url": format!("https://{name}.sprites.app")
                }))
            })
            .delete(|| async { StatusCode::NO_CONTENT }),
        )
        .route(
            "/v1/sprites/{name}/fs/write",
            put(
                move |HttpQuery(q): HttpQuery<BTreeMap<String, String>>, body: Bytes| {
                    let s = Arc::clone(&s_write);
                    async move {
                        s.lock()
                            .unwrap()
                            .files
                            .insert(q["path"].clone(), body.to_vec());
                        StatusCode::OK
                    }
                },
            ),
        )
        .route(
            "/v1/sprites/{name}/fs/read",
            get(move |HttpQuery(q): HttpQuery<BTreeMap<String, String>>| {
                let s = Arc::clone(&s_read);
                async move {
                    if let Some(data) = s.lock().unwrap().files.get(&q["path"]).cloned() {
                        data.into_response()
                    } else {
                        StatusCode::NOT_FOUND.into_response()
                    }
                }
            }),
        )
        .route(
            "/v1/sprites/{name}/fs/list",
            get(move |HttpQuery(q): HttpQuery<BTreeMap<String, String>>| {
                let s = Arc::clone(&s_list);
                async move {
                    let _ = s;
                    if q["path"] == "/workspace" {
                        Json(json!({
                            "entries": [
                                { "name": "index.ts", "isDir": false, "size": 42 },
                                { "name": "src", "isDir": true }
                            ]
                        }))
                        .into_response()
                    } else {
                        StatusCode::NOT_FOUND.into_response()
                    }
                }
            }),
        )
        .route(
            "/v1/sprites/{name}/fs/delete",
            delete(move |HttpQuery(q): HttpQuery<BTreeMap<String, String>>| {
                let s = Arc::clone(&s_del);
                async move {
                    if s.lock().unwrap().files.remove(&q["path"]).is_some() {
                        StatusCode::OK
                    } else {
                        StatusCode::NOT_FOUND
                    }
                }
            }),
        )
        .route(
            "/v1/sprites/{name}/policy/network",
            post(move |Json(body): Json<Value>| {
                let s = Arc::clone(&s_net);
                async move {
                    s.lock().unwrap().network_rules.push(body);
                    StatusCode::OK
                }
            }),
        )
        .route(
            "/v1/sprites/{name}/policy/resources",
            post(move |Json(body): Json<Value>| {
                let s = Arc::clone(&s_res);
                async move {
                    s.lock().unwrap().resource_updates.push(body);
                    StatusCode::OK
                }
            }),
        );

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let provider: Arc<dyn SandboxProvider> = Arc::new(
        Sprites::new(
            &SecretValue::new("fixture-sprite-token"),
            Config {
                endpoint,
                ..Config::default()
            },
        )
        .unwrap(),
    );

    assert_eq!(provider.name(), "flyio-sprites");
    assert!(
        provider
            .hosting_capabilities()
            .unwrap()
            .can_host_production()
    );
    assert!(provider.supports(ProviderCapability::Describe));
    assert!(provider.supports(ProviderCapability::Find));
    assert!(provider.supports(ProviderCapability::VerifyEgress));

    let sandbox = provider
        .create(SandboxConfig {
            project_id: "alpha".to_owned(),
            ..SandboxConfig::default()
        })
        .await
        .unwrap();

    assert_eq!(sandbox.id(), "mol-alpha");
    assert_eq!(
        sandbox.get_preview_url(Some(5173)).as_deref(),
        Some("https://mol-alpha.sprites.app")
    );
    assert!(sandbox.supports(SandboxCapability::ApplyNetwork));
    assert!(sandbox.supports(SandboxCapability::SetResources));
    assert!(sandbox.supports(SandboxCapability::ReadFileBytes));
    assert!(sandbox.supports(SandboxCapability::WriteFileBytes));
    assert!(sandbox.supports(SandboxCapability::ImportFiles));
    assert!(!sandbox.supports(SandboxCapability::KeepAlive));

    // apply_network: empty is no-op, invalid domain/IP rejected, valid domains deduplicated & posted
    sandbox.apply_network(&[]).await.unwrap();
    assert!(state.lock().unwrap().network_rules.is_empty());
    assert_eq!(
        sandbox
            .apply_network(&["1.1.1.1".to_owned()])
            .await
            .unwrap_err(),
        SandboxError::InvalidConfiguration
    );
    assert_eq!(
        sandbox
            .apply_network(&["internal.local".to_owned()])
            .await
            .unwrap_err(),
        SandboxError::InvalidConfiguration
    );
    sandbox
        .apply_network(&[
            "registry.npmjs.org".to_owned(),
            "*.github.com".to_owned(),
            "registry.npmjs.org".to_owned(),
        ])
        .await
        .unwrap();
    assert_eq!(
        state.lock().unwrap().network_rules,
        vec![json!({
            "rules": [
                { "domain": "registry.npmjs.org", "action": "allow" },
                { "domain": "*.github.com", "action": "allow" }
            ]
        })]
    );

    // keep_alive is honestly reported as Unsupported; WebSocket exec hits /exec (404 on REST-only stub)
    assert_eq!(
        sandbox
            .keep_alive(Duration::from_secs(60))
            .await
            .unwrap_err(),
        SandboxError::Unsupported
    );
    assert_eq!(
        sandbox.exec("echo hi", None).await.unwrap_err(),
        SandboxError::NotFound
    );

    // set_resources: memory allowed, cpu/disk rejected as Unsupported
    sandbox
        .set_resources(SandboxResourcesPatch {
            memory_mb: Some(2048),
            ..SandboxResourcesPatch::default()
        })
        .await
        .unwrap();
    assert_eq!(
        state.lock().unwrap().resource_updates,
        vec![json!({ "memory": { "limit_mb": 2048 } })]
    );
    assert_eq!(
        sandbox
            .set_resources(SandboxResourcesPatch {
                cpu: Some(2.0),
                ..SandboxResourcesPatch::default()
            })
            .await
            .unwrap_err(),
        SandboxError::Unsupported
    );

    // Filesystem trait methods
    sandbox
        .write_file("/workspace/a.txt", "hello")
        .await
        .unwrap();
    assert_eq!(
        sandbox.read_file("/workspace/a.txt").await.unwrap(),
        "hello"
    );
    let entries = sandbox.read_dir("/workspace").await.unwrap();
    assert_eq!(entries.len(), 2);
    assert_eq!(entries[0].size, Some(42));
    assert_eq!(entries[1].entry_type, DirEntryType::Directory);
    sandbox.delete_file("/workspace/a.txt").await.unwrap();
    assert_eq!(
        sandbox.read_file("/workspace/a.txt").await.unwrap_err(),
        SandboxError::NotFound
    );

    // get, list, destroy through SandboxProvider
    assert!(provider.get("mol-alpha").await.unwrap().is_some());
    assert_eq!(provider.list("any").await.unwrap().len(), 1);
    provider.destroy("mol-alpha").await.unwrap();

    // Two-sided egress verdict classifier
    assert_eq!(
        classify_egress_verdict(Some("registry.npmjs.org"), true, false).state,
        EgressFilterState::Filtered
    );
    assert_eq!(
        classify_egress_verdict(Some("registry.npmjs.org"), true, true).state,
        EgressFilterState::Open
    );
    assert_eq!(
        classify_egress_verdict(Some("registry.npmjs.org"), false, false).state,
        EgressFilterState::Inconclusive
    );
    assert_eq!(
        classify_egress_verdict(None, false, true).state,
        EgressFilterState::Open
    );

    server.abort();
}
